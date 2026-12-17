//! Server-side Nostr badge publishing (Contact Lawyers only).
//!
//! The verified-lawyer badge is published from the backend at the approval
//! chokepoint — never from the client at signup — so an MoreInLaw-attested
//! lawyer claim is only ever broadcast for a vetted account.
//!
//! Two-tier signing (decided): the event is **Host-authored** — signed with the
//! per-Host operator key (`HOST_OPERATOR_NSEC`), with the lawyer referenced via a
//! `p` tag. The event's own signature *is* the Host attestation (that is what a
//! verifier checks), which is the honest, federation-aligned trust model: Host A's
//! signature present and Host B's absent is meaningful for multi-homed accounts,
//! and it underpins the future Global Server Directory. The maintainer key
//! (`AUTODRAFTER_SECRET`) is reserved for Host-level directory announcements.
//!
//! Proprietary kind, closed federation (decided 2026-07-27): the Global Server
//! Directory and lawyer multi-homing are designed to work only between
//! MoreInLaw instances (including white-labelled ones under a firm's own
//! branding), so this event being unrecognised by third-party Nostr apps is
//! intentional, not a gap to migrate away via NIP-58.
//!
//! **BADGE_KIND is 30777, not the original 10777** (fixed 2026-07-27, never
//! having successfully published before this fix — see below). Kinds 10000-19999
//! are NIP-01 *replaceable*: a relay keeps only the latest event per
//! `(pubkey, kind)`. Every lawyer badge shares the same author (the Host operator
//! key) and the same kind, so under 10777 every Host could have at most ONE live
//! lawyer badge on the relays — approving a second lawyer would silently evict
//! the first lawyer's attestation. 30000-39999 is *parameterized*-replaceable:
//! relays key on `(pubkey, kind, d)`, so the `["d", <lawyer hex>]` tag below
//! gives each (Host, lawyer) pair its own slot. This is a NIP-01 addressable-kind
//! mechanic, not a NIP-58 adoption — the kind stays proprietary and closed.
//!
//! `active` events carry a NIP-40 `["expiration", <unix>]` tag: `last_renewed_at` plus the
//! renewal window (`services::lawyer_renewal`). `revoked` events never expire.
//!
//! Being addressable also gives revocation real teeth: re-publishing to the same
//! `(pubkey, kind, d)` *supersedes* the prior event on every conforming relay, so
//! the `["status", "active"|"revoked"]` tag lets a verifier read current state
//! rather than trusting the event's mere existence — the architecture doc's own
//! stated verification requirement. Nostr has no reliable delete (NIP-09 is
//! advisory), so this in-band supersession is the closest thing to real
//! revocation this layer can offer; the platform (`revoked_at`) stays
//! authoritative for gating regardless.
//!
//! The `verified_by` and `Domain:` tags from the original event were dropped:
//! `verified_by` is redundant (the event's own signature already is the
//! attestation) and `Domain:` was the one tag adding disclosure beyond what
//! `GET /db_api/lawyers` already serves unauthenticated (see
//! `lawyer-badge-architecture.md`'s Nostr Badge Layer section for the full
//! privacy assessment) — both are permanent once published, so dropped fields
//! never accidentally leak.
//!
//! The platform badge (DB row + image) is issued independently and remains
//! authoritative for gating; the Nostr layer is the portable, publicly-verifiable
//! copy.
//!
//! **Delivery is retried, not fire-and-forget.** `approve_lawyer`/`badge_request`
//! no longer call this module's publish function directly and inline with
//! approval — that used to mean a misconfigured key/relay set, or a transient
//! relay failure at that exact moment, silently and permanently lost the Nostr
//! publish with no retry. `attempt_account_badge` now only creates the
//! `account_badges` row (`nostr_delivery_status` defaults to `'pending'`), and
//! `services::nostr_badge_outbox` is the sole caller of [`try_publish_badge`],
//! polling for pending/failed rows and retrying with exponential backoff.
//! This module still never blocks or fails the approval request itself;
//! it just no longer needs to swallow the *retry* problem too.
//!
//! ## Additive NIP-58 dual-publish (decided, not a replacement for kind 30777)
//!
//! Kind 30777 stays authoritative and unchanged — it is the only event with
//! working revocation (see below). On top of it, this module also publishes
//! standard NIP-58 badge events so third-party Nostr clients (Damus, Amethyst,
//! etc.) can render the badge, which they never will for a proprietary kind:
//!
//! - **Kind 30009 (Badge Definition)** — one per Host, addressable on a constant
//!   `d` (`NIP58_DEFINITION_SLUG`), built by [`ensure_badge_definition`].
//!   Idempotent to republish every approval: same `d`, same content, so relays
//!   just keep the latest — a practical no-op after the first publish.
//! - **Kind 8 (Badge Award)** — one per lawyer, built by
//!   [`publish_nip58_award`]. **Not addressable.** Every send is a new,
//!   permanent event, so it is only ever sent once per lawyer (guarded by the
//!   `nip58_award_event_id` column already being set) and only on the
//!   `status == "active"` path — there is no "un-award."
//! - **Kind 30008 (Profile Badges)** — the recipient's own acceptance,
//!   published **client-side** by the lawyer with their own key
//!   (`NostrUtilsMan.ts`'s `publishProfileBadges`), referencing the coordinate
//!   this module writes back to `account_badges.nip58_badge_coordinate`. This
//!   module never builds or signs that event.
//!
//! **Revocation gap, accepted, not fixed here.** A kind-8 award cannot be
//! un-awarded — NIP-58 defines no revocation mechanism at all. A lawyer whose
//! platform badge is later revoked (`revoked_at` set, kind 30777 superseded to
//! `status: revoked`) will still have a **permanent** kind-8 award — and, if
//! they clicked Accept, a kind-30008 acceptance — visible on relays forever.
//! The addressable kind-30777 event is superseded to `revoked` by the outbox
//! (`services::lawyer_revocation` queues it), but the kind-8 award and
//! kind-30008 acceptance are permanent non-addressable events plus a
//! third-party-rendered profile chip. See `docs/badges/nip58-migration-feasibility.md`'s revocation
//! section. The platform (`revoked_at`) stays authoritative for gating
//! regardless — nothing in this module's revocation gap affects access control.
//!
//! **Not the deleted C1 pattern.** C1 (fixed 2026-07-27) was the server
//! building a ready-to-sign attestation-of-role and handing it to the client to
//! sign on the server's behalf — a forgeable "sign whatever we tell you" hole.
//! The kind-30008 client-side flow is the opposite shape: the lawyer signs a
//! **self-authored acceptance event** referencing a definition and award this
//! module already published independently, under the Host operator key, with
//! no client input into their content. The client cannot fabricate an award
//! for itself — kind 8 requires `HOST_OPERATOR_NSEC`, which it never holds —
//! it can only choose to broadcast that it accepts an award that already
//! exists.

