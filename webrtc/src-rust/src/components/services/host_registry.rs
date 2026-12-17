//! The maintainer instance's registry of MoreInLaw organizations: what is stored for each Host
//! that applied, how a new application is folded into it, and the steps a Super Admin takes
//! (approve, suspend, remove). When an organization "applied but never appears" or "is approved
//! but missing from the app", the answer is in these rows: still pending, the address not
//! proved yet, or the directory entry not published.
//!
//! Applications arrive as signed events, are checked (`host_registration`), compared with what
//! is stored (`host_registry_intake::decide`) and written as `pending`. Every sync then approves
//! the pending ones on its own, whether or not the address is proved yet: the proof is recorded
//! for the maintainer to judge, and Suspend or Remove takes an organization off the list. A
//! suspended or removed organization is never approved again by the sync.

use std::time::Duration;

use chrono::{TimeZone, Utc};
use nostr_sdk::prelude::*;
use sqlx::PgPool;
use tracing::{error, info, warn};

use super::host_registration::{
    effective_api_base, parse_registration, HostRegistration, REGISTRATION_KIND,
};
use super::host_registry_intake::{decide, verify_host_identity, IngestDecision};
use super::nostr_keys::maintainer_keys;
use super::nostr_org_directory::{build_directory_event, build_withdrawal, EntryStatus};
use super::org_relays::{fetch_all, publish_events, registry_relays};
use super::site_identity::allow_private_urls;
use crate::components::errors::ApiError;
use crate::components::structs::host_organizations::{
    HostOrganization, HostOrganizationAdmin, IngestReport, PublicHostOrganization, STATUS_ACTIVE,
    STATUS_PENDING, STATUS_REMOVED, STATUS_SUSPENDED,
};

/// A stranger can publish a registration, so how many may wait for a person is bounded.
pub const MAX_PENDING_ROWS: i64 = 200;

const COLUMNS: &str = "id, slug, name, portal_url, api_url, operator_npub, relays, geohash, \
    status, url_verified_at, registration_created_at, \
    directory_event_id, directory_published_at, created_at, updated_at";

pub struct IngestOutcome {
    pub report: IngestReport,
    /// Active organizations whose public details changed and need a new directory entry.
    pub republish_ids: Vec<i32>,
}

/// Why an organization cannot be approved right now.
pub fn require_approvable(org: &HostOrganization) -> Result<(), ApiError> {
    match org.status.as_str() {
        STATUS_ACTIVE => Err(ApiError::Conflict(
            "This organization is already approved.".to_string(),
        )),
        STATUS_REMOVED => Err(ApiError::Conflict(
            "This organization was removed; it has to apply again after it is re-added by hand."
                .to_string(),
        )),
        _ => Ok(()),
    }
}

pub fn to_admin(org: &HostOrganization) -> HostOrganizationAdmin {
    HostOrganizationAdmin {
        id: org.id,
        slug: org.slug.clone(),
        name: org.name.clone(),
        portal_url: org.portal_url.clone(),
        api_url: effective_api_base(&org.portal_url, org.api_url.as_deref()),
        operator_npub: org.operator_npub.clone(),
        relays: org.relays.clone(),
        geohash: org.geohash.clone(),
        status: org.status.clone(),
        url_verified: org.url_verified_at.is_some(),
        url_verified_at: org.url_verified_at,
        directory_published_at: org.directory_published_at,
        created_at: org.created_at,
        updated_at: org.updated_at,
    }
}

pub async fn list_all(pool: &PgPool) -> Result<Vec<HostOrganization>, ApiError> {
    Ok(sqlx::query_as::<_, HostOrganization>(&format!(
        "SELECT {COLUMNS} FROM host_organizations ORDER BY status, name"
    ))
    .fetch_all(pool)
    .await?)
}

