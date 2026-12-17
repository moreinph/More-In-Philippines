//! Federation of MoreInLaw organizations. There is no central maintainer here: each instance's
//! Host keeps its own list. Public on relays: every organization's kind-30779 registration and
//! each instance's NIP-51 set of the organizations it knows. Private: which organizations this
//! Host verified. That list is signed but served only over HTTPS to approved peer instances
//! (NIP-98 auth) and never goes to a relay.
//!
//! A Host who sees an organization missing from "All organizations" should check, in order: its
//! registration carries the `moreinlaw` tag and reached a relay this instance reads
//! (`REGISTRY_RELAYS` / `HOST_BADGE_RELAYS`), its `/api/host_identity` answers with the same slug
//! and operator key, and the Federation panel's "Check now" shows no sync error.

use std::collections::{BTreeSet, HashSet};
use std::time::Duration;

use moreinlaw_kernel::params::routes;
use nostr_sdk::prelude::*;
use sqlx::PgPool;
use tracing::{info, warn};

use super::host_registration::{
    check_https_url, effective_api_base, input_from_lookup, parse_registration, valid_slug,
    HostRegistration, DISCOVERY_TAG, REGISTRATION_KIND,
};
use super::nostr_keys::host_operator_keys;
use super::org_relays::{fetch_all, publish_events, registry_relays};
use super::site_identity::{allow_private_urls, guarded_get, verify_site_identity};
use crate::components::errors::ApiError;
use crate::components::structs::host_identity::HostIdentityResponse;
use crate::components::structs::org_federation::*;

// The wire format of coordinates, lists and peer auth is shared by every instance and lives in
// the kernel crate; re-exported so callers of this module are unchanged.
pub use moreinlaw_kernel::count::{verified_by_count, PeerList};
pub use moreinlaw_kernel::lists::{
    build_org_set, build_verified_list, coord, parse_coord, parse_list, LIST_KIND, ORGS_SET_D,
    VERIFIED_SET_D,
};
pub use moreinlaw_kernel::nip98::{nip98_header, verify_nip98};
pub use moreinlaw_kernel::proof::{
    accept_registration, api_on_own_site, registration_for, NO_REGISTRATION_ERROR,
};

pub const VERIFICATIONS_PATH: &str = routes::FEDERATION_VERIFICATIONS;

const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const PEER_TIMEOUT: Duration = Duration::from_secs(10);
const PEER_MAX_BODY: usize = 512 * 1024;
const MAX_REGISTRATION_EVENTS: usize = 500;
const MAX_UNKNOWN_COORDS: usize = 500;
const COORD_CHUNK: usize = 100;
const PROOF_BATCH: i64 = 50;
const DEFAULT_SYNC_SECS: u64 = 3600;
const FIRST_SYNC_DELAY: Duration = Duration::from_secs(30);

const COLS: &str = "id, operator_pubkey, slug, name, portal_url, api_url, picture, relays, \
    registration_event, registration_created_at, source, proof_status, proved_at, proof_error, \
    peer_status, created_at, updated_at";

// ---------------------------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------------------------

pub fn org_coord(org: &FederationOrg) -> String {
    coord(&org.operator_pubkey, &org.slug)
}

pub fn summary_org(org: &FederationOrg, verified_by_us: bool, peers: &[PeerList]) -> SummaryOrg {
    let c = org_coord(org);
    let is_self = org.source == SOURCE_SELF;
    SummaryOrg {
        verified_by_count: verified_by_count(org.id, &c, is_self, verified_by_us, peers),
        coord: c,
        slug: org.slug.clone(),
        name: org.name.clone(),
        url: org.portal_url.clone(),
        picture: org.picture.clone(),
        verified_by_us,
        is_self,
    }
}

// ---------------------------------------------------------------------------------------------
// This instance's own configuration
// ---------------------------------------------------------------------------------------------