use std::collections::{HashMap, HashSet};
use std::sync::PoisonError;
use std::time::{Duration, Instant};

use nostr_sdk::prelude::*;
use sqlx::PgPool;
use tracing::{error, info, warn};

use super::badge_relay_delivery::{choose_primary, relay_results, RelayResult};
use super::lawyer_renewal::{badge_expiration_unix, renewal_window_secs};
use super::nostr_keys::host_operator_keys;
use super::org_relays::{host_relays, sent};
use super::relay_pacer::{classify, cool_down, pacer};
use super::relay_policy::publish_order;
use moreinlaw_kernel::badge::build_badge;
use moreinlaw_kernel::params::NIP58_DEFINITION_SLUG;

/// Build (but do not send) the Host's NIP-58 kind-30009 Badge Definition.
/// Reads artwork/copy from `HOST_BADGE_NAME` / `HOST_BADGE_DESCRIPTION` /
/// `HOST_BADGE_IMAGE_URL` / `HOST_BADGE_THUMB_URL` — any of these being unset
/// skips only the NIP-58 layer (kind 30777 is unaffected). Safe to call and
/// send every approval: the `d` tag is constant, so a relay just supersedes
/// the prior definition with (typically) identical content.
fn build_badge_definition(keys: &Keys) -> Option<Event> {
    let name = std::env::var("HOST_BADGE_NAME")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let description = std::env::var("HOST_BADGE_DESCRIPTION")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let image_url = std::env::var("HOST_BADGE_IMAGE_URL")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let thumb_url = std::env::var("HOST_BADGE_THUMB_URL")
        .ok()
        .filter(|v| !v.trim().is_empty());

    let (name, description, image_url) = match (name, description, image_url) {
        (Some(n), Some(d), Some(i)) => (n, d, i),
        _ => {
            warn!("HOST_BADGE_NAME/DESCRIPTION/IMAGE_URL not fully set — skipping NIP-58 publish");
            return None;
        }
    };

    // 0.44 takes a parsed Url where 0.33 took any string; an unparsable one skips the layer, as unset does.
    let (image_url, thumb_url) = match (
        Url::parse(&image_url),
        thumb_url.as_deref().map(Url::parse).transpose(),
    ) {
        (Ok(i), Ok(t)) => (i, t),
        _ => {
            warn!("HOST_BADGE_IMAGE_URL/THUMB_URL is not a valid URL — skipping NIP-58 publish");
            return None;
        }
    };
    let thumbnails = thumb_url
        .map(|url| vec![(url, Some(ImageDimensions::new(254, 254)))])
        .unwrap_or_default();

    let builder = EventBuilder::define_badge(
        NIP58_DEFINITION_SLUG,
        Some(name.as_str()),
        Some(description.as_str()),
        Some(image_url),
        Some(ImageDimensions::new(1024, 1024)),
        thumbnails,
    );

    match builder.sign_with_keys(keys) {
        Ok(ev) => Some(ev),
        Err(e) => {
            error!(error = %e, "failed to build/sign NIP-58 badge definition");
            None
        }
    }
}