pub async fn get(pool: &PgPool, id: i32) -> Result<HostOrganization, ApiError> {
    sqlx::query_as::<_, HostOrganization>(&format!(
        "SELECT {COLUMNS} FROM host_organizations WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("Organization not found.".to_string()))
}

/// Active organizations only, with nothing the phone app does not need.
pub async fn list_public(pool: &PgPool) -> Result<Vec<PublicHostOrganization>, ApiError> {
    let rows = sqlx::query_as::<_, HostOrganization>(&format!(
        "SELECT {COLUMNS} FROM host_organizations WHERE status = 'active' ORDER BY name"
    ))
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|o| PublicHostOrganization {
            api_url: effective_api_base(&o.portal_url, o.api_url.as_deref()),
            slug: o.slug,
            name: o.name,
            portal_url: o.portal_url,
            geohash: o.geohash,
        })
        .collect())
}

pub async fn set_url_verified(pool: &PgPool, id: i32, verified: bool) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE host_organizations
         SET url_verified_at = CASE WHEN $2 THEN now() ELSE NULL END, updated_at = now()
         WHERE id = $1",
    )
    .bind(id)
    .bind(verified)
    .execute(pool)
    .await?;
    Ok(())
}

/// Marks the organization active and records the directory entry that now vouches for it.
pub async fn activate(
    pool: &PgPool,
    id: i32,
    directory_event_id: &str,
    actor: Option<i32>,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE host_organizations
         SET status = 'active', directory_event_id = $2, directory_published_at = now(),
             updated_by_user_id = $3, updated_at = now()
         WHERE id = $1",
    )
    .bind(id)
    .bind(directory_event_id)
    .bind(actor)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn set_status(
    pool: &PgPool,
    id: i32,
    status: &str,
    actor: Option<i32>,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE host_organizations
         SET status = $2, updated_by_user_id = $3, updated_at = now()
         WHERE id = $1",
    )
    .bind(id)
    .bind(status)
    .bind(actor)
    .execute(pool)
    .await?;
    Ok(())
}

fn utc(secs: i64) -> chrono::DateTime<Utc> {
    Utc.timestamp_opt(secs, 0).single().unwrap_or_else(Utc::now)
}

async fn matching(
    pool: &PgPool,
    reg: &HostRegistration,
) -> Result<Vec<HostOrganization>, ApiError> {
    Ok(sqlx::query_as::<_, HostOrganization>(&format!(
        "SELECT {COLUMNS} FROM host_organizations
         WHERE operator_npub = $1 OR slug = $2 OR portal_url = $3"
    ))
    .bind(&reg.operator_npub)
    .bind(&reg.slug)
    .bind(&reg.portal_url)
    .fetch_all(pool)
    .await?)
}

