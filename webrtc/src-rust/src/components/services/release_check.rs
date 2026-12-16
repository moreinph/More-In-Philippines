//! Tells the Host when a newer MoreInLaw release is out, and what changed in it.
//! With no network it fails quietly: the bell stays silent and the Updates tab says it could not check.
//!
//! This runs when the Host opens the bell or Updates tab. They would report no notice, one for the
//! version already installed, or missing notes.

use std::collections::HashMap;
use std::sync::{LazyLock, PoisonError, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tracing::{info, warn};

use crate::components::services::notifications::NotifType;
use crate::components::structs::roles::HOST_ROLE;

const CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const NOTES_LABEL: &str = "net.moreinlaw.release-notes";
const NOTES_MAX_CHARS: usize = 4000;
const NEWER_SHOWN: usize = 5;
// The registry serves an index for a multi-platform build and a plain manifest otherwise; it
// answers with whichever of these it has, so ask for all four.
const MANIFEST_ACCEPT: &str = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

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

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    UpToDate,
    Available,
    Off,
    Unreachable,
    NotChecked,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OffReason {
    NotARelease,
    NoRegistry,
    PrivateRegistry,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Release {
    pub version: String,
    pub notes: Option<String>,
}

/// What the Host's Updates tab shows. Read by the handler, written only by the worker.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Snapshot {
    pub status: Status,
    pub off_reason: Option<OffReason>,
    pub running: Option<String>,
    pub latest: Option<String>,
    pub newer: Vec<Release>,
    pub checked_at: Option<String>,
}

static SNAPSHOT: LazyLock<RwLock<Snapshot>> = LazyLock::new(|| {
    // A test build is not a stable tag, but the tab still shows its label instead of "unknown".
    let running = std::env::var("APP_VERSION")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty() && v != "unknown");
    RwLock::new(Snapshot {
        status: Status::NotChecked,
        off_reason: None,
        running,
        latest: None,
        newer: Vec::new(),
        checked_at: None,
    })
});