fn env_trim(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// This instance's API base from its own config, used to build the URL a peer must sign.
pub fn own_api_base() -> Option<String> {
    let portal = env_trim("HOST_ORG_URL")?;
    Some(effective_api_base(
        &portal,
        env_trim("HOST_API_URL").as_deref(),
    ))
}

fn operator_pubkey_quiet() -> Option<PublicKey> {
    Keys::parse(&env_trim("HOST_OPERATOR_NSEC")?)
        .ok()
        .map(|k| k.public_key())
}

pub fn own_summary_host() -> SummaryHost {
    let url = env_trim("HOST_ORG_URL");
    let picture = env_trim("HOST_ORG_PICTURE")
        .or_else(|| own_api_base().map(|base| format!("{base}/api/host_branding/org_icon")));
    let coord = match (operator_pubkey_quiet(), env_trim("HOST_ORG_SLUG")) {
        (Some(pk), Some(slug)) => Some(coord(&pk.to_hex(), &slug)),
        _ => None,
    };
    SummaryHost {
        name: env_trim("HOST_ORG_NAME"),
        url,
        picture,
        coord,
    }
}

// ---------------------------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------------------------

pub async fn list_orgs(pool: &PgPool) -> Result<Vec<FederationOrg>, ApiError> {
    Ok(sqlx::query_as::<_, FederationOrg>(&format!(
        "SELECT {COLS} FROM federation_orgs ORDER BY id"
    ))
    .fetch_all(pool)
    .await?)
}

pub async fn get_org(pool: &PgPool, id: i64) -> Result<FederationOrg, ApiError> {
    sqlx::query_as::<_, FederationOrg>(&format!("SELECT {COLS} FROM federation_orgs WHERE id = $1"))
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("Organization not found.".to_string()))
}

pub async fn verified_notes(
    pool: &PgPool,
) -> Result<std::collections::HashMap<i64, Option<String>>, ApiError> {
    let rows: Vec<(i64, Option<String>)> =
        sqlx::query_as("SELECT org_id, note FROM org_verifications")
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().collect())
}

pub async fn peer_lists(pool: &PgPool) -> Result<Vec<PeerList>, ApiError> {
    let rows = sqlx::query_as::<_, PeerListRow>(
        "SELECT l.org_id, o.proof_status, o.peer_status, l.coords
         FROM peer_verification_lists l JOIN federation_orgs o ON o.id = l.org_id",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| PeerList {
            org_id: r.org_id,
            proved: r.proof_status == PROOF_PROVED,
            active: r.peer_status == PEER_ACTIVE,
            coords: r.coords,
        })
        .collect())
}

pub async fn state(pool: &PgPool) -> Result<FederationState, ApiError> {
    Ok(sqlx::query_as::<_, FederationState>(
        "SELECT last_published_set_id, last_published_coords, last_sync_at, last_sync_error
         FROM federation_state WHERE id = 1",
    )
    .fetch_one(pool)
    .await?)
}

/// Proved, not hidden: what the public summary and the published set may include.
fn listable(org: &FederationOrg) -> bool {
    org.proof_status == PROOF_PROVED && org.peer_status != PEER_BLOCKED
}

pub async fn public_summary(pool: &PgPool) -> Result<SummaryResponse, ApiError> {
    let orgs = list_orgs(pool).await?;
    let notes = verified_notes(pool).await?;
    let peers = peer_lists(pool).await?;
    let orgs = orgs
        .iter()
        .filter(|o| listable(o))
        .map(|o| summary_org(o, notes.contains_key(&o.id), &peers))
        .collect();
    Ok(SummaryResponse {
        host: own_summary_host(),
        orgs,
    })
}

pub fn admin_org(
    org: &FederationOrg,
    notes: &std::collections::HashMap<i64, Option<String>>,
    peers: &[PeerList],
) -> AdminOrg {
    let verified = notes.contains_key(&org.id);
    let summary = summary_org(org, verified, peers);
    AdminOrg {
        id: org.id,
        coord: summary.coord,
        slug: org.slug.clone(),
        name: org.name.clone(),
        url: org.portal_url.clone(),
        picture: org.picture.clone(),
        source: org.source.clone(),
        proof_status: org.proof_status.clone(),
        proof_error: org.proof_error.clone(),
        proved_at: org.proved_at,
        peer_status: org.peer_status.clone(),
        verified_by_us: verified,
        note: notes.get(&org.id).cloned().flatten(),
        verified_by_count: summary.verified_by_count,
        is_self: summary.is_self,
    }
}