async fn insert(pool: &PgPool, reg: &HostRegistration) -> Result<u64, ApiError> {
    let done = sqlx::query(
        "INSERT INTO host_organizations
            (slug, name, portal_url, api_url, operator_npub, relays, geohash,
             registration_event_id, registration_created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT DO NOTHING",
    )
    .bind(&reg.slug)
    .bind(&reg.name)
    .bind(&reg.portal_url)
    .bind(&reg.api_url)
    .bind(&reg.operator_npub)
    .bind(&reg.relays)
    .bind(&reg.geohash)
    .bind(&reg.event_id)
    .bind(utc(reg.created_at))
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}

/// Guarded on the stored event time and on not being removed, so two ingests racing each other
/// cannot let an older event overwrite a newer one.
async fn update(
    pool: &PgPool,
    org_id: i32,
    reg: &HostRegistration,
    url_changed: bool,
    reset_to_pending: bool,
) -> Result<u64, ApiError> {
    let done = sqlx::query(
        "UPDATE host_organizations
         SET name = $2, portal_url = $3, api_url = $4, relays = $5, geohash = $6,
             registration_event_id = $7, registration_created_at = $8,
             status = CASE WHEN $9 THEN 'pending' ELSE status END,
             url_verified_at = CASE WHEN $10 THEN NULL ELSE url_verified_at END,
             updated_at = now()
         WHERE id = $1 AND status <> 'removed' AND registration_created_at < $8",
    )
    .bind(org_id)
    .bind(&reg.name)
    .bind(&reg.portal_url)
    .bind(&reg.api_url)
    .bind(&reg.relays)
    .bind(&reg.geohash)
    .bind(&reg.event_id)
    .bind(utc(reg.created_at))
    .bind(reset_to_pending)
    .bind(url_changed)
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}

/// Folds registrations read from relays into the registry.
pub async fn ingest_events(
    pool: &PgPool,
    events: &[Event],
    max_pending: i64,
) -> Result<IngestOutcome, ApiError> {
    let mut report = IngestReport {
        inserted: 0,
        updated: 0,
        ignored: 0,
        rejected: 0,
        invalid: 0,
    };
    let mut republish_ids = Vec::new();

    // Oldest first, so a batch holding several events from one Host ends on its newest.
    let mut ordered: Vec<&Event> = events.iter().collect();
    ordered.sort_by_key(|e| e.created_at);

    let mut pending: i64 =
        sqlx::query_scalar("SELECT count(*) FROM host_organizations WHERE status = 'pending'")
            .fetch_one(pool)
            .await?;

    for event in ordered {
        let reg = match parse_registration(event) {
            Ok(reg) => reg,
            Err(reason) => {
                warn!(event_id = %event.id, %reason, "[HOST_REGISTRY] dropped an invalid registration");
                report.invalid += 1;
                continue;
            }
        };
        let rows = matching(pool, &reg).await?;
        match decide(&reg, &rows) {
            IngestDecision::Insert => {
                if pending >= max_pending {
                    warn!(slug = %reg.slug, "[HOST_REGISTRY] pending list is full; ignoring a new application");
                    report.ignored += 1;
                } else if insert(pool, &reg).await? == 1 {
                    report.inserted += 1;
                    pending += 1;
                } else {
                    report.rejected += 1;
                }
            }
            IngestDecision::Update {
                org_id,
                url_changed,
                reset_to_pending,
                republish,
            } => {
                if update(pool, org_id, &reg, url_changed, reset_to_pending).await? == 1 {
                    report.updated += 1;
                    if reset_to_pending {
                        pending += 1;
                    }
                    if republish {
                        republish_ids.push(org_id);
                    }
                } else {
                    report.ignored += 1;
                }
            }
            IngestDecision::Ignore(_) => report.ignored += 1,
            IngestDecision::Reject(reason) => {
                warn!(slug = %reg.slug, ?reason, "[HOST_REGISTRY] rejected an application");
                report.rejected += 1;
            }
        }
    }

    Ok(IngestOutcome {
        report,
        republish_ids,
    })
}

/// Whether this instance is the maintainer instance. Decided once at startup from
/// `AUTODRAFTER_SECRET` and shared as app data, so the registry routes can answer 404 elsewhere.
#[derive(Clone, Copy)]
pub struct MaintainerInstance(pub bool);

const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_EVENTS_PER_SYNC: usize = 1000;
const DEFAULT_SYNC_SECS: u64 = 600;
const FIRST_SYNC_DELAY: Duration = Duration::from_secs(30);

fn maintainer() -> Result<Keys, ApiError> {
    maintainer_keys().ok_or_else(|| {
        ApiError::Internal(
            "Maintainer key is not configured (AUTODRAFTER_SECRET unset or invalid).".to_string(),
        )
    })
}

async fn publish_entry(org: &HostOrganization, status: EntryStatus) -> Result<String, ApiError> {
    let keys = maintainer()?;
    let event = build_directory_event(&keys, org, status).map_err(ApiError::Internal)?;
    let event_id = event.id.to_hex();
    publish_events(&keys, &registry_relays(), vec![event])
        .await
        .map_err(ApiError::Internal)?;
    Ok(event_id)
}

async fn record_directory_event(
    pool: &PgPool,
    id: i32,
    event_id: &str,
    actor: Option<i32>,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE host_organizations
         SET directory_event_id = $2, directory_published_at = now(),
             updated_by_user_id = $3, updated_at = now()
         WHERE id = $1",
    )
    .bind(id)
    .bind(event_id)
    .bind(actor)
    .execute(pool)
    .await?;
    Ok(())
}

