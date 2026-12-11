//! Tells the Host when a newer MoreInLaw release is out, so a firm's own server is not left out of date.
//! It fails quietly: with no network the bell stays silent.
//!
//! This runs when the Host opens the bell on a firm's own server. They would report never seeing a
//! release notice, or one for a version already installed.

use std::time::Duration;

use serde::Deserialize;
use sqlx::PgPool;
use tracing::{info, warn};

use crate::components::services::notifications::NotifType;
use crate::components::structs::roles::HOST_ROLE;

const CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

type Version = (u32, u32, u32);

/// `host/path` into the registry host and the repository path, as the Registry v2 URL wants them.
pub fn split_registry(value: &str) -> Option<(&str, &str)> {
    let (host, repo) = value.trim().split_once('/')?;
    (!host.is_empty() && !repo.is_empty()).then_some((host, repo))
}

/// Only a plain release tag. A `git describe` label such as `v0.9.0-3-gabc1234`, a prerelease
/// or `latest` is not one, so a dev build never counts as "running a release".
pub fn stable_version(tag: &str) -> Option<Version> {
    let mut parts = tag.strip_prefix('v').unwrap_or(tag).split('.');
    let mut next = || {
        let p = parts.next()?;
        // Below a million so `reference_id` cannot overflow; `parse` alone would accept "+1".
        (p.bytes().all(|b| b.is_ascii_digit()) && p.len() <= 6)
            .then(|| p.parse().ok())
            .flatten()
    };
    let version = (next()?, next()?, next()?);
    parts.next().is_none().then_some(version)
}

pub fn latest_stable(tags: &[String]) -> Option<Version> {
    tags.iter().filter_map(|t| stable_version(t)).max()
}

/// The notice's `reference_id`, which `idx_notifications_dedupe` keys on: one notice per
/// version per Host, and the number orders like the version so older ones can be found.
pub fn reference_id((major, minor, patch): Version) -> i64 {
    i64::from(major) * 1_000_000_000_000 + i64::from(minor) * 1_000_000 + i64::from(patch)
}

fn label((major, minor, patch): Version) -> String {
    format!("v{major}.{minor}.{patch}")
}

#[derive(Deserialize)]
struct TagList {
    tags: Option<Vec<String>>,
}

enum Fetch {
    /// 401 or 403: our own private registry, so this is not a firm's server.
    NotAFirmServer,
    Failed(String),
}

async fn fetch_tags(
    client: &reqwest::Client,
    host: &str,
    repo: &str,
) -> Result<Vec<String>, Fetch> {
    let url = format!("https://{host}/v2/{repo}/setup/tags/list");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| Fetch::Failed(e.to_string()))?;
    match resp.status().as_u16() {
        401 | 403 => Err(Fetch::NotAFirmServer),
        200 => resp
            .json::<TagList>()
            .await
            .map(|t| t.tags.unwrap_or_default())
            .map_err(|e| Fetch::Failed(e.to_string())),
        s => Err(Fetch::Failed(format!("registry answered {s}"))),
    }
}

/// Never fatal. Silent unless `APP_VERSION` is a stable release and `RELEASE_CHECK_REGISTRY`
/// (compose fills it from `AR_HOST`) names the public registry.
pub fn start_release_check_worker(pool: PgPool) {
    let Some(running) = std::env::var("APP_VERSION")
        .ok()
        .and_then(|v| stable_version(v.trim()))
    else {
        info!("[release_check] not a stable release build; worker off");
        return;
    };
    let registry = std::env::var("RELEASE_CHECK_REGISTRY").unwrap_or_default();
    let Some((host, repo)) = split_registry(&registry) else {
        info!("[release_check] RELEASE_CHECK_REGISTRY not set; worker off");
        return;
    };
    let (host, repo) = (host.to_string(), repo.to_string());
    let client = match reqwest::Client::builder().timeout(REQUEST_TIMEOUT).build() {
        Ok(c) => c,
        Err(e) => {
            warn!(error = %e, "[release_check] could not build HTTP client; worker off");
            return;
        }
    };
    info!(running = %label(running), "[release_check] worker started");

    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(CHECK_EVERY);
        loop {
            ticker.tick().await;
            match fetch_tags(&client, &host, &repo).await {
                Ok(tags) => {
                    if let Some(latest) = latest_stable(&tags) {
                        announce(&pool, latest, running).await;
                    }
                }
                Err(Fetch::NotAFirmServer) => {
                    info!("[release_check] registry is private, so this is not a firm server; worker stopped");
                    return;
                }
                Err(Fetch::Failed(e)) => {
                    warn!(error = %e, "[release_check] could not list releases; trying again tomorrow")
                }
            }
        }
    });
}