pub fn current_snapshot() -> Snapshot {
    SNAPSHOT
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

fn update_snapshot(change: impl FnOnce(&mut Snapshot)) {
    change(&mut SNAPSHOT.write().unwrap_or_else(PoisonError::into_inner));
}

fn switch_off(reason: OffReason) {
    update_snapshot(|s| {
        s.status = Status::Off;
        s.off_reason = Some(reason);
    });
}

/// Stable releases above `running`, newest first, at most `NEWER_SHOWN`. One entry per version
/// even when the registry carries both `v1.2.3` and `1.2.3`.
fn newer_than(tags: &[String], running: Version) -> Vec<(Version, &str)> {
    let mut newer: Vec<(Version, &str)> = tags
        .iter()
        .filter_map(|t| Some((stable_version(t)?, t.as_str())))
        .filter(|(v, _)| *v > running)
        .collect();
    newer.sort_by(|a, b| b.0.cmp(&a.0));
    newer.dedup_by_key(|(v, _)| *v);
    newer.truncate(NEWER_SHOWN);
    newer
}

fn snapshot_from_tags(
    tags: &[String],
    running: Version,
    notes: &HashMap<Version, Option<String>>,
    checked_at: String,
) -> Snapshot {
    let newer: Vec<Release> = newer_than(tags, running)
        .into_iter()
        .map(|(v, _)| Release {
            version: label(v),
            notes: notes.get(&v).cloned().flatten(),
        })
        .collect();
    Snapshot {
        status: if newer.is_empty() {
            Status::UpToDate
        } else {
            Status::Available
        },
        off_reason: None,
        running: Some(label(running)),
        latest: latest_stable(tags).map(label),
        newer,
        checked_at: Some(checked_at),
    }
}

/// An index also holds attestation entries whose platform is `unknown/unknown`; those have no
/// image config, so only a real platform entry is worth following.
fn platform_manifest_digest(index: &serde_json::Value) -> Option<String> {
    index["manifests"].as_array()?.iter().find_map(|m| {
        let platform = &m["platform"];
        (platform["os"] == "linux"
            && platform["architecture"]
                .as_str()
                .is_some_and(|a| a != "unknown"))
        .then(|| m["digest"].as_str().map(str::to_string))
        .flatten()
    })
}

fn notes_from_config(config: &serde_json::Value) -> Option<String> {
    let notes = config["config"]["Labels"][NOTES_LABEL].as_str()?.trim();
    (!notes.is_empty()).then(|| notes.chars().take(NOTES_MAX_CHARS).collect())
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

async fn get_json(
    client: &reqwest::Client,
    url: &str,
    accept: Option<&str>,
) -> Result<serde_json::Value, String> {
    let mut req = client.get(url);
    if let Some(accept) = accept {
        req = req.header(reqwest::header::ACCEPT, accept);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("registry answered {} for {url}", resp.status()));
    }
    resp.json().await.map_err(|e| e.to_string())
}

/// `Ok(None)` means the release has no notes, which is cached; `Err` is a network or registry
/// failure, which is retried on the next check.
async fn fetch_notes(
    client: &reqwest::Client,
    host: &str,
    repo: &str,
    tag: &str,
) -> Result<Option<String>, String> {
    let base = format!("https://{host}/v2/{repo}/setup");
    let mut manifest = get_json(
        client,
        &format!("{base}/manifests/{tag}"),
        Some(MANIFEST_ACCEPT),
    )
    .await?;
    if manifest.get("manifests").is_some() {
        let Some(digest) = platform_manifest_digest(&manifest) else {
            return Ok(None);
        };
        manifest = get_json(
            client,
            &format!("{base}/manifests/{digest}"),
            Some(MANIFEST_ACCEPT),
        )
        .await?;
    }
    let Some(config_digest) = manifest["config"]["digest"].as_str() else {
        return Ok(None);
    };
    // The registry redirects blobs to storage; reqwest follows it.
    let config = get_json(client, &format!("{base}/blobs/{config_digest}"), None).await?;
    Ok(notes_from_config(&config))
}

/// Never fatal. Silent unless `APP_VERSION` is a stable release and `RELEASE_CHECK_REGISTRY`
/// (compose fills it from `AR_HOST`) names the public registry.
pub fn start_release_check_worker(pool: PgPool) {
    let Some(running) = std::env::var("APP_VERSION")
        .ok()
        .and_then(|v| stable_version(v.trim()))
    else {
        info!("[release_check] not a stable release build; worker off");
        switch_off(OffReason::NotARelease);
        return;
    };
    let registry = std::env::var("RELEASE_CHECK_REGISTRY").unwrap_or_default();
    let Some((host, repo)) = split_registry(&registry) else {
        info!("[release_check] RELEASE_CHECK_REGISTRY not set; worker off");
        switch_off(OffReason::NoRegistry);
        return;
    };
    let (host, repo) = (host.to_string(), repo.to_string());
    let client = match reqwest::Client::builder().timeout(REQUEST_TIMEOUT).build() {
        Ok(c) => c,
        Err(e) => {
            warn!(error = %e, "[release_check] could not build HTTP client; worker off");
            switch_off(OffReason::NoRegistry);
            return;
        }
    };
    info!(running = %label(running), "[release_check] worker started");

    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(CHECK_EVERY);
        let mut notes: HashMap<Version, Option<String>> = HashMap::new();
        loop {
            ticker.tick().await;
            match fetch_tags(&client, &host, &repo).await {
                Ok(tags) => {
                    for (version, tag) in newer_than(&tags, running) {
                        if notes.contains_key(&version) {
                            continue;
                        }
                        match fetch_notes(&client, &host, &repo, tag).await {
                            Ok(found) => {
                                notes.insert(version, found);
                            }
                            Err(e) => {
                                warn!(error = %e, tag, "[release_check] could not read release notes")
                            }
                        }
                    }
                    let checked_at = chrono::Utc::now().to_rfc3339();
                    update_snapshot(|s| {
                        *s = snapshot_from_tags(&tags, running, &notes, checked_at)
                    });
                    if let Some(latest) = latest_stable(&tags) {
                        announce(&pool, latest, running).await;
                    }
                }
                Err(Fetch::NotAFirmServer) => {
                    info!("[release_check] registry is private, so this is not a firm server; worker stopped");
                    switch_off(OffReason::PrivateRegistry);
                    return;
                }
                Err(Fetch::Failed(e)) => {
                    warn!(error = %e, "[release_check] could not list releases; trying again tomorrow");
                    update_snapshot(|s| s.status = Status::Unreachable);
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

    fn now() -> String {
        "2026-12-14T00:00:00+00:00".to_string()
    }

    #[test]
    fn notes_label_read_from_config_json() {
        let cfg = serde_json::json!({"config": {"Labels": {NOTES_LABEL: "  Faster uploads.\nBug fixes.  "}}});
        assert_eq!(
            notes_from_config(&cfg).as_deref(),
            Some("Faster uploads.\nBug fixes.")
        );
        assert_eq!(
            notes_from_config(&serde_json::json!({"config": {"Labels": {}}})),
            None
        );
        assert_eq!(
            notes_from_config(&serde_json::json!({"architecture": "amd64"})),
            None
        );
        let blank = serde_json::json!({"config": {"Labels": {NOTES_LABEL: "  \n "}}});
        assert_eq!(notes_from_config(&blank), None);
        let long = serde_json::json!({"config": {"Labels": {NOTES_LABEL: "é".repeat(5000)}}});
        assert_eq!(notes_from_config(&long).unwrap().chars().count(), 4000);
    }

    #[test]
    fn picks_platform_manifest_from_index() {
        let index = serde_json::json!({"manifests": [
            {"digest": "sha256:att", "platform": {"os": "unknown", "architecture": "unknown"}},
            {"digest": "sha256:amd", "platform": {"os": "linux", "architecture": "amd64"}},
        ]});
        assert_eq!(
            platform_manifest_digest(&index).as_deref(),
            Some("sha256:amd")
        );
        let only_attestation = serde_json::json!({"manifests": [
            {"digest": "sha256:att", "platform": {"os": "unknown", "architecture": "unknown"}},
        ]});
        assert_eq!(platform_manifest_digest(&only_attestation), None);
        assert_eq!(
            platform_manifest_digest(&serde_json::json!({"config": {}})),
            None
        );
    }

    #[test]
    fn snapshot_lists_only_newer_stable_newest_first_capped_at_5() {
        let t = tags(&[
            "latest",
            "v0.9.1",
            "v0.9.2",
            "v0.9.3",
            "v0.9.4",
            "v0.9.5",
            "v0.9.6",
            "v0.9.7",
            "v1.0.0-rc.1",
            "v0.9.0",
        ]);
        let mut notes = HashMap::new();
        notes.insert((0, 9, 7), Some("seven".to_string()));
        let s = snapshot_from_tags(&t, (0, 9, 1), &notes, now());
        assert_eq!(s.status, Status::Available);
        assert_eq!(s.latest.as_deref(), Some("v0.9.7"));
        let versions: Vec<&str> = s.newer.iter().map(|r| r.version.as_str()).collect();
        assert_eq!(versions, ["v0.9.7", "v0.9.6", "v0.9.5", "v0.9.4", "v0.9.3"]);
        assert_eq!(s.newer[0].notes.as_deref(), Some("seven"));
        assert_eq!(s.newer[1].notes, None);
        assert_eq!(s.checked_at.as_deref(), Some("2026-12-14T00:00:00+00:00"));
    }

    #[test]
    fn status_up_to_date_when_running_is_latest() {
        let s = snapshot_from_tags(
            &tags(&["v0.9.2", "v0.9.3"]),
            (0, 9, 3),
            &HashMap::new(),
            now(),
        );
        assert_eq!(s.status, Status::UpToDate);
        assert!(s.newer.is_empty());
        assert_eq!(s.latest.as_deref(), Some("v0.9.3"));
        assert_eq!(s.running.as_deref(), Some("v0.9.3"));
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["status"], "up_to_date");
        assert!(json["off_reason"].is_null());
    }

    #[test]
    fn reference_id_orders_like_versions() {
        assert!(reference_id((0, 9, 19)) > reference_id((0, 9, 9)));
        assert!(reference_id((0, 10, 0)) > reference_id((0, 9, 999)));
        assert!(reference_id((1, 0, 0)) > reference_id((0, 999, 999)));
    }
}
