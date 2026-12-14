//! Authorization guard for the `persona_tab_permissions` matrix. `tab_decision` is the single,
//! pure, DB-free decision function; everything else (inline guards for handlers already using
//! `check_auth_bearer`, and `from_fn` middleware shims for scopes that are middleware-guarded
//! today) is a thin shell around it, so the two call shapes can never disagree.

use actix_web::body::{BoxBody, MessageBody};
use actix_web::dev::{ServiceRequest, ServiceResponse};
use actix_web::middleware::Next;
use actix_web::{web, HttpRequest, HttpResponse, ResponseError};
use tracing::warn;

use crate::components::authentication::global_auth::{check_auth_bearer, claims_from_req};
use crate::components::errors::ApiError;
use crate::components::services::tab_access_cache::TabAccessCache;
use crate::components::structs::auth::Claims;
use crate::components::structs::roles::is_host_role;
use crate::components::structs::tab_permissions::tab_eligible;

/// Pure decision function -- no I/O, unit-testable without a database.
///
/// Order matters: the ceiling is checked BEFORE the matrix, so a tampered or stale
/// `enabled = true` row can never grant outside it. the Host is unconditionally allowed
/// once eligible (anti-lockout: survives a cold cache, a DB error, or a direct `psql UPDATE`
/// that disabled a super_admin row -- the CHECK constraint added by migration 021 should make
/// that last case impossible anyway, but this is belt-and-suspenders).
pub fn tab_decision(cache: Option<&TabAccessCache>, role: &str, tab_key: &str) -> bool {
    if !tab_eligible(tab_key, role) {
        return false;
    }
    if is_host_role(role) {
        return true;
    }
    match cache {
        Some(c) if c.is_loaded() => c.is_enabled(role, tab_key),
        _ => false, // unloaded or missing cache -- fail closed
    }
}

fn denied_response(role: &str, tab_key: &str) -> HttpResponse {
    warn!(role = %role, tab = tab_key, "[AUTH] tab access denied");
    HttpResponse::Forbidden().json(serde_json::json!({
        "error": "Access to this section is not enabled for your role",
        "code": "FORBIDDEN",
        "tab_key": tab_key,
    }))
}

/// Inline guard. Drop-in replacement for the old `require_tech_admin(&req)?` /
/// `require_super_admin_or_paralegal` call sites -- returns the caller's `Claims` so handlers
/// keep using `claims.user_id` unchanged.
pub fn require_tab_access(req: &HttpRequest, tab_key: &'static str) -> Result<Claims, ApiError> {
    let claims = check_auth_bearer(req)?;
    let cache = req
        .app_data::<web::Data<TabAccessCache>>()
        .map(|d| d.get_ref());
    if !tab_decision(cache, &claims.role, tab_key) {
        return Err(ApiError::Forbidden(denied_message(&claims.role, tab_key)));
    }
    Ok(claims)
}

fn denied_message(role: &str, tab_key: &str) -> String {
    warn!(role = %role, tab = tab_key, "[AUTH] tab access denied");
    "Access to this section is not enabled for your role".into()
}

/// Shared middleware body. Scoped so the immutable borrow of `req` (via `app_data`) ends
/// before `req.into_response(..)` moves `req`.
async fn require_tab_mw<B: MessageBody + 'static>(
    req: ServiceRequest,
    next: Next<B>,
    tab_key: &'static str,
) -> Result<ServiceResponse<BoxBody>, actix_web::Error> {
    let claims = match claims_from_req(req.request()) {
        Ok(c) => c,
        Err(e) => return Ok(req.into_response(e.error_response()).map_into_boxed_body()),
    };

    let allowed = {
        let cache = req
            .app_data::<web::Data<TabAccessCache>>()
            .map(|d| d.get_ref());
        tab_decision(cache, &claims.role, tab_key)
    };

    if !allowed {
        let resp = denied_response(&claims.role, tab_key);
        return Ok(req.into_response(resp).map_into_boxed_body());
    }

    next.call(req).await.map(|res| res.map_into_boxed_body())
}

/// `middleware::from_fn` guard for `/api/host/lawyers`. Same wrap ordering as
/// `require_super_admin_role`: register above `bearer_auth_middleware` so auth runs first and
/// populates `Claims`.
pub async fn require_tab_lawyers<B: MessageBody + 'static>(
    req: ServiceRequest,
    next: Next<B>,
) -> Result<ServiceResponse<BoxBody>, actix_web::Error> {
    require_tab_mw(
        req,
        next,
        crate::components::structs::tab_permissions::TAB_LAWYERS,
    )
    .await
}