/// `DO NOTHING`, unlike `create_notification`'s re-arm: a Host who read the notice must not
/// see it return every day.
const NOTIFY_HOSTS: &str = "
    INSERT INTO notifications (recipient_user_id, notif_type, title, body, reference_id)
    SELECT id, $1, $2, $3, $4
      FROM users
     WHERE role = $5 AND deactivated_at IS NULL
    ON CONFLICT (recipient_user_id, notif_type, reference_id) DO NOTHING";

/// A notice for a version this server already runs, or one a newer release replaced, is stale.
const RETIRE_STALE: &str = "
    UPDATE notifications SET read_at = now()
     WHERE notif_type = $1 AND read_at IS NULL
       AND (reference_id <= $2 OR reference_id < $3)";

async fn announce(pool: &PgPool, latest: Version, running: Version) {
    if latest > running {
        let body = serde_json::json!({ "version": label(latest), "running": label(running) });
        match sqlx::query(NOTIFY_HOSTS)
            .bind(NotifType::ReleaseAvailable.as_str())
            .bind(NotifType::ReleaseAvailable.title())
            .bind(body.to_string())
            .bind(reference_id(latest))
            .bind(HOST_ROLE)
            .execute(pool)
            .await
        {
            Ok(r) if r.rows_affected() > 0 => info!(
                version = %label(latest),
                hosts = r.rows_affected(),
                "[release_check] release notice sent"
            ),
            Ok(_) => {}
            Err(e) => warn!(error = ?e, "[release_check] could not add the release notice"),
        }
    }
    if let Err(e) = sqlx::query(RETIRE_STALE)
        .bind(NotifType::ReleaseAvailable.as_str())
        .bind(reference_id(running))
        .bind(reference_id(latest.max(running)))
        .execute(pool)
        .await
    {
        warn!(error = ?e, "[release_check] could not retire stale release notices");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tags(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn splits_artifact_registry_host_into_registry_and_repository() {
        assert_eq!(
            split_registry("asia-southeast1-docker.pkg.dev/moreinlaw-public-images/moreinlaw"),
            Some((
                "asia-southeast1-docker.pkg.dev",
                "moreinlaw-public-images/moreinlaw"
            ))
        );
        assert_eq!(split_registry("asia-southeast1-docker.pkg.dev"), None);
        assert_eq!(split_registry("host/"), None);
        assert_eq!(split_registry(""), None);
    }

    #[test]
    fn stable_version_accepts_v_prefix_and_rejects_prerelease_and_describe_labels() {
        assert_eq!(stable_version("v0.9.16"), Some((0, 9, 16)));
        assert_eq!(stable_version("1.4.0"), Some((1, 4, 0)));
        assert_eq!(stable_version("v0.0.0-standard-test.1"), None);
        assert_eq!(stable_version("v0.9.0-3-gabc1234"), None);
        assert_eq!(stable_version("v1.4.0-rc.1"), None);
        assert_eq!(stable_version("v1.4"), None);
        assert_eq!(stable_version("v1.4.0.1"), None);
        assert_eq!(stable_version("v+1.4.0"), None);
        assert_eq!(stable_version("latest"), None);
        assert_eq!(stable_version("unknown"), None);
    }

    #[test]
    fn latest_stable_picks_highest_numerically_and_skips_rc_latest_and_junk() {
        let t = tags(&[
            "latest",
            "v0.0.0-standard-test.1",
            "v0.9.9",
            "v0.9.19",
            "v0.9.16",
            "v1.0.0-rc.1",
            "junk",
        ]);
        assert_eq!(latest_stable(&t), Some((0, 9, 19)));
        assert_eq!(latest_stable(&tags(&["latest", "v1.0.0-rc.1"])), None);
        assert_eq!(latest_stable(&[]), None);
    }

    #[test]
    fn reference_id_orders_like_versions() {
        assert!(reference_id((0, 9, 19)) > reference_id((0, 9, 9)));
        assert!(reference_id((0, 10, 0)) > reference_id((0, 9, 999)));
        assert!(reference_id((1, 0, 0)) > reference_id((0, 999, 999)));
    }
}