pub async fn admin_list(pool: &PgPool) -> Result<AdminListResponse, ApiError> {
    let orgs = list_orgs(pool).await?;
    let notes = verified_notes(pool).await?;
    let peers = peer_lists(pool).await?;
    Ok(AdminListResponse {
        orgs: orgs.iter().map(|o| admin_org(o, &notes, &peers)).collect(),
        state: state(pool).await?,
    })
}

/// The signed verified list, built fresh from this Host's verifications.
pub async fn current_verified_list(pool: &PgPool) -> Result<Event, ApiError> {
    let keys = host_operator_keys().ok_or_else(|| ApiError::Coded {
        status: actix_web::http::StatusCode::SERVICE_UNAVAILABLE,
        code: "FEDERATION_NOT_CONFIGURED",
        message: "This instance's Host operator key is not configured.".to_string(),
    })?;
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT o.operator_pubkey, o.slug FROM org_verifications v
         JOIN federation_orgs o ON o.id = v.org_id
         WHERE o.source <> 'self' AND o.proof_status = 'proved'",
    )
    .fetch_all(pool)
    .await?;
    let coords: Vec<String> = rows.iter().map(|(k, s)| coord(k, s)).collect();
    let name = env_trim("HOST_ORG_NAME").unwrap_or_else(|| "this instance".to_string());
    build_verified_list(&keys, &coords, &name).map_err(ApiError::Internal)
}

/// Whether `pubkey_hex` belongs to an organization this Host accepted as a peer.
pub async fn is_active_peer(pool: &PgPool, pubkey_hex: &str) -> Result<bool, ApiError> {
    let found: Option<(i64,)> = sqlx::query_as(
        "SELECT id FROM federation_orgs
         WHERE operator_pubkey = $1 AND peer_status = 'active' AND source <> 'self' LIMIT 1",
    )
    .bind(pubkey_hex)
    .fetch_optional(pool)
    .await?;
    Ok(found.is_some())
}