/// Asks the organization's site who it is and records whether it matched.
pub async fn reverify(pool: &PgPool, id: i32) -> Result<HostOrganization, ApiError> {
    let org = get(pool, id).await?;
    let outcome = verify_host_identity(&org, allow_private_urls()).await;
    if let Err(reason) = &outcome {
        warn!(slug = %org.slug, %reason, "[HOST_REGISTRY] address check failed");
    }
    set_url_verified(pool, id, outcome.is_ok()).await?;
    get(pool, id).await
}

/// Checks the address once more and records the result, then publishes the maintainer-signed
/// entry and activates, whatever the check said.
pub async fn approve(
    pool: &PgPool,
    id: i32,
    actor: Option<i32>,
) -> Result<HostOrganization, ApiError> {
    let org = get(pool, id).await?;
    require_approvable(&org)?;
    // Recorded for the maintainer to judge, not a condition: listing does not wait on it.
    let proved = verify_host_identity(&org, allow_private_urls()).await;
    if let Err(reason) = &proved {
        warn!(slug = %org.slug, %reason, "[HOST_REGISTRY] approved without a proved address");
    }
    set_url_verified(pool, id, proved.is_ok()).await?;
    let event_id = publish_entry(&org, EntryStatus::Listed).await?;
    activate(pool, id, &event_id, actor).await?;
    get(pool, id).await
}

async fn withdraw(
    pool: &PgPool,
    org: &HostOrganization,
    status: EntryStatus,
    new_status: &str,
    actor: Option<i32>,
) -> Result<HostOrganization, ApiError> {
    let keys = maintainer()?;
    let (deletion, entry) = build_withdrawal(&keys, org, status).map_err(ApiError::Internal)?;
    let entry_id = entry.id.to_hex();
    publish_events(&keys, &registry_relays(), vec![deletion, entry])
        .await
        .map_err(ApiError::Internal)?;
    record_directory_event(pool, org.id, &entry_id, actor).await?;
    set_status(pool, org.id, new_status, actor).await?;
    get(pool, org.id).await
}

pub async fn suspend(
    pool: &PgPool,
    id: i32,
    actor: Option<i32>,
) -> Result<HostOrganization, ApiError> {
    let org = get(pool, id).await?;
    if org.status != STATUS_ACTIVE {
        return Err(ApiError::Conflict(
            "Only an approved organization can be suspended.".to_string(),
        ));
    }
    withdraw(pool, &org, EntryStatus::Suspended, STATUS_SUSPENDED, actor).await
}

/// Takes the organization off the list for good: it stays removed even if its Host keeps
/// publishing registrations, until the maintainer adds it back by hand.
pub async fn remove(
    pool: &PgPool,
    id: i32,
    actor: Option<i32>,
) -> Result<HostOrganization, ApiError> {
    let org = get(pool, id).await?;
    if org.status == STATUS_REMOVED {
        return Err(ApiError::Conflict(
            "This organization is already removed.".to_string(),
        ));
    }
    if org.directory_event_id.is_none() {
        set_status(pool, id, STATUS_REMOVED, actor).await?;
        return get(pool, id).await;
    }
    withdraw(pool, &org, EntryStatus::Removed, STATUS_REMOVED, actor).await
}

/// Publishes the entry of every approved organization again, for relays that lost them.
pub async fn republish_all(pool: &PgPool, actor: Option<i32>) -> Result<(u32, u32), ApiError> {
    let mut published = 0;
    let mut failed = 0;
    for org in list_all(pool).await? {
        if org.status != STATUS_ACTIVE {
            continue;
        }
        match publish_entry(&org, EntryStatus::Listed).await {
            Ok(event_id) => {
                record_directory_event(pool, org.id, &event_id, actor).await?;
                published += 1;
            }
            Err(e) => {
                warn!(slug = %org.slug, error = %e, "[HOST_REGISTRY] republish failed");
                failed += 1;
            }
        }
    }
    Ok((published, failed))
}