/// Build (but do not send) the Host's NIP-58 kind-8 Badge Award for
/// `lawyer_pubkey`, referencing `definition`. Not addressable — the caller
/// must only send this once per lawyer, ever (see the module doc).
fn build_badge_award(keys: &Keys, definition: &Event, lawyer_pubkey: PublicKey) -> Option<Event> {
    let builder = match EventBuilder::award_badge(definition, [lawyer_pubkey])
    {
        Ok(b) => b,
        Err(e) => {
            error!(error = %e, "failed to build NIP-58 badge award");
            return None;
        }
    };
    // 0.44 drops a p tag naming the signer; keep it so the award stays as 0.33 built it.
    match builder.allow_self_tagging().sign_with_keys(keys) {
        Ok(ev) => Some(ev),
        Err(e) => {
            error!(error = %e, "failed to sign NIP-58 badge award");
            None
        }
    }
}

/// Why a delivery attempt didn't produce a published badge, and what the caller
/// (the outbox worker) should do about it.
pub enum BadgeError {
    /// `HOST_OPERATOR_NSEC` isn't configured. Not a
    /// delivery failure — nothing can sign the badge yet — so the outbox
    /// reverts the row to `pending` without burning an attempt or backing off.
    Unconfigured,
    /// Will never succeed on retry (e.g. a malformed npub, or event
    /// build/signing failure — both deterministic). The outbox abandons
    /// immediately rather than retrying something that can't change.
    Permanent(String),
    /// Transient — a relay/network failure. The outbox retries with backoff.
    Retryable(String),
    /// Every relay is at its limit or asked us to wait; nothing failed. The outbox puts the
    /// badge back for this long without counting an attempt.
    Paced(Duration),
}

/// Result of a successful publish, for the caller to persist.
pub struct PublishedBadge {
    pub event_id: String,
    pub nip58_award_event_id: Option<String>,
    pub nip58_badge_coordinate: Option<String>,
    /// What each relay tried answered to the kind-30777 event.
    pub relays: Vec<RelayResult>,
    /// Relays not tried yet: each gets its copy later, at its own pace.
    pub copies: Vec<String>,
}