async fn upsert_registration(
    pool: &PgPool,
    reg: &HostRegistration,
    event: &Event,
    source: &str,
) -> Result<(), ApiError> {
    // The newest event wins; the source of an existing row is kept, and a moved address must be
    // proved again (self is always trusted).
    sqlx::query(
        "INSERT INTO federation_orgs
            (operator_pubkey, slug, name, portal_url, api_url, picture, relays,
             registration_event, registration_created_at, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (operator_pubkey, slug) DO UPDATE SET
            name = EXCLUDED.name,
            portal_url = EXCLUDED.portal_url,
            api_url = EXCLUDED.api_url,
            picture = EXCLUDED.picture,
            relays = EXCLUDED.relays,
            registration_event = EXCLUDED.registration_event,
            registration_created_at = EXCLUDED.registration_created_at,
            proof_status = CASE
                WHEN federation_orgs.source <> 'self'
                 AND (federation_orgs.portal_url IS DISTINCT FROM EXCLUDED.portal_url
                      OR federation_orgs.api_url IS DISTINCT FROM EXCLUDED.api_url)
                THEN 'unchecked' ELSE federation_orgs.proof_status END,
            updated_at = now()
         WHERE federation_orgs.registration_created_at IS NULL
            OR federation_orgs.registration_created_at < EXCLUDED.registration_created_at",
    )
    .bind(event.pubkey.to_hex())
    .bind(&reg.slug)
    .bind(&reg.name)
    .bind(&reg.portal_url)
    .bind(&reg.api_url)
    .bind(&reg.picture)
    .bind(&reg.relays)
    .bind(serde_json::from_str::<serde_json::Value>(&event.as_json()).ok())
    .bind(reg.created_at)
    .bind(source)
    .execute(pool)
    .await?;
    Ok(())
}

async fn upsert_self(pool: &PgPool, pubkey_hex: &str) -> Result<(), String> {
    let input = input_from_lookup(|k| std::env::var(k).ok())?;
    let picture = input.picture.clone().or_else(|| {
        Some(format!(
            "{}/api/host_branding/org_icon",
            effective_api_base(&input.portal_url, input.api_url.as_deref())
        ))
    });
    sqlx::query(
        "INSERT INTO federation_orgs
            (operator_pubkey, slug, name, portal_url, api_url, picture, relays, source,
             proof_status, proved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'self', 'proved', now())
         ON CONFLICT (operator_pubkey, slug) DO UPDATE SET
            name = EXCLUDED.name, portal_url = EXCLUDED.portal_url, api_url = EXCLUDED.api_url,
            picture = EXCLUDED.picture, relays = EXCLUDED.relays, source = 'self',
            proof_status = 'proved', proved_at = now(), proof_error = NULL,
            peer_status = 'none', updated_at = now()",
    )
    .bind(pubkey_hex)
    .bind(&input.slug)
    .bind(&input.name)
    .bind(&input.portal_url)
    .bind(&input.api_url)
    .bind(&picture)
    .bind(&input.relays)
    .execute(pool)
    .await
    .map_err(|e| format!("could not record this instance: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Relays
// ---------------------------------------------------------------------------------------------

async fn fetch_from_relays(filter: Filter) -> Result<Vec<Event>, String> {
    let relays = registry_relays();
    if relays.is_empty() {
        return Err("no relays are configured".to_string());
    }
    let client = Client::default();
    for relay in &relays {
        if let Err(e) = client.add_relay(relay).await {
            warn!(%relay, error = %e, "[FEDERATION] failed to add relay");
        }
    }
    client.connect().await;
    let events = fetch_all(&client, filter, FETCH_TIMEOUT).await;
    client.disconnect().await;
    events.map_err(|e| format!("could not read from the relays: {e}"))
}

/// Fetches and stores the 30779 registrations behind coordinates no row exists for yet.
async fn adopt_unknown_coords(pool: &PgPool, coords: &[String]) -> Result<usize, String> {
    let known: HashSet<String> = list_orgs(pool)
        .await
        .map_err(|e| e.to_string())?
        .iter()
        .map(org_coord)
        .collect();
    let unknown: Vec<(String, String)> = coords
        .iter()
        .filter(|c| !known.contains(*c))
        .filter_map(|c| parse_coord(c))
        .take(MAX_UNKNOWN_COORDS)
        .collect();
    let wanted: HashSet<String> = unknown.iter().map(|(k, s)| coord(k, s)).collect();
    let mut adopted = 0;
    for chunk in unknown.chunks(COORD_CHUNK) {
        let authors: Vec<PublicKey> = chunk
            .iter()
            .filter_map(|(k, _)| PublicKey::from_hex(k).ok())
            .collect();
        let slugs: Vec<String> = chunk.iter().map(|(_, s)| s.clone()).collect();
        let filter = Filter::new()
            .kind(Kind::Custom(REGISTRATION_KIND))
            .authors(authors)
            .identifiers(slugs)
            .limit(chunk.len() * 2);
        for ev in fetch_from_relays(filter).await? {
            let Ok(reg) = parse_registration(&ev) else {
                continue;
            };
            if wanted.contains(&coord(&ev.pubkey.to_hex(), &reg.slug))
                && upsert_registration(pool, &reg, &ev, "peer_set")
                    .await
                    .is_ok()
            {
                adopted += 1;
            }
        }
    }
    Ok(adopted)
}

// ---------------------------------------------------------------------------------------------
// Address proof
// ---------------------------------------------------------------------------------------------

fn npub_of(hex: &str) -> Result<String, String> {
    PublicKey::from_hex(hex)
        .map_err(|_| "the stored operator key is invalid".to_string())?
        .to_bech32()
        .map_err(|e| format!("could not encode the operator key: {e}"))
}

const WAITING_ERROR: &str = "Waiting for this organization's signed registration on the relays";

/// The row's stored signed registration must come from its operator key and match its address.
fn signed_registration_matches(org: &FederationOrg) -> Result<(), String> {
    let no_reg = || NO_REGISTRATION_ERROR.to_string();
    let json = org
        .registration_event
        .as_ref()
        .ok_or_else(|| WAITING_ERROR.to_string())?;
    let event = Event::from_json(json.to_string()).map_err(|_| no_reg())?;
    let key = PublicKey::from_hex(&org.operator_pubkey).map_err(|_| no_reg())?;
    let reg = accept_registration(&event, &key, &org.slug, &org.portal_url)?;
    if reg.api_url != org.api_url {
        return Err(no_reg());
    }
    Ok(())
}

/// Runs the address proof and records the outcome on the row. Proved needs a signed
/// registration from the operator key, an API on the organization's own site, and a matching
/// answer from `/api/host_identity`.
pub async fn run_proof(pool: &PgPool, org: &FederationOrg) -> Result<(), ApiError> {
    let outcome = match signed_registration_matches(org) {
        Err(e) => Err((PROOF_UNCHECKED, e)),
        Ok(()) => match api_on_own_site(&org.portal_url, org.api_url.as_deref()) {
            Err(e) => Err((PROOF_FAILED, e)),
            Ok(()) => match npub_of(&org.operator_pubkey) {
                Ok(npub) => {
                    verify_site_identity(
                        &org.slug,
                        &npub,
                        &org.portal_url,
                        org.api_url.as_deref(),
                        allow_private_urls(),
                    )
                    .await
                }
                Err(e) => Err(e),
            }
            .map_err(|e| (PROOF_FAILED, e)),
        },
    };
    if let Err((_, reason)) = &outcome {
        warn!(slug = %org.slug, %reason, "[FEDERATION] address proof not passed");
    }
    let (status, error) = match outcome {
        Ok(()) => (PROOF_PROVED, None),
        Err((status, reason)) => (status, Some(reason)),
    };
    sqlx::query(
        "UPDATE federation_orgs SET proof_status = $2, proof_error = $3,
            proved_at = CASE WHEN $2 = 'proved' THEN now() ELSE proved_at END, updated_at = now()
         WHERE id = $1",
    )
    .bind(org.id)
    .bind(status)
    .bind(error)
    .execute(pool)
    .await?;
    Ok(())
}

/// Adds an organization by its portal address: asks the site who it is, stores it and proves
/// it. `from_hello` marks an unsolicited request, which waits as a pending peer.
pub async fn add_org_by_url(
    pool: &PgPool,
    raw_url: &str,
    from_hello: bool,
) -> Result<FederationOrg, ApiError> {
    let url = raw_url.trim();
    check_https_url("url", url, false).map_err(ApiError::BadRequest)?;
    let body = guarded_get(
        &format!("{}/api/host_identity", effective_api_base(url, None)),
        allow_private_urls(),
        Duration::from_secs(5),
        4096,
        None,
    )
    .await
    .map_err(|e| ApiError::BadRequest(format!("Could not verify that address: {e}.")))?;
    let identity: HostIdentityResponse = serde_json::from_slice(&body).map_err(|_| {
        ApiError::BadRequest("That site did not answer with a MoreInLaw identity.".to_string())
    })?;
    let pubkey = PublicKey::from_bech32(&identity.operator_npub)
        .map_err(|_| ApiError::BadRequest("That site's operator key is invalid.".to_string()))?;
    if !valid_slug(&identity.slug) {
        return Err(ApiError::BadRequest(
            "That site's organization slug is invalid.".to_string(),
        ));
    }

    // The identity answer is unsigned, so this only records the claim. Name, address and logo
    // come solely from the registration the relay sync stores, and a row without one is never
    // proved, listed, counted or published.
    let source = if from_hello { "hello" } else { "manual" };
    sqlx::query(
        "INSERT INTO federation_orgs (operator_pubkey, slug, name, portal_url, source)
         VALUES ($1, $2, $2, $3, $4) ON CONFLICT (operator_pubkey, slug) DO NOTHING",
    )
    .bind(pubkey.to_hex())
    .bind(&identity.slug)
    .bind(url)
    .bind(source)
    .execute(pool)
    .await?;
    // Never auto-activates: an unsolicited hello only queues the organization as a pending peer.
    if from_hello {
        sqlx::query(
            "UPDATE federation_orgs SET peer_status = 'pending', updated_at = now()
             WHERE operator_pubkey = $1 AND slug = $2 AND peer_status = 'none'
               AND source <> 'self'",
        )
        .bind(pubkey.to_hex())
        .bind(&identity.slug)
        .execute(pool)
        .await?;
    }
    // Pick the registration up sooner than the next sync. Empty or failed just means waiting.
    if let Err(e) = fetch_registration_for(pool, &pubkey, &identity.slug).await {
        warn!(slug = %identity.slug, error = %e, "[FEDERATION] targeted registration fetch failed");
    }
    let org = sqlx::query_as::<_, FederationOrg>(&format!(
        "SELECT {COLS} FROM federation_orgs WHERE operator_pubkey = $1 AND slug = $2"
    ))
    .bind(pubkey.to_hex())
    .bind(&identity.slug)
    .fetch_one(pool)
    .await?;
    if org.source != SOURCE_SELF {
        run_proof(pool, &org).await?;
    }
    get_org(pool, org.id).await
}

/// Reads one operator's registration from the relays through the same upsert the sync uses.
async fn fetch_registration_for(
    pool: &PgPool,
    pubkey: &PublicKey,
    slug: &str,
) -> Result<(), String> {
    let filter = Filter::new()
        .kind(Kind::Custom(REGISTRATION_KIND))
        .author(*pubkey)
        .identifier(slug)
        .limit(5);
    for ev in fetch_from_relays(filter).await? {
        if let Ok(reg) = registration_for(&ev, pubkey, slug) {
            upsert_registration(pool, &reg, &ev, "relay")
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------------------------

async fn sync_relays(pool: &PgPool, report: &mut SyncReport) -> Result<(), String> {
    let regs = fetch_from_relays(Filter::new()
        .kind(Kind::Custom(REGISTRATION_KIND))
        .hashtag(DISCOVERY_TAG)
        .limit(MAX_REGISTRATION_EVENTS))
    .await?;
    for ev in &regs {
        if let Ok(reg) = parse_registration(ev) {
            upsert_registration(pool, &reg, ev, "relay")
                .await
                .map_err(|e| e.to_string())?;
            report.registrations_seen += 1;
        }
    }
    let sets = fetch_from_relays(Filter::new()
        .kind(Kind::from(LIST_KIND as u16))
        .identifier(ORGS_SET_D)
        .hashtag(DISCOVERY_TAG)
        .limit(MAX_REGISTRATION_EVENTS))
    .await?;
    let mut coords = BTreeSet::new();
    for ev in &sets {
        if let Ok(list) = parse_list(ev, ORGS_SET_D, &ev.pubkey) {
            coords.extend(list);
        }
    }
    let coords: Vec<String> = coords.into_iter().collect();
    adopt_unknown_coords(pool, &coords).await?;
    Ok(())
}

async fn poll_peer(
    pool: &PgPool,
    keys: &Keys,
    peer: &FederationOrg,
    base: &str,
) -> Result<(), String> {
    let url = format!("{base}{VERIFICATIONS_PATH}");
    let header = nip98_header(keys, &url, "GET")?;
    let body = guarded_get(
        &url,
        allow_private_urls(),
        PEER_TIMEOUT,
        PEER_MAX_BODY,
        Some(&header),
    )
    .await?;
    let event = Event::from_json(String::from_utf8_lossy(&body).as_ref())
        .map_err(|_| "the peer's list is not a Nostr event".to_string())?;
    let peer_key = PublicKey::from_hex(&peer.operator_pubkey)
        .map_err(|_| "the peer's stored key is invalid".to_string())?;
    let coords = parse_list(&event, VERIFIED_SET_D, &peer_key)?;
    let event_json = serde_json::from_str::<serde_json::Value>(&event.as_json())
        .map_err(|_| "could not store the peer's list".to_string())?;
    sqlx::query(
        "INSERT INTO peer_verification_lists (org_id, event, coords, list_created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id) DO UPDATE SET event = EXCLUDED.event, coords = EXCLUDED.coords,
            list_created_at = EXCLUDED.list_created_at, fetched_at = now()
         WHERE peer_verification_lists.list_created_at < EXCLUDED.list_created_at",
    )
    .bind(peer.id)
    .bind(event_json)
    .bind(&coords)
    .bind(event.created_at.as_secs() as i64)
    .execute(pool)
    .await
    .map_err(|e| format!("could not store the peer's list: {e}"))?;
    adopt_unknown_coords(pool, &coords).await.map(|_| ())
}

async fn sync_peers(pool: &PgPool, keys: &Keys, report: &mut SyncReport) -> Result<(), String> {
    let peers: Vec<FederationOrg> = list_orgs(pool)
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|o| {
            o.peer_status == PEER_ACTIVE
                && o.proof_status == PROOF_PROVED
                && o.source != SOURCE_SELF
        })
        .collect();
    for peer in &peers {
        let base = effective_api_base(&peer.portal_url, peer.api_url.as_deref());
        report.peers_polled += 1;
        if let Err(e) = poll_peer(pool, keys, peer, &base).await {
            warn!(slug = %peer.slug, error = %e, "[FEDERATION] could not read a peer's list");
            report.errors.push(format!("peer {}: {e}", peer.slug));
        }
    }
    Ok(())
}

async fn sync_proofs(pool: &PgPool, report: &mut SyncReport) -> Result<(), String> {
    let due: Vec<FederationOrg> = sqlx::query_as::<_, FederationOrg>(&format!(
        "SELECT {COLS} FROM federation_orgs
         WHERE source <> 'self'
           AND (proof_status <> 'proved' OR proved_at IS NULL
                OR proved_at < now() - interval '24 hours')
         ORDER BY updated_at ASC LIMIT $1"
    ))
    .bind(PROOF_BATCH)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;
    for org in &due {
        run_proof(pool, org).await.map_err(|e| e.to_string())?;
        report.proofs_run += 1;
    }
    Ok(())
}

async fn publish_set(pool: &PgPool, keys: &Keys, report: &mut SyncReport) -> Result<(), String> {
    let mut coords: Vec<String> = list_orgs(pool)
        .await
        .map_err(|e| e.to_string())?
        .iter()
        .filter(|o| listable(o))
        .map(org_coord)
        .collect();
    coords.sort();
    coords.dedup();
    let st = state(pool).await.map_err(|e| e.to_string())?;
    if coords == st.last_published_coords {
        return Ok(());
    }
    let event = build_org_set(keys, &coords)?;
    publish_events(keys, &registry_relays(), vec![event.clone()]).await?;
    sqlx::query(
        "UPDATE federation_state SET last_published_set_id = $1, last_published_coords = $2
         WHERE id = 1",
    )
    .bind(event.id.to_hex())
    .bind(&coords)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    report.published = true;
    Ok(())
}

/// One full pass. A step that fails is logged and recorded but does not stop the others.
pub async fn sync_federation(pool: &PgPool) -> Result<SyncReport, ApiError> {
    let mut report = SyncReport::default();
    let Some(keys) = host_operator_keys() else {
        report.skipped = Some("HOST_OPERATOR_NSEC is not configured.".to_string());
        return Ok(report);
    };
    if registry_relays().is_empty() {
        report.skipped =
            Some("REGISTRY_RELAYS or HOST_BADGE_RELAYS is not configured.".to_string());
        return Ok(report);
    }

    if let Err(e) = upsert_self(pool, &keys.public_key().to_hex()).await {
        report.errors.push(format!("self: {e}"));
    }
    if let Err(e) = sync_relays(pool, &mut report).await {
        report.errors.push(format!("relays: {e}"));
    }
    if let Err(e) = sync_peers(pool, &keys, &mut report).await {
        report.errors.push(format!("peers: {e}"));
    }
    if let Err(e) = sync_proofs(pool, &mut report).await {
        report.errors.push(format!("proofs: {e}"));
    }
    if let Err(e) = publish_set(pool, &keys, &mut report).await {
        report.errors.push(format!("publish: {e}"));
    }
    for e in &report.errors {
        warn!(error = %e, "[FEDERATION] sync step failed");
    }
    let joined = (!report.errors.is_empty()).then(|| report.errors.join("; "));
    sqlx::query(
        "UPDATE federation_state SET last_sync_at = now(), last_sync_error = $1 WHERE id = 1",
    )
    .bind(joined)
    .execute(pool)
    .await?;
    Ok(report)
}

/// Runs on every instance. Idles (logged once) until the operator key and relays are set.
pub fn start_federation_worker(pool: PgPool) {
    let every = Duration::from_secs(
        std::env::var("FEDERATION_SYNC_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|secs| *secs > 0)
            .unwrap_or(DEFAULT_SYNC_SECS),
    );
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_SYNC_DELAY).await;
        let mut told = false;
        loop {
            match sync_federation(&pool).await {
                Ok(r) if r.skipped.is_some() => {
                    if !told {
                        info!(reason = ?r.skipped, "[FEDERATION] sync disabled on this instance");
                        told = true;
                    }
                }
                Ok(r) => info!(?r, "[FEDERATION] sync finished"),
                Err(e) => warn!(error = %e, "[FEDERATION] sync failed; will retry"),
            }
            tokio::time::sleep(every).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(c: char) -> String {
        c.to_string().repeat(64)
    }

    #[test]
    fn listable_hides_unproved_and_blocked() {
        let mk = |proof: &str, peer: &str| FederationOrg {
            id: 1,
            operator_pubkey: hex('a'),
            slug: "alpha-law".into(),
            name: "Alpha".into(),
            portal_url: "https://alpha.example".into(),
            api_url: None,
            picture: None,
            relays: vec![],
            registration_event: None,
            registration_created_at: None,
            source: "relay".into(),
            proof_status: proof.into(),
            proved_at: None,
            proof_error: None,
            peer_status: peer.into(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        assert!(listable(&mk(PROOF_PROVED, PEER_NONE)));
        assert!(listable(&mk(PROOF_PROVED, PEER_PENDING)));
        assert!(!listable(&mk(PROOF_PROVED, PEER_BLOCKED)));
        assert!(!listable(&mk(PROOF_FAILED, PEER_NONE)));
        assert!(!listable(&mk(PROOF_UNCHECKED, PEER_ACTIVE)));
    }

    fn reg_input(url: &str) -> crate::components::services::host_registration::RegistrationInput {
        crate::components::services::host_registration::RegistrationInput {
            slug: "alpha-law".into(),
            name: "Alpha".into(),
            portal_url: url.into(),
            api_url: None,
            relays: vec!["wss://nos.lol".into()],
            geohash: None,
            picture: None,
        }
    }

    fn row_with(event: Option<&Event>, url: &str, api: Option<&str>) -> FederationOrg {
        let keys_hex = event.map(|e| e.pubkey.to_hex()).unwrap_or_else(|| hex('a'));
        FederationOrg {
            id: 1,
            operator_pubkey: keys_hex,
            slug: "alpha-law".into(),
            name: "Alpha".into(),
            portal_url: url.into(),
            api_url: api.map(str::to_string),
            picture: None,
            relays: vec![],
            registration_event: event.map(|e| serde_json::from_str(&e.as_json()).unwrap()),
            registration_created_at: None,
            source: "hello".into(),
            proof_status: PROOF_UNCHECKED.into(),
            proved_at: None,
            proof_error: None,
            peer_status: PEER_PENDING.into(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn an_unsigned_or_mismatched_row_cannot_be_proved() {
        use crate::components::services::host_registration::build_registration_event;
        let keys = Keys::generate();
        let ev = build_registration_event(&keys, &reg_input("https://alpha.example")).unwrap();
        assert!(
            signed_registration_matches(&row_with(Some(&ev), "https://alpha.example", None))
                .is_ok()
        );
        assert_eq!(
            signed_registration_matches(&row_with(None, "https://alpha.example", None))
                .unwrap_err(),
            WAITING_ERROR
        );
        // A hello cannot move a signed row to another address, or point its API elsewhere.
        assert!(
            signed_registration_matches(&row_with(Some(&ev), "https://victim.ph", None)).is_err()
        );
        assert!(signed_registration_matches(&row_with(
            Some(&ev),
            "https://alpha.example",
            Some("https://api.attacker.com")
        ))
        .is_err());
    }
}