/// Checks the address of every organization still waiting for proof.
pub async fn verify_unproved(pool: &PgPool) -> Result<(), ApiError> {
    let waiting = sqlx::query_as::<_, HostOrganization>(&format!(
        "SELECT {COLUMNS} FROM host_organizations
         WHERE status IN ('pending', 'suspended') AND url_verified_at IS NULL"
    ))
    .fetch_all(pool)
    .await?;
    for org in waiting {
        reverify(pool, org.id).await?;
    }
    Ok(())
}

/// Only a pending organization is approved by the sync. A suspended one stays off the list until
/// the maintainer approves it by hand, or the sync would undo every revocation.
pub fn auto_approvable(org: &HostOrganization) -> bool {
    org.status == STATUS_PENDING
}

/// Approves every organization still waiting. One that fails to publish stays pending and is
/// tried again on the next sync, without holding up the others.
pub async fn auto_approve_pending(pool: &PgPool) -> Result<(), ApiError> {
    let waiting = sqlx::query_as::<_, HostOrganization>(&format!(
        "SELECT {COLUMNS} FROM host_organizations WHERE status = 'pending' ORDER BY id"
    ))
    .fetch_all(pool)
    .await?;
    for org in waiting.iter().filter(|o| auto_approvable(o)) {
        if let Err(e) = approve(pool, org.id, None).await {
            warn!(slug = %org.slug, error = %e, "[HOST_REGISTRY] automatic approval failed; will retry");
        }
    }
    Ok(())
}

async fn fetch_registrations() -> Result<Vec<Event>, ApiError> {
    let relays = registry_relays();
    if relays.is_empty() {
        return Err(ApiError::Internal(
            "REGISTRY_RELAYS or HOST_BADGE_RELAYS is not configured — nowhere to read registrations from."
                .to_string(),
        ));
    }
    let client = Client::default();
    for relay in &relays {
        if let Err(e) = client.add_relay(relay).await {
            warn!(%relay, error = %e, "[HOST_REGISTRY] failed to add relay");
        }
    }
    client.connect().await;
    let filter = Filter::new()
        .kind(Kind::Custom(REGISTRATION_KIND))
        .limit(MAX_EVENTS_PER_SYNC);
    let events = fetch_all(&client, filter, FETCH_TIMEOUT).await;
    client.disconnect().await;
    events.map_err(|e| {
        error!(error = %e, "[HOST_REGISTRY] failed to read registrations from relays");
        ApiError::Internal("Could not read registrations from the relays.".to_string())
    })
}

/// Reads registrations from the relays, folds them in, checks new addresses, approves the
/// pending ones, and republishes entries whose public details changed.
pub async fn sync_once(pool: &PgPool) -> Result<IngestReport, ApiError> {
    let events = fetch_registrations().await?;
    let outcome = ingest_events(pool, &events, MAX_PENDING_ROWS).await?;
    verify_unproved(pool).await?;
    auto_approve_pending(pool).await?;
    for id in outcome.republish_ids {
        let org = get(pool, id).await?;
        match publish_entry(&org, EntryStatus::Listed).await {
            Ok(event_id) => record_directory_event(pool, id, &event_id, None).await?,
            Err(e) => warn!(slug = %org.slug, error = %e, "[HOST_REGISTRY] republish failed"),
        }
    }
    Ok(outcome.report)
}