/// A client signed with the Host key, kept for one drain of the outbox and connected by
/// [`connect_badge_relays`]. Opening one per badge cost a full set of relay handshakes per
/// lawyer; at 10,000 claims that was most of the queue's time.
pub fn new_badge_client() -> Result<Client, BadgeError> {
    // Per-Host operator key. Absent in dev / unconfigured Hosts → nowhere to
    // publish yet (the platform badge still exists); do not fall back to any
    // other key.
    let keys = host_operator_keys().ok_or(BadgeError::Unconfigured)?;
    Ok(Client::new(keys))
}

pub async fn connect_badge_relays(client: &Client) {
    // Always includes the kernel's defaults, which the frontend also reads (exact URLs, incl.
    // trailing slash), so a published badge appears after refresh.
    for relay in publish_order(&host_relays()) {
        if let Err(e) = client.add_relay(relay.as_str()).await {
            warn!(relay = %relay, error = %e, "failed to add relay");
        }
    }
    client.connect().await;
}

/// Build, sign, and publish (or supersede) the Host-authored, addressable
/// lawyer badge for `lawyer_npub` with `status`, through the drain's `client`. Does not touch the
/// database except to check whether a NIP-58 award was already sent — callers persist
/// the result via [`record_publish_success`].
pub async fn try_publish_badge(
    pool: &PgPool,
    client: &Client,
    lawyer_npub: &str,
    status: &str,
    reviewed_override: Option<Option<String>>,
) -> Result<PublishedBadge, BadgeError> {
    let keys = host_operator_keys().ok_or(BadgeError::Unconfigured)?;
    let order = publish_order(&host_relays());
    let event = build_lawyer_badge(pool, &keys, lawyer_npub, status, reviewed_override).await?;
    let lawyer_pubkey = PublicKey::from_bech32(lawyer_npub)
        .map_err(|e| BadgeError::Permanent(format!("invalid lawyer npub: {e}")))?;
    let event_id_hex = event.id.to_hex();

    // One relay at a time, in priority order, each only while it has room: sending to every
    // relay at once is what got this server's address banned by a noteguard relay. The others
    // get their copy from the outbox's retry pass, at their own pace.
    //
    // A kind-8 award cannot be un-awarded, so NIP-58 rides only on "active". Its events go to
    // the primary only, so the room for them is reserved with the badge's: taken one by one,
    // the badge used the last of a slow relay's room and the definition never went.
    let definition = if status == "active" {
        build_badge_definition(&keys)
    } else {
        None
    };
    let already_awarded: Option<bool> = if definition.is_some() {
        sqlx::query_scalar!(
            "SELECT nip58_award_event_id IS NOT NULL AS \"has_award!\"
             FROM account_badges
             WHERE npub = $1 AND badge_type = 'lawyer' AND revoked_at IS NULL",
            lawyer_npub
        )
        .fetch_optional(pool)
        .await
        .unwrap_or(None)
    } else {
        None
    };
    let award_needed = definition.is_some() && already_awarded != Some(true);
    let definition_due: HashSet<String> = if definition.is_some() {
        let p = pacer().lock().unwrap_or_else(PoisonError::into_inner);
        order
            .iter()
            .filter(|r| p.needs_definition(r))
            .cloned()
            .collect()
    } else {
        HashSet::new()
    };
    let need =
        |relay: &str| 1 + u32::from(definition_due.contains(relay)) + u32::from(award_needed);

    let mut tried: HashSet<String> = HashSet::new();
    let mut failed: HashMap<String, Option<String>> = HashMap::new();
    let (primary, reserved) = loop {
        let next = choose_primary(
            &order,
            &tried,
            &mut pacer().lock().unwrap_or_else(PoisonError::into_inner),
            Instant::now(),
            need,
        );
        let (relay, reserved) = match next {
            Ok(chosen) => chosen,
            Err(wait) => {
                let all_asked_to_wait = failed
                    .values()
                    .all(|e| cool_down(classify(e.as_deref().unwrap_or(""))).is_some());
                return Err(if all_asked_to_wait {
                    BadgeError::Paced(wait)
                } else {
                    BadgeError::Retryable(format!(
                        "no relay took the badge: {}",
                        failed
                            .iter()
                            .map(|(r, e)| format!("{r}: {}", e.as_deref().unwrap_or("?")))
                            .collect::<Vec<_>>()
                            .join("; ")
                    ))
                });
            }
        };
        tried.insert(relay.clone());
        match sent(client.send_event_to([relay.as_str()], &event).await) {
            Ok(_) => break (relay, reserved),
            Err(e) => {
                let message = e.to_string();
                let now = Instant::now();
                let mut p = pacer().lock().unwrap_or_else(PoisonError::into_inner);
                p.give_back(&relay, reserved - 1, now);
                p.refused(&relay, classify(&message), now);
                drop(p);
                failed.insert(relay, Some(message));
            }
        }
    };
    let tried_in_order: Vec<String> = order
        .iter()
        .filter(|r| tried.contains(*r))
        .cloned()
        .collect();
    let copies: Vec<String> = order
        .iter()
        .filter(|r| !tried.contains(*r))
        .cloned()
        .collect();
    let success: HashSet<String> = [primary.clone()].into();
    let relay_report = relay_results(&tried_in_order, &success, &failed);

    // NIP-58 dual-publish, additive to the kind-30777 event above — see the module doc. Failures
    // here are logged but don't fail the overall publish: kind 30777 is what gates everything.
    let mut nip58_award_event_id: Option<String> = None;
    let mut nip58_badge_coordinate: Option<String> = None;
    if let Some(definition) = definition {
        let mut room = reserved.saturating_sub(1);
        let definition_ok = if !definition_due.contains(&primary) {
            true
        } else if room == 0 {
            false
        } else {
            room -= 1;
            let ok = sent(client.send_event_to([primary.as_str()], &definition).await).is_ok();
            if ok {
                pacer()
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .definition_sent(&primary);
            }
            ok
        };
        if definition_ok {
            nip58_badge_coordinate = Some(
                Coordinate::new(Kind::BadgeDefinition, keys.public_key())
                    .identifier(NIP58_DEFINITION_SLUG)
                    .to_string(),
            );
            // A relay whose burst cannot hold all three sends the award at the next renewal.
            if award_needed && room > 0 {
                if let Some(award) = build_badge_award(&keys, &definition, lawyer_pubkey) {
                    let award_id_hex = award.id.to_hex();
                    match sent(client.send_event_to([primary.as_str()], &award).await) {
                        Ok(_) => nip58_award_event_id = Some(award_id_hex),
                        Err(e) => {
                            error!(error = %e, npub = lawyer_npub, "failed to publish NIP-58 badge award")
                        }
                    }
                }
            }
        } else {
            warn!(
                npub = lawyer_npub,
                "failed to publish NIP-58 badge definition — skipping award"
            );
        }
    }

    info!(npub = lawyer_npub, event_id = %event_id_hex, status, "published lawyer badge to Nostr");
    Ok(PublishedBadge {
        event_id: event_id_hex,
        nip58_award_event_id,
        nip58_badge_coordinate,
        relays: relay_report,
        copies,
    })
}

