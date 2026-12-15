//! In-memory snapshot of the ENABLED cells of `persona_tab_permissions`. Backs the
//! `tab_decision` authorization check (`authentication::tab_guard`) so per-request middleware
//! doesn't need to `await` a DB query on every call.
//!
//! Only enabled pairs are stored, so "row disabled" and "row missing" collapse into the same
//! fail-closed answer -- important because migration 019 (the `badge` rows) is applied by hand
//! and may be absent on some databases (see `db/migrations/SHARED_DB_CATCHUP.md`).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::RwLock;

use actix_web::web;
use sqlx::PgPool;
use tracing::warn;

pub struct TabAccessCache {
    by_role: RwLock<HashMap<String, HashSet<String>>>,
    loaded: AtomicBool,
}

impl Default for TabAccessCache {
    fn default() -> Self {
        Self::new()
    }
}

impl TabAccessCache {
    pub fn new() -> Self {
        Self {
            by_role: RwLock::new(HashMap::new()),
            loaded: AtomicBool::new(false),
        }
    }

    /// Full reload. Called once at startup (fail-fast), after every successful
    /// `PUT /api/host/tab_permissions`, and periodically by
    /// `start_tab_access_refresher`. Returns the number of enabled rows loaded.
    pub async fn reload(&self, pool: &PgPool) -> Result<usize, sqlx::Error> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT role, tab_key FROM persona_tab_permissions WHERE enabled = true",
        )
        .fetch_all(pool)
        .await?;

        let mut next: HashMap<String, HashSet<String>> = HashMap::new();
        for (role, tab) in &rows {
            next.entry(role.clone()).or_default().insert(tab.clone());
        }
        let n = rows.len();

        // Guard is dropped before returning -- never held across an `.await`.
        match self.by_role.write() {
            Ok(mut g) => *g = next,
            Err(poisoned) => *poisoned.into_inner() = next,
        }
        self.loaded.store(true, Ordering::Release);
        Ok(n)
    }

    /// Synchronous, allocation-free hot path. A poisoned lock returns `false` -- fail closed.
    pub fn is_enabled(&self, role: &str, tab_key: &str) -> bool {
        match self.by_role.read() {
            Ok(g) => g.get(role).is_some_and(|tabs| tabs.contains(tab_key)),
            Err(_) => false,
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded.load(Ordering::Acquire)
    }
}

/// Background refresher: converges the cache after a direct `psql` edit or, in a
/// multi-process deploy, another instance's PUT. A transient DB error here must never revoke
/// everyone's access, so it logs and keeps serving the last-known snapshot.
pub fn start_tab_access_refresher(cache: web::Data<TabAccessCache>, pool: PgPool) {
    // `.max(1)`: a `0` here is `sleep(Duration::ZERO)`, which spins this loop against the
    // database with no delay at all. Negatives cannot reach it (u64 fails to parse and falls
    // back), so zero is the only value that bites.
    let secs = std::env::var("TAB_ACCESS_REFRESH_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(60)
        .max(1);

    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
            if let Err(e) = cache.reload(&pool).await {
                warn!(error = ?e, "[tab_access] periodic cache refresh failed; serving last-known matrix");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unloaded_cache_denies_everything() {
        let cache = TabAccessCache::new();
        assert!(!cache.is_loaded());
        assert!(!cache.is_enabled("host", "lawyers"));
    }

    #[test]
    fn is_enabled_reflects_loaded_snapshot() {
        let cache = TabAccessCache::new();
        {
            let mut g = cache.by_role.write().unwrap();
            g.entry("paralegal".to_string())
                .or_default()
                .insert("lawyers".to_string());
        }
        cache.loaded.store(true, Ordering::Release);

        assert!(cache.is_enabled("paralegal", "lawyers"));
        assert!(!cache.is_enabled("paralegal", "logs"));
        assert!(!cache.is_enabled("host", "lawyers"));
    }

    /// The exhaustive proof that the matrix can only RESTRICT, never GRANT outside the
    /// ceiling: populate the cache as if EVERY (role, tab_key) pair were enabled -- the most
    /// permissive the stored data could ever be, including via a tampered row -- and confirm
    /// `tab_decision` still denies every one of the pairs the ceiling excludes.
    #[test]
    fn matrix_cannot_grant_outside_ceiling() {
        use crate::components::authentication::tab_guard::tab_decision;
        use crate::components::structs::tab_permissions::{VALID_TAB_KEYS, VALID_TAB_ROLES};

        let cache = TabAccessCache::new();
        {
            let mut g = cache.by_role.write().unwrap();
            for role in VALID_TAB_ROLES {
                let tabs: HashSet<String> = VALID_TAB_KEYS.iter().map(|t| t.to_string()).collect();
                g.insert(role.to_string(), tabs);
            }
        }
        cache.loaded.store(true, Ordering::Release);

        let ineligible_pairs = [
            ("paralegal", "accounts"),
            ("paralegal", "tab_permissions"),
            ("paralegal", "branding"),
            ("paralegal", "updates"),
        ];
        for (role, tab) in ineligible_pairs {
            assert!(
                !tab_decision(Some(&cache), role, tab),
                "{role} x {tab} must be denied even though the matrix reports it enabled"
            );
        }

        // Sanity check the fixture: every OTHER pair genuinely is granted, so the four denials
        // above are attributable to the ceiling, not to a broken fixture.
        for role in VALID_TAB_ROLES {
            for tab in VALID_TAB_KEYS {
                if ineligible_pairs.contains(&(*role, *tab)) {
                    continue;
                }
                assert!(
                    tab_decision(Some(&cache), role, tab),
                    "{role} x {tab} should be granted in this fully-enabled fixture"
                );
            }
        }
    }
}