/// Starts the timer that keeps the registry current. Runs on the maintainer instance only.
pub fn start_host_registry_worker(pool: PgPool) {
    let every = Duration::from_secs(
        std::env::var("REGISTRY_SYNC_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|secs| *secs > 0)
            .unwrap_or(DEFAULT_SYNC_SECS),
    );
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_SYNC_DELAY).await;
        loop {
            match sync_once(&pool).await {
                Ok(report) => info!(?report, "[HOST_REGISTRY] sync finished"),
                Err(e) => warn!(error = %e, "[HOST_REGISTRY] sync failed; will retry"),
            }
            tokio::time::sleep(every).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::services::host_registration::{
        build_registration_event_at, RegistrationInput,
    };
    use std::sync::atomic::{AtomicU32, Ordering};

    fn org(status: &str, verified: bool) -> HostOrganization {
        let now = Utc::now();
        HostOrganization {
            id: 3,
            slug: "main-org".into(),
            name: "main-org".into(),
            portal_url: "https://main-org.example".into(),
            api_url: None,
            operator_npub: "npub1m7lzt4jmcutc0c9v0dgk8uzu6ae4xqn6s4sk8thl6nzxw5dyyqksdgansu".into(),
            relays: vec!["wss://nos.lol".into()],
            geohash: None,
            status: status.into(),
            url_verified_at: verified.then_some(now),
            registration_created_at: now,
            directory_event_id: None,
            directory_published_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn an_unproved_pending_organization_can_be_approved() {
        assert!(require_approvable(&org(STATUS_PENDING, false)).is_ok());
        assert!(require_approvable(&org(STATUS_PENDING, true)).is_ok());
        assert!(require_approvable(&org(STATUS_SUSPENDED, false)).is_ok());
    }

    #[test]
    fn only_pending_organizations_are_approved_automatically() {
        assert!(auto_approvable(&org(STATUS_PENDING, false)));
        assert!(auto_approvable(&org(STATUS_PENDING, true)));
        assert!(!auto_approvable(&org(STATUS_SUSPENDED, true)));
        assert!(!auto_approvable(&org(STATUS_REMOVED, true)));
        assert!(!auto_approvable(&org(STATUS_ACTIVE, true)));
    }

    #[test]
    fn approve_refuses_active_and_removed_organizations() {
        assert!(matches!(
            require_approvable(&org(STATUS_ACTIVE, true)).unwrap_err(),
            ApiError::Conflict(_)
        ));
        assert!(matches!(
            require_approvable(&org(STATUS_REMOVED, true)).unwrap_err(),
            ApiError::Conflict(_)
        ));
    }

    #[test]
    fn admin_view_shows_the_effective_api_and_whether_the_address_was_proved() {
        let a = to_admin(&org(STATUS_PENDING, true));
        assert_eq!(a.api_url, "https://main-org.example/backend");
        assert!(a.url_verified);
        assert!(!to_admin(&org(STATUS_PENDING, false)).url_verified);
        assert_eq!(a.status, STATUS_PENDING);
    }

    // The tests below need a local Postgres loaded with db/schema.sql and run one at a time
    // (the pending-cap test counts every pending row):
    //   DATABASE_URL=postgres://... cargo test --bins -- --ignored --test-threads=1 host_registry::

    static SEQ: AtomicU32 = AtomicU32::new(0);

    struct Fixture {
        keys: Keys,
        input: RegistrationInput,
    }

    impl Fixture {
        fn new() -> Self {
            let n = SEQ.fetch_add(1, Ordering::SeqCst);
            let slug = format!("t{}-{n}", std::process::id());
            Fixture {
                keys: Keys::generate(),
                input: RegistrationInput {
                    portal_url: format!("https://{slug}.test.example"),
                    slug,
                    name: "Test Firm".into(),
                    api_url: None,
                    relays: vec!["wss://nos.lol".into()],
                    geohash: None,
                    picture: None,
                },
            }
        }

        fn event_at(&self, secs: u64) -> Event {
            build_registration_event_at(&self.keys, &self.input, Timestamp::from(secs)).unwrap()
        }

        fn npub(&self) -> String {
            self.keys.public_key().to_bech32().unwrap()
        }
    }

    async fn local_pool() -> PgPool {
        let url = std::env::var("DATABASE_URL").expect("DATABASE_URL for the ignored DB tests");
        PgPool::connect(&url).await.unwrap()
    }

    async fn row_for(pool: &PgPool, f: &Fixture) -> Option<HostOrganization> {
        sqlx::query_as::<_, HostOrganization>(&format!(
            "SELECT {COLUMNS} FROM host_organizations WHERE operator_npub = $1"
        ))
        .bind(f.npub())
        .fetch_optional(pool)
        .await
        .unwrap()
    }

    async fn cleanup(pool: &PgPool, fixtures: &[&Fixture]) {
        let npubs: Vec<String> = fixtures.iter().map(|f| f.npub()).collect();
        sqlx::query("DELETE FROM host_organizations WHERE operator_npub = ANY($1)")
            .bind(npubs)
            .execute(pool)
            .await
            .unwrap();
    }

    async fn force_status(pool: &PgPool, f: &Fixture, status: &str, verified: bool) {
        sqlx::query(
            "UPDATE host_organizations
             SET status = $2, url_verified_at = CASE WHEN $3 THEN now() ELSE NULL END
             WHERE operator_npub = $1",
        )
        .bind(f.npub())
        .bind(status)
        .bind(verified)
        .execute(pool)
        .await
        .unwrap();
    }

    const NO_CAP: i64 = i64::MAX;

    #[tokio::test]
    #[ignore]
    async fn ingest_inserts_new_as_pending_row() {
        let pool = local_pool().await;
        let f = Fixture::new();
        let out = ingest_events(&pool, &[f.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        assert_eq!(out.report.inserted, 1);
        let row = row_for(&pool, &f).await.unwrap();
        assert_eq!(row.status, STATUS_PENDING);
        assert_eq!(row.slug, f.input.slug);
        assert_eq!(row.url_verified_at, None);
        assert_eq!(row.registration_created_at.timestamp(), 1_000);
        cleanup(&pool, &[&f]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_newest_created_at_wins_in_db() {
        let pool = local_pool().await;
        let mut f = Fixture::new();
        ingest_events(&pool, &[f.event_at(2_000)], NO_CAP)
            .await
            .unwrap();
        f.input.name = "Older Name".into();
        let out = ingest_events(&pool, &[f.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        assert_eq!(out.report.ignored, 1);
        assert_eq!(row_for(&pool, &f).await.unwrap().name, "Test Firm");
        cleanup(&pool, &[&f]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_orders_a_batch_so_the_newest_event_wins() {
        let pool = local_pool().await;
        let mut f = Fixture::new();
        let first = f.event_at(1_000);
        f.input.name = "Newest Name".into();
        let newest = f.event_at(3_000);
        ingest_events(&pool, &[newest, first], NO_CAP)
            .await
            .unwrap();
        assert_eq!(row_for(&pool, &f).await.unwrap().name, "Newest Name");
        cleanup(&pool, &[&f]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_url_change_on_active_resets_to_pending_and_clears_verification() {
        let pool = local_pool().await;
        let mut f = Fixture::new();
        ingest_events(&pool, &[f.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        force_status(&pool, &f, STATUS_ACTIVE, true).await;
        f.input.portal_url = format!("https://moved-{}.test.example", f.input.slug);
        let out = ingest_events(&pool, &[f.event_at(2_000)], NO_CAP)
            .await
            .unwrap();
        assert_eq!(out.report.updated, 1);
        assert!(out.republish_ids.is_empty());
        let row = row_for(&pool, &f).await.unwrap();
        assert_eq!(row.status, STATUS_PENDING);
        assert_eq!(row.url_verified_at, None);
        assert_eq!(row.portal_url, f.input.portal_url);
        cleanup(&pool, &[&f]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_name_change_on_active_stays_active_and_flags_republish() {
        let pool = local_pool().await;
        let mut f = Fixture::new();
        ingest_events(&pool, &[f.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        force_status(&pool, &f, STATUS_ACTIVE, true).await;
        f.input.name = "Renamed Firm".into();
        let out = ingest_events(&pool, &[f.event_at(2_000)], NO_CAP)
            .await
            .unwrap();
        let row = row_for(&pool, &f).await.unwrap();
        assert_eq!(row.status, STATUS_ACTIVE);
        assert!(row.url_verified_at.is_some());
        assert_eq!(row.name, "Renamed Firm");
        assert_eq!(out.republish_ids, vec![row.id]);
        cleanup(&pool, &[&f]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_slug_taken_by_other_operator_is_rejected_and_leaves_row() {
        let pool = local_pool().await;
        let first = Fixture::new();
        ingest_events(&pool, &[first.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        let mut thief = Fixture::new();
        thief.input.slug = first.input.slug.clone();
        let out = ingest_events(&pool, &[thief.event_at(2_000)], NO_CAP)
            .await
            .unwrap();
        assert_eq!(out.report.rejected, 1);
        assert!(row_for(&pool, &thief).await.is_none());
        assert_eq!(
            row_for(&pool, &first).await.unwrap().operator_npub,
            first.npub()
        );
        cleanup(&pool, &[&first, &thief]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_removed_organization_stays_removed() {
        let pool = local_pool().await;
        let mut f = Fixture::new();
        ingest_events(&pool, &[f.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        force_status(&pool, &f, STATUS_REMOVED, false).await;
        f.input.name = "Back Again".into();
        ingest_events(&pool, &[f.event_at(2_000)], NO_CAP)
            .await
            .unwrap();
        let row = row_for(&pool, &f).await.unwrap();
        assert_eq!(row.status, STATUS_REMOVED);
        assert_eq!(row.name, "Test Firm");
        cleanup(&pool, &[&f]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_stops_inserting_at_the_pending_cap() {
        let pool = local_pool().await;
        let pending_now: i64 =
            sqlx::query_scalar("SELECT count(*) FROM host_organizations WHERE status = 'pending'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let (a, b) = (Fixture::new(), Fixture::new());
        let out = ingest_events(
            &pool,
            &[a.event_at(1_000), b.event_at(1_000)],
            pending_now + 1,
        )
        .await
        .unwrap();
        assert_eq!(out.report.inserted, 1);
        assert_eq!(out.report.ignored, 1);
        cleanup(&pool, &[&a, &b]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn ingest_counts_events_that_are_not_valid_registrations() {
        let pool = local_pool().await;
        let keys = Keys::generate();
        let junk = EventBuilder::new(Kind::TextNote, "hello")
            .sign_with_keys(&keys)
            .unwrap();
        let out = ingest_events(&pool, &[junk], NO_CAP).await.unwrap();
        assert_eq!(out.report.invalid, 1);
        assert_eq!(out.report.inserted, 0);
    }

    #[tokio::test]
    #[ignore]
    async fn public_list_returns_only_active_public_fields() {
        let pool = local_pool().await;
        let (active, pending) = (Fixture::new(), Fixture::new());
        ingest_events(
            &pool,
            &[active.event_at(1_000), pending.event_at(1_000)],
            NO_CAP,
        )
        .await
        .unwrap();
        force_status(&pool, &active, STATUS_ACTIVE, true).await;
        let listed = list_public(&pool).await.unwrap();
        let slugs: Vec<&str> = listed.iter().map(|o| o.slug.as_str()).collect();
        assert!(slugs.contains(&active.input.slug.as_str()));
        assert!(!slugs.contains(&pending.input.slug.as_str()));
        let mine = listed.iter().find(|o| o.slug == active.input.slug).unwrap();
        assert_eq!(
            mine.api_url,
            effective_api_base(&active.input.portal_url, None)
        );
        cleanup(&pool, &[&active, &pending]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn activate_sets_active_and_records_the_directory_entry() {
        let pool = local_pool().await;
        let f = Fixture::new();
        ingest_events(&pool, &[f.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        let id = row_for(&pool, &f).await.unwrap().id;
        activate(&pool, id, "abc123", None).await.unwrap();
        let row = row_for(&pool, &f).await.unwrap();
        assert_eq!(row.status, STATUS_ACTIVE);
        assert_eq!(row.directory_event_id.as_deref(), Some("abc123"));
        assert!(row.directory_published_at.is_some());
        cleanup(&pool, &[&f]).await;
    }

    #[tokio::test]
    #[ignore]
    async fn set_url_verified_stamps_and_clears() {
        let pool = local_pool().await;
        let f = Fixture::new();
        ingest_events(&pool, &[f.event_at(1_000)], NO_CAP)
            .await
            .unwrap();
        let id = row_for(&pool, &f).await.unwrap().id;
        set_url_verified(&pool, id, true).await.unwrap();
        assert!(row_for(&pool, &f).await.unwrap().url_verified_at.is_some());
        set_url_verified(&pool, id, false).await.unwrap();
        assert!(row_for(&pool, &f).await.unwrap().url_verified_at.is_none());
        cleanup(&pool, &[&f]).await;
    }
}