/// Re-sends only the kind-30777 event to one relay that missed it. The NIP-58 events are not
/// retried per relay: they are extras, and the kind-8 award must never be sent twice.
pub async fn try_publish_badge_to_relay(
    pool: &PgPool,
    client: &Client,
    lawyer_npub: &str,
    status: &str,
    reviewed_override: Option<Option<String>>,
    relay_url: &str,
) -> Result<(), BadgeError> {
    let keys = host_operator_keys().ok_or(BadgeError::Unconfigured)?;
    let event = build_lawyer_badge(pool, &keys, lawyer_npub, status, reviewed_override).await?;
    sent(client.send_event_to([relay_url], &event).await)
        .map(|_| ())
        .map_err(BadgeError::Retryable)
}

/// The signed kind-30777 event for the lawyer's current state.
async fn build_lawyer_badge(
    pool: &PgPool,
    keys: &Keys,
    lawyer_npub: &str,
    status: &str,
    reviewed_override: Option<Option<String>>,
) -> Result<Event, BadgeError> {
    let lawyer_pubkey = PublicKey::from_bech32(lawyer_npub)
        .map_err(|e| BadgeError::Permanent(format!("invalid lawyer npub: {e}")))?;

    // The badge's wire format (tags, `d` = the lawyer's hex key, status values) is the kernel's.
    // ["x", <watermark hash, else reviewed hash>] of the latest approved submission, on `revoked`
    // too: lets anyone holding the stamped copy (or the original files) confirm they are what was
    // approved. Absent for lawyers approved before encrypted submissions. A read error retries: publishing without the tag
    // would replace an event that has it.
    // A retired row (the key was re-linked) carries its own hash: the old key no longer maps to a
    // user to look it up from.
    let reviewed = match reviewed_override {
        Some(hash) => hash,
        None => latest_reviewed_hash(pool, lawyer_npub)
            .await
            .map_err(|e| BadgeError::Retryable(format!("failed to read reviewed hash: {e}")))?,
    };

    // NIP-40 expiration on active badges: renewal window from the last signed-challenge login,
    // so a lawyer who stops logging in drops off relays' view of the badge on their own.
    let mut expires_at = None;
    if status == "active" {
        let renewed: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
            "SELECT lar.last_renewed_at FROM lawyer_approval_requests lar
             JOIN users u ON u.id = lar.user_id WHERE u.npub = $1",
        )
        .bind(lawyer_npub)
        .fetch_optional(pool)
        .await
        .map_err(|e| BadgeError::Retryable(format!("failed to read last_renewed_at: {e}")))?
        .flatten();
        let base = renewed.unwrap_or_else(chrono::Utc::now).timestamp();
        expires_at = Some(badge_expiration_unix(base, renewal_window_secs()).max(0) as u64);
    }

    build_badge(
        keys,
        &lawyer_pubkey,
        status,
        reviewed.as_deref(),
        expires_at,
    )
    .map_err(BadgeError::Permanent)
}