/// `middleware::from_fn` guard for `/api/host/updates`. Same ordering rule as `require_tab_lawyers`.
pub async fn require_tab_updates<B: MessageBody + 'static>(
    req: ServiceRequest,
    next: Next<B>,
) -> Result<ServiceResponse<BoxBody>, actix_web::Error> {
    require_tab_mw(
        req,
        next,
        crate::components::structs::tab_permissions::TAB_UPDATES,
    )
    .await
}

/// `middleware::from_fn` guard for `/db_api/admin` (`all_unavailable_slots`).
pub async fn require_tab_schedule<B: MessageBody + 'static>(
    req: ServiceRequest,
    next: Next<B>,
) -> Result<ServiceResponse<BoxBody>, actix_web::Error> {
    require_tab_mw(
        req,
        next,
        crate::components::structs::tab_permissions::TAB_SCHEDULE,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::structs::tab_permissions::{
        TAB_ACCOUNTS, TAB_LAWYERS, TAB_SCHEDULE, TAB_TAB_PERMISSIONS, VALID_TAB_KEYS,
    };

    #[test]
    fn ceiling_denies_ineligible_pairs_regardless_of_matrix() {
        // The exhaustive version of this property (cache loaded with EVERY pair enabled,
        // ineligible pairs still denied) lives in `tab_access_cache::tests`, which has access
        // to the cache's private field to fabricate that state. This is the pure-ceiling half.
        for (tab, ineligible_role) in [
            (TAB_ACCOUNTS, "paralegal"),
            (TAB_TAB_PERMISSIONS, "paralegal"),
        ] {
            assert!(
                !tab_eligible(tab, ineligible_role),
                "{ineligible_role} must never be eligible for {tab}"
            );
        }
    }

    #[test]
    fn host_allowed_with_unloaded_cache() {
        let cache = TabAccessCache::new();
        for tab in VALID_TAB_KEYS {
            assert!(tab_decision(Some(&cache), "host", tab));
        }
        assert!(tab_decision(None, "host", TAB_LAWYERS));
    }

    #[test]
    fn the_retired_host_name_is_denied_everywhere() {
        // Stage C: `super_admin` is not a role any more, so a token still carrying it is just an unknown role.
        let cache = TabAccessCache::new();
        for tab in VALID_TAB_KEYS {
            assert!(!tab_decision(Some(&cache), "super_admin", tab), "{tab}");
            assert!(!tab_eligible(tab, "super_admin"), "{tab}");
        }
        assert!(!tab_decision(None, "super_admin", TAB_LAWYERS));
    }

    #[test]
    fn tech_is_accepted_by_the_vocabulary_but_granted_nothing() {
        // `tech` has no entry in TAB_ELIGIBILITY, so it is ineligible for every tab and denied everywhere.
        let cache = TabAccessCache::new();
        for tab in VALID_TAB_KEYS {
            assert!(
                !tab_eligible(tab, "tech"),
                "tech must not be eligible for {tab}"
            );
            assert!(!tab_decision(Some(&cache), "tech", tab));
        }
    }

    #[test]
    fn non_super_admin_denied_with_unloaded_or_missing_cache() {
        let cache = TabAccessCache::new();
        assert!(!tab_decision(Some(&cache), "paralegal", TAB_LAWYERS));
        assert!(!tab_decision(None, "paralegal", TAB_LAWYERS));
    }

    #[test]
    fn ceiling_denies_regardless_of_cache_state() {
        // Even a `None` cache (which would otherwise "deny everything") must not be what's
        // doing the denying here -- the ceiling check runs first and short-circuits.
        assert!(!tab_decision(None, "paralegal", TAB_ACCOUNTS));
        assert!(!tab_decision(None, "paralegal", TAB_TAB_PERMISSIONS));
    }

    #[test]
    fn client_and_lawyer_denied_for_every_tab() {
        for tab in VALID_TAB_KEYS {
            for role in ["client", "lawyer"] {
                assert!(!tab_decision(None, role, tab));
            }
        }
    }

    #[test]
    fn widened_pairs_are_eligible_but_denied_until_matrix_enables_them() {
        for (role, tab) in [("paralegal", TAB_LAWYERS), ("paralegal", TAB_SCHEDULE)] {
            assert!(
                tab_eligible(tab, role),
                "{role} should be eligible for {tab}"
            );
            // No cache populated -- matrix says disabled/missing -- still denied.
            assert!(!tab_decision(None, role, tab));
        }
    }
}