/// The `x` value: `watermark_hash` of the lawyer's most recently approved submission, falling
/// back to its `reviewed_hash` (no stamped copy yet, or approved before there were any).
async fn latest_reviewed_hash(
    pool: &PgPool,
    lawyer_npub: &str,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar::<_, String>(
        "SELECT COALESCE(s.watermark_hash, s.reviewed_hash)
           FROM affidavit_screening_submissions s
           JOIN users u ON u.id = s.lawyer_id
          WHERE u.npub = $1 AND s.status = 'approved'
            AND COALESCE(s.watermark_hash, s.reviewed_hash) IS NOT NULL
          ORDER BY s.updated_at DESC
          LIMIT 1",
    )
    .bind(lawyer_npub)
    .fetch_optional(pool)
    .await
}

/// Persists a successful [`try_publish_badge`] result onto the `account_badges` row `badge_id`
/// and marks it delivered. COALESCE preserves `nip58_award_event_id`/`nip58_badge_coordinate`
/// already set from a prior attempt (e.g. this is a "revoked" republish, or NIP-58 env vars are
/// unset this time but were set previously).
pub async fn record_publish_success(
    pool: &PgPool,
    badge_id: i64,
    published: &PublishedBadge,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE account_badges
         SET nostr_event_id = $1,
             nip58_award_event_id = COALESCE($3, nip58_award_event_id),
             nip58_badge_coordinate = COALESCE($4, nip58_badge_coordinate),
             nostr_delivery_status = 'delivered',
             nostr_last_error = NULL
         WHERE id = $2",
    )
    .bind(&published.event_id)
    .bind(badge_id)
    .bind(&published.nip58_award_event_id)
    .bind(&published.nip58_badge_coordinate)
    .execute(pool)
    .await?;
    Ok(())
}
