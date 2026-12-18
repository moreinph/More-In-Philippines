use actix::Actor;
use actix_cors::Cors;
use actix_web::middleware::from_fn;
use actix_web::{web, App, HttpServer};
use components::services::rate_limit::IpRateLimiter;
use dotenv::dotenv;
use openssl::ssl::{SslAcceptor, SslFiletype, SslMethod};
use sqlx::postgres::PgPoolOptions;
use std::collections::HashMap;
use std::sync::Mutex;
use std::vec;
use tokio_util::sync::CancellationToken;
use tracing::{error, info};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{fmt, EnvFilter};

mod components;

use crate::components::api::chat::{
    conversation_with, list_conversations, list_messages, mark_read, send_message,
};
use crate::components::api::lawyer_onboarding::{
    approve_badge_request, approve_lawyer, delete_lawyer, get_detail, get_evidence, ibp_check,
    link_lawyer_key, list_pending, reject_badge_request, reject_lawyer, reopen_submission,
    revoke_lawyer_verification,
};
use crate::components::api::lost_key_reports::{
    decline_report, get_report, list_reports, reinstate_report,
};
use crate::components::authentication::chat_auth::require_chat_participant;
use crate::components::authentication::client_auth::verify_login;
use crate::components::authentication::global_auth::{
    bearer_auth_middleware, get_challenge, logout_user, refresh_token, register_user, verify_bearer,
};
use crate::components::authentication::lawyer_auth::{
    promote_user, require_approved_lawyer_role, require_lawyer_role, verify_id, verify_lawyer_login,
};
use crate::components::authentication::paralegal_auth::verify_paralegal_login;
use crate::components::authentication::super_admin_auth::{
    require_super_admin_role, verify_super_admin_login,
};
use crate::components::authentication::tab_guard::{
    require_tab_lawyers, require_tab_schedule, require_tab_updates,
};
use crate::components::authentication::unified_auth::verify_unified_login;
use crate::components::services::message_crypto::{self, ChatKey};
use crate::components::services::probono_code::CodeKey;
use crate::components::structs::auth::ChallengeStore;
use crate::components::websockets::chat::{ws_dm, ChatManager};
use crate::components::websockets::video_conference::{
    get_room_occupancy, reconcile_room_presence_on_startup, ws_index, WebSocketManager,
};

use crate::components::api::account_admin::{
    deactivate_account_admin, delete_account_admin, list_accounts, reactivate_account_admin,
};
use crate::components::api::approval_status::{get_approval_status, get_my_approval_status};
use crate::components::api::audit_logs::list_audit_logs;
use crate::components::api::badge::{
    create_badge_request, get_account_badge, get_account_badge_history, get_badge_request_status,
    get_lawyer_badge,
};
use crate::components::api::guest_links::{
    create_guest_link, leave_guest_session, list_guest_links, redeem_guest_link,
    renew_guest_session, revoke_guest_link,
};
use crate::components::api::lawyer_cleanup_settings::{
    get_lawyer_cleanup_status, toggle_lawyer_cleanup,
};
use crate::components::api::notifications::{
    get_unread_count, list_notifications, mark_all_notifications_read, mark_notification_read,
};
use crate::components::api::presence::lawyer_heartbeat;
use crate::components::api::probono_codes::{list_probono_codes, ProbonoCodeKey};
use crate::components::api::rooms::get_room_access;
use crate::components::api::session_events::record_session_event;
// `superadmin_screening`'s imports are deliberately absent: `dedf7e6` removed the firm-wide
// Certificate of Indigency queue as redundant once screening became lawyer-owned, and this
// merge keeps that removal — the tab is gone from both TAB_ELIGIBILITY mirrors, so its routes
// would sit behind a guard that fails closed.
use crate::components::api::admin_claim::{
    admin_claim_status, redeem_admin_claim, AdminClaimConfig,
};
use crate::components::api::bug_testing::simulate_server_error;
use crate::components::api::lawyer_batches::{
    add_accounts, create_batch, export_accounts, list_accounts as list_lawyer_batch_accounts,
    list_batches, outbox_counts, reissue_accounts, revoke_account,
};
use crate::components::api::lawyer_claim::claim_lawyer_account;
use crate::components::api::tab_permissions::{
    get_my_tab_permissions, get_tab_permissions, update_tab_permissions,
};
use crate::components::api::user_invites::{
    create_invite, get_invite, list_invites, redeem_invite, revoke_invite,
};
use crate::components::api::vd_bugs::get_bugs;
use crate::components::api::vd_chunk::get_chunk;

use crate::components::api::affidavit_screening::{
    create_affidavit_submission, get_affidavit_submission, list_affidavit_submissions,
    update_selfie_key,
};
use crate::components::api::matters::list_matters;
use crate::components::api::referrals::{create_referral, list_referrals, respond_to_referral};
use crate::components::api::screening::{
    check_pro_bono_availability, create_screening_submission, get_retention_policy,
    list_screening_submissions, mark_form_downloaded, update_screening_decision,
};
use crate::components::api::session_documents::{
    delete_session_document, download_session_document, list_session_documents,
    upload_session_document,
};
use crate::components::database::booking_reschedule::{
    accept_reschedule, cancel_booking_as_client, decline_reschedule, lawyer_reschedule,
    list_owed_refunds, list_reschedule_requests, request_reschedule, withdraw_reschedule,
};
use crate::components::database::database_admin::{
    approve_request, fetch_approvals, get_data, get_practice_areas, get_user_info, get_user_room,
    reject_request, update_lightning_contact, update_payment_settings, update_practice_areas,
};
use crate::components::database::database_query::{
    add_booked_slot, add_unavailable_slot, assign_task, cancel_unavailable_slot,
    create_admin_calendar_event, delete_admin_calendar_event, get_admin_calendar_events,
    get_all_unavailable_slots, get_approved_lawyers_resources, get_booking_by_id,
    get_lawyer_unavailable_slots, get_lawyers, get_my_bookings, get_my_client_bookings,
    get_my_client_bookings_summary, get_my_external_blocks, get_my_unavailable_slots,
    get_paralegal_resources, get_rooms, get_user_bookings_from_a_lawyer, join_room, leave_room,
    release_slot, reserve_slot, store_probono_docs, update_admin_calendar_event,
    update_task_status, update_unavailable_slot,
};
use crate::components::database::refund_actions::{
    give_destination, mark_paid, refund_for_booking,
};

use crate::components::api::account_country::{get_account_country, set_account_country};
use crate::components::api::account_tour::{complete_account_tour, get_account_tour};
use crate::components::api::aws::{
    get_geocode_address, get_identity_upload_url, get_pro_bono_upload_url, get_upload_url, sign_url,
};
use crate::components::api::blossom::{
    get_blob, list_conversation_attachments, mirror_blob, preflight_upload, restore_blob,
    upload_blob, verify_nominated_server,
};
use crate::components::api::host_branding::{
    get_host_branding, get_host_branding_logo, get_host_branding_org_icon, update_host_branding,
};
use crate::components::api::host_group_roster::{
    get_host_group_roster, republish_host_group_roster,
};
use crate::components::api::host_identity::get_host_identity;
use crate::components::api::host_org_directory::{get_org_directory, republish_host_org_directory};
use crate::components::api::host_registry::{
    approve_host_organization, list_host_organizations, list_public_host_organizations,
    remove_host_organization, republish_all_host_entries, require_maintainer_instance,
    reverify_host_organization, suspend_host_organization, sync_host_registry,
};
use crate::components::api::org_federation as org_federation_api;
use crate::components::api::release_updates::get_updates;
use crate::components::services::affidavit_evidence_retention::start_affidavit_evidence_retention_worker;
use crate::components::services::approval_cache::ApprovalCache;
use crate::components::services::attachment_lifecycle::start_attachment_lifecycle_worker;
use crate::components::services::booking_reminder::start_booking_reminder_worker;
use crate::components::services::bug_log;
use crate::components::services::challenge_sweeper::start_challenge_sweeper;
use crate::components::services::external_calendar::start_external_calendar_worker;
use crate::components::services::host_registration::{
    publish_on_start, publish_registration_at_start,
};
use crate::components::services::host_registry::{start_host_registry_worker, MaintainerInstance};
use crate::components::services::lawyer_cleanup_worker::start_lawyer_cleanup_worker;
use crate::components::services::lawyer_renewal::start_lawyer_renewal_worker;
use crate::components::services::lawyer_verification_worker::start_lawyer_verification_worker;
use crate::components::services::nostr_badge_outbox::start_nostr_badge_outbox_worker;
use crate::components::services::nostr_keys::maintainer_secret_state;
use crate::components::services::nostr_roster::start_roster_debounce_worker;
use crate::components::services::org_federation::start_federation_worker;
use crate::components::services::release_check::start_release_check_worker;
use crate::components::services::screening_retention::start_screening_retention_worker;
use crate::components::services::session_document_lifecycle::start_session_document_lifecycle_worker;
use crate::components::services::status_monitor::start_status_monitor;
use crate::components::services::super_admin_bootstrap::bootstrap_super_admin;
use crate::components::services::tab_access_cache::{start_tab_access_refresher, TabAccessCache};

/// Health check endpoint. Probes the database with a cheap `SELECT 1` and returns 200
/// with body "ok" only if it succeeds; returns 503 (via `ApiError::ServiceUnavailable`)
/// otherwise. Used by the docker-compose backend healthcheck (`curl -f /health`), which
/// treats any non-2xx as unhealthy — so an unreachable database now actually surfaces as
/// a failing container instead of a silently-passing check.
async fn health(
    pool: web::Data<sqlx::PgPool>,
) -> Result<actix_web::HttpResponse, crate::components::errors::ApiError> {
    sqlx::query("SELECT 1")
        .execute(pool.get_ref())
        .await
        .map_err(|e| {
            error!(err = ?e, "[health] database check failed");
            crate::components::errors::ApiError::ServiceUnavailable(
                "Database unavailable".to_string(),
            )
        })?;
    Ok(actix_web::HttpResponse::Ok().body("ok"))
}

/// The server's clock in Unix milliseconds. Chat measures a device's clock against it and runs
/// on the corrected time, because a device clock minutes off made every chat invite look stale to
/// the other side. `no-store`: a cached answer carries an old time and gives a wrong offset.
async fn server_time() -> actix_web::HttpResponse {
    actix_web::HttpResponse::Ok()
        .insert_header((actix_web::http::header::CACHE_CONTROL, "no-store"))
        .json(serde_json::json!({ "now_ms": chrono::Utc::now().timestamp_millis() }))
}

/// The release label this server was deployed as (`git describe`, e.g. `v0.9.0`, or
/// `v0.9.0-3-gabc1234` three commits after it), set per deploy by `scripts/deploy-roll.sh`.
/// "unknown" when unset or empty, which is every non-CD run, local dev included.
fn release_label(raw: Option<String>) -> String {
    raw.filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

/// `GET /api/version` — which release is running. Public on purpose: the MoreInLaw - Offline app
/// checks compatibility before anyone signs in. Reports the label and nothing else.
async fn version() -> actix_web::HttpResponse {
    actix_web::HttpResponse::Ok()
        .json(serde_json::json!({ "version": release_label(std::env::var("APP_VERSION").ok()) }))
}

/// The relays the web app's chat starts from. This instance's own choice: the kernel's
/// `DEFAULT_RELAYS` are for organizations reaching each other, never chat.
pub const CHAT_RELAYS: &[&str] = &[
    "wss://relay.damus.io",
    "wss://relay.snort.social",
    "wss://relay.primal.net",
    "wss://nos.lol",
    "wss://relay.nostr.band",
];

/// `GET /api/relays` — the chat relays (`CHAT_RELAYS`), so the web app follows this server.
async fn relays() -> actix_web::HttpResponse {
    actix_web::HttpResponse::Ok().json(CHAT_RELAYS)
}

/// Global `JsonConfig` error handler: without this, a malformed/missing JSON body returns
/// actix's plain-text default response instead of the `{ "error", "code" }` shape every other
/// error path in this codebase uses (see `.ngit/instructions/error-handling.md`).
/// The parse error text itself is safe to surface — it describes the caller's own malformed
/// input, not internal state.
fn json_error_handler(
    err: actix_web::error::JsonPayloadError,
    _req: &actix_web::HttpRequest,
) -> actix_web::Error {
    let message = err.to_string();
    let resp = actix_web::HttpResponse::BadRequest().json(serde_json::json!({
        "error": message,
        "code": "INVALID_JSON",
    }));
    actix_web::error::InternalError::from_response(err, resp).into()
}

/// Installs the stdout formatter: `LOG_FORMAT=json` for JSON lines, anything else for the
/// compact human format.
fn init_logging() {
    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));

    let use_json = std::env::var("LOG_FORMAT")
        .unwrap_or_else(|_| "pretty".to_string())
        .to_lowercase()
        == "json";

    // Exactly one of these is `Some`. `Option<L>` implements `Layer` as a no-op when `None`,
    // which keeps both stdout formats on one subscriber without boxing trait objects.
    let json_layer = use_json.then(|| fmt::layer().with_target(false).json());
    let compact_layer = (!use_json).then(|| fmt::layer().with_target(false).compact());

    tracing_subscriber::registry()
        .with(json_layer)
        .with(compact_layer)
        // Applied as a global (non-per-layer) filter, so `RUST_LOG` gates every layer above it
        // exactly as it did with the builder's `.with_env_filter(...)`.
        .with(env_filter)
        .init();
}

/// Periodically cancels expired slot holds so abandoned checkouts free the slot.
fn start_slot_hold_sweeper(pool: sqlx::PgPool) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            interval.tick().await;
            match sqlx::query!(
                "UPDATE public.lawyer_time_slots
                    SET status = 'cancelled', updated_at = now(), lapsed_at = now()
                  WHERE status = 'pending' AND reserved_until < now()"
            )
            .execute(&pool)
            .await
            {
                Ok(r) if r.rows_affected() > 0 => {
                    tracing::info!(count = r.rows_affected(), "swept expired slot holds");
                }
                Ok(_) => {}
                Err(e) => tracing::error!(err = ?e, "slot hold sweeper failed"),
            }
        }
    });
}

/// Entry point: loads env, initializes WebSocket manager, DB pool, challenge store; mounts routes; starts HTTP or HTTPS server on 6969.
#[actix_web::main]
async fn main() -> std::io::Result<()> {
    // Load .env files
    dotenv().ok();
    init_logging();

    // Both `ring` and `aws-lc-rs` are in the dependency graph, so rustls can't pick a
    // CryptoProvider itself and panics at the first TLS handshake (relay connections).
    let _ = rustls::crypto::ring::default_provider().install_default();

    // Determine if HTTPS should be used
    let use_https = std::env::var("USE_HTTPS").unwrap_or_else(|_| "true".to_string()) == "true";

    // AUTODRAFTER_SECRET is the maintainer key: it signs the directory entry of every approved
    // organization, so only the maintainer instance holds it. An ordinary Host leaves it unset.
    // A value that is set but not a key still fails the boot, rather than the first publish.
    let is_maintainer =
        maintainer_secret_state(std::env::var("AUTODRAFTER_SECRET").ok().as_deref())
            .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidData, msg))?;
    if !is_maintainer {
        tracing::info!("AUTODRAFTER_SECRET not set: this is not the maintainer instance, so the organization registry is off");
    }

    crate::components::authentication::global_auth::validate_login_server_policy()
        .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidData, msg))?;

    // Chat message encryption-at-rest key. Validate at startup so a missing/malformed
    // key fails the boot loud and fast rather than on the first message sent.
    let chat_key = ChatKey(message_crypto::load_key().map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "CHAT_ENCRYPTION_KEY not set or invalid. Expected a 32-byte key as 64-char hex.",
        )
    })?);

    components::services::evidence_keys::init()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    components::services::roll_number::init()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    components::services::claim_code::init()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    // Pro bono code HMAC key. Unset only disables issuing new codes; a set-but-malformed
    // value fails the boot.
    let probono_key = ProbonoCodeKey(
        CodeKey::from_env().map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?,
    );
    if probono_key.0.is_none() {
        tracing::warn!("PROBONO_CODE_HMAC_KEY not set: approving pro bono requests is disabled");
    }

    crate::components::services::storage::check_messaging_bucket()
        .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))?;

    // Initialize database pool
    let db_url = std::env::var("DATABASE_URL").map_err(|e| {
        std::io::Error::new(
            std::io::ErrorKind::NotConnected,
            format!("DATABASE_URL not set: {}", e),
        )
    })?;

    let pool = PgPoolOptions::new()
        // 15 connections: two inference workers each hold a connection briefly during
        // mark_running/write_success, plus the HTTP layer and frontend polling.
        .max_connections(15)
        .connect(&db_url)
        .await
        .map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                format!("DB connection failed: {e}"),
            )
        })?;

    // Before anything else touches the pool: a database created from db/schema.sql has no
    // accounts, and no other path can make the first super admin.
    bootstrap_super_admin(&pool).await;
    let admin_claim = AdminClaimConfig::from_env();
    if publish_on_start(|k| std::env::var(k).ok()) {
        tokio::spawn(publish_registration_at_start());
    }

    // One hub for every worker: built outside `app_factory`, which runs once per worker thread,
    // or each worker would hold its own hub and miss the listener's events.
    let event_hub = crate::components::realtime::EventHub::new(256);
    crate::components::realtime::listener::start_listener(&pool, event_hub.clone())
        .await
        .map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                format!("app_events LISTEN failed: {e}"),
            )
        })?;

    // Loud because the failure mode is silent and destructive. With no S3-shaped credentials,
    // chat attachments and session documents fall back to a directory inside the container
    // (`storage::use_local_fs_store`). Uploads succeed, files read back fine, and nothing
    // errors -- until the next deploy replaces the container, which has no volume mounted, and
    // takes every one of them with it. CI depends on this fallback, so it cannot be fatal; it
    // can at least refuse to be quiet.
    if crate::components::services::storage::use_local_fs_store() {
        tracing::warn!(
            dir = %crate::components::services::storage::local_fs_store_root().display(),
            "[storage] no STORAGE_*/AWS_* credentials configured -- chat attachments and session \
             documents are being written inside the container and WILL BE LOST on the next \
             deploy. Expected in CI and local dev; a deployment must set them."
        );
    }

    if let Err(err) = reconcile_room_presence_on_startup(&pool).await {
        tracing::error!(error = %err, "[presence] startup reconciliation failed");
    }

    // Cancelled on SIGTERM/SIGINT by the signal listener below, so background work stops
    // taking on new jobs while finishing what it holds.
    let shutdown_token = CancellationToken::new();

    // The single shutdown-signal listener is wired up below, once the HTTP server's
    // `ServerHandle` exists — it drives both this token and actix's own graceful stop.

    start_slot_hold_sweeper(pool.clone());
    // Nostr badge outbox worker: publishes the kind-30777 lawyer badge to Nostr relays in the
    // background with retry/backoff. Runs
    // unconditionally -- resolves whether HOST_OPERATOR_NSEC is configured
    // per attempt and reverts to `pending` (no wasted attempts) when they aren't.
    start_nostr_badge_outbox_worker(pool.clone());
    start_roster_debounce_worker(pool.clone());

    // Keeps the organization registry current: reads Host applications from the relays and
    // proves their addresses. Maintainer instance only.
    if is_maintainer {
        start_host_registry_worker(pool.clone());
    }

    // Org federation: every instance reads the other organizations' registrations from relays
    // and publishes its own set. Idles until the operator key and relays are configured.
    start_federation_worker(pool.clone());

    // Chat attachment lifecycle sweeper (AD-101 Phase 6): withdraws unaccessed attachments,
    // then permanently erases long-withdrawn ones. Always runs -- unlike the screening workers,
    // nothing here depends on an external credential being configured.
    start_attachment_lifecycle_worker(pool.clone());

    // Consultation documents: erases soft-deleted files once their grace window is up, and
    // anything past the retention horizon. Same reason it always runs.
    start_session_document_lifecycle_worker(pool.clone());
    // Hour-before reminders for both parties to a booking.
    start_booking_reminder_worker(pool.clone());
    // Reads each lawyer's connected calendar links into busy blocks (external_blocks). Always on:
    // with no sources it is one cheap query a minute.
    start_external_calendar_worker(pool.clone());
    // Two-way sync: writes each opted-in lawyer's bookings into the calendar they connected.
    // Compiled in only with `--features sync`, and still does nothing until a lawyer connects one.
    #[cfg(feature = "sync")]
    crate::components::services::calendar_writeback::start_calendar_writeback_worker(
        pool.clone(),
        event_hub.clone(),
    );
    // Tells the Host a newer release exists; only a firm's own server on a release build runs it.
    start_release_check_worker(pool.clone());
    // These two destroy data irreversibly, so each is opt-in (`*_ENABLED=true`) and logs
    // that it is off otherwise.
    start_screening_retention_worker(pool.clone());
    start_affidavit_evidence_retention_worker(pool.clone());

    // Public status page samples. Always runs: every probe has a default target.
    start_status_monitor(pool.clone());

    // In-memory snapshot of `persona_tab_permissions`, backing the `tab_decision` authorization
    // check. Built ONCE here (not inside the app factory) and cloned as an `Arc` into every
    // worker's `app_data` below — building it inside the factory would give each worker its
    // own empty, never-reloaded cache, producing intermittent 403s that only reproduce on some
    // requests. Fails fast like the DB pool above: a matrix that never loads must not silently
    // serve a wide-open (or fully-closed) permission set.
    let tab_access_cache = web::Data::new(TabAccessCache::new());
    let tab_access_rows = tab_access_cache
        .reload(&pool)
        .await
        .expect("failed to load persona_tab_permissions into the tab-access cache");
    info!(
        enabled_rows = tab_access_rows,
        "[tab_access] matrix cache primed"
    );
    start_tab_access_refresher(tab_access_cache.clone(), pool.clone());

    // Automated inactive-lawyer cleanup — destructive and unattended, so unlike the SLA
    // worker its loop stays inert until Super Admin flips the runtime toggle on in the UI
    // (lawyer_cleanup_worker_config, defaults disabled -- see lawyer_cleanup_worker.rs).
    start_lawyer_cleanup_worker(pool.clone());

    // Generic web-search identity verification for non-Philippine lawyers (fallback to the
    // hardcoded IBP flow above, which only covers PH) — polls affidavit_screening_submissions
    // for rows queued by the dispatcher in lawyer_scraper::is_covered_by_dedicated_integration.
    start_lawyer_verification_worker(pool.clone());

    // Initialize WebSocket server
    let server = WebSocketManager::new(pool.clone()).start();

    // Initialize chat WebSocket manager (encrypted, Postgres-backed DMs).
    let chat_server = ChatManager::new(pool.clone()).start();

    // Initialize challenge store
    let store = web::Data::new(ChallengeStore {
        challenges: Mutex::new(HashMap::new()),
        created_at: Mutex::new(HashMap::new()),
    });

    // Purges challenges nobody ever came back to verify — see login-challenge DoS write-up.
    // Unconditional, no external client to load, same category as the SLA worker above.
    start_challenge_sweeper(store.clone());

    // Per-process cache of approved-lawyer user ids; the renewal worker evicts expired entries
    // (see `services::approval_cache`).
    let approval_cache = web::Data::new(ApprovalCache::new());
    start_lawyer_renewal_worker(pool.clone(), approval_cache.clone().into_inner());

    // Frontend origins allowed to call this API. Overridable via CORS_ALLOWED_ORIGINS (comma-separated)
    // so a new dev's LAN IP doesn't require editing source — just set it in .env. Falls back to the
    // historical hardcoded list (localhost + past developers' LAN IPs) when unset, so behavior is
    // unchanged for anyone who hasn't set the var.
    const DEFAULT_CORS_ORIGINS: &str = "http://localhost:5173,https://localhost:5173,\
        http://localhost:4173,https://localhost:4173,\
        http://192.168.1.160:5173,https://192.168.1.160:5173,\
        http://192.168.1.160:4173,https://192.168.1.160:4173,\
        http://192.168.1.144:5173,https://192.168.1.144:5173,\
        http://192.168.1.144:4173,https://192.168.1.144:4173,\
        https://192.168.1.80:5173,http://192.168.1.80:5173,\
        https://192.168.1.70:5173,http://192.168.1.70:5173";

    // trim_end_matches('/') also normalizes operator-supplied .env values: an Origin header
    // never carries a trailing slash, so an allow-listed entry that has one (a bug the old
    // hardcoded list actually had for two of its IPs) could never match anything.
    let cors_origins: Vec<String> = std::env::var("CORS_ALLOWED_ORIGINS")
        .unwrap_or_else(|_| DEFAULT_CORS_ORIGINS.to_string())
        .split(',')
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // Per-IP rate limiting (defense-in-depth beneath the operator's Caddy-layer limits, per
    // the security doc §2.1) scoped only to the new abuse-prone endpoints: invite
    // lookup/redemption (token-guessing/replay) and ticket filing (now open to every
    // authenticated role, so it needs a flood guard it didn't need while lawyer/super_admin
    // only). Not a global limiter.
    let invite_limiter = IpRateLimiter::new(std::time::Duration::from_secs(2), 10);
    // Guessing a 32-byte token is infeasible; this caps signature-checking work per address.
    let guest_limiter = IpRateLimiter::new(std::time::Duration::from_secs(2), 10);
    let hello_limiter = IpRateLimiter::new(std::time::Duration::from_secs(30), 5);
    // /idp_verify is public (called pre-account from the lawyer signup wizard) and decodes
    // an attacker-supplied image — rate-limited defense-in-depth alongside the dimension
    // check in decode_qr, so a flood of otherwise-valid-sized requests can't still add up.
    let idp_verify_limiter = IpRateLimiter::new(std::time::Duration::from_secs(2), 10);
    // /login/challenge is public, unauthenticated, and requires no proof of identity — anyone
    // can request one for any npub, real or made up. Rate-limited defense-in-depth alongside
    // the created_at TTL sweep, so a flood of requests can't grow the store faster than the
    // sweeper clears it (see login-challenge DoS write-up).
    //
    // Env-overridable (unlike the other governors here) because the Postman auth suite calls
    // this endpoint ~11 times back-to-back from a single Newman-container IP, which the
    // production-tuned 2/sec-burst-10 default can't absorb — .env.test loosens it instead of
    // weakening the real limit.
    let challenge_rate_per_second = std::env::var("CHALLENGE_RATE_PER_SECOND")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(2);
    let challenge_rate_burst = std::env::var("CHALLENGE_RATE_BURST")
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(10);
    let challenge_limiter = IpRateLimiter::new(
        std::time::Duration::from_secs(challenge_rate_per_second),
        challenge_rate_burst,
    );
    // /signup is public and creates an account (and a room for a lawyer) per request, so without a
    // cap one address can fill the database. Overridable for the same reason as the challenge
    // limiter: the Newman suites sign up in bursts from one container IP.
    let signup_rate_per_second = std::env::var("SIGNUP_RATE_PER_SECOND")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(2);
    let signup_rate_burst = std::env::var("SIGNUP_RATE_BURST")
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(10);
    let signup_limiter = IpRateLimiter::new(
        std::time::Duration::from_secs(signup_rate_per_second),
        signup_rate_burst,
    );

    // App factory closure
    let app_factory = move || {
        let cors_origins = cors_origins.clone();
        let cors = Cors::default()
            // Allow the frontend origin(s) — see CORS_ALLOWED_ORIGINS above.
            .allowed_origin_fn(move |origin, _req_head| {
                cors_origins
                    .iter()
                    .any(|allowed| allowed.as_bytes() == origin.as_bytes())
            })
            // Allow common methods including OPTIONS for preflight
            .allowed_methods(vec!["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
            // Allow auth headers used by bearer verification and context-scoped refresh
            // `X-Filename` carries a session document's name past the raw-bytes upload body;
            // omitting it here fails the preflight, so the upload never leaves the browser.
            .allowed_headers(vec![
                "Content-Type",
                "Authorization",
                "X-Auth-Context",
                "X-Filename",
            ])
            // Allow credentials if you still use cookie-based flows for refresh
            .supports_credentials()
            .max_age(3600);

        App::new()
            .wrap(from_fn(bug_log::record_bugs))
            .wrap(cors)
            .app_data(store.clone())
            .app_data(web::Data::new(server.clone()))
            .app_data(web::Data::new(chat_server.clone()))
            .app_data(web::Data::new(chat_key.clone()))
            .app_data(web::Data::new(probono_key.clone()))
            .app_data(web::Data::new(pool.clone()))
            .app_data(web::Data::new(event_hub.clone()))
            .app_data(web::Data::new(MaintainerInstance(is_maintainer)))
            .app_data(web::Data::new(admin_claim.clone()))
            .app_data(tab_access_cache.clone())
            .app_data(approval_cache.clone())
            // 10 MB, not the 2 MB default. Its original reason, inline ticket screenshots, is gone;
            // lower it only after checking no JSON route (branding logo, profile picture) sends
            // more than 2 MB, or those requests start failing with 413.
            .app_data(
                web::JsonConfig::default()
                    .limit(10 * 1024 * 1024)
                    .error_handler(json_error_handler),
            )
            // Health Check
            .route("/health", web::get().to(health))
            .route("/time", web::get().to(server_time))
            // WebSockets
            .route("/ws/dm/{peer_npub}", web::get().to(ws_dm)) // Encrypted 1:1 chat
            .route("/ws/{room_id}", web::get().to(ws_index)) // VideoConference
            // Signed-in only: it says how many people are in a room right now.
            .service(
                web::resource("/ws/rooms/{room_id}/occupancy")
                    .wrap(from_fn(bearer_auth_middleware))
                    .route(web::get().to(get_room_occupancy)),
            )
            // Blossom endpoints for encrypted chat attachments (AD-101 M5). Root-level, not
            // under /api -- Blossom clients (including our own frontend's `CHAT_BLOSSOM_URL`)
            // build URLs by appending the path directly to the server's base URL. Auth is a
            // signed kind-24242 event per request (see `authentication::blossom_auth`), not a
            // JWT, so this scope is deliberately NOT wrapped with `bearer_auth_middleware`.
            .service(
                web::scope("/media")
                    .app_data(web::PayloadConfig::new(50 * 1024 * 1024 + 4096))
                    .route("/upload", web::put().to(upload_blob))
                    .route("/upload", web::head().to(preflight_upload))
                    .route("/mirror", web::put().to(mirror_blob))
                    .route("/{sha256_ext}", web::get().to(get_blob))
                    .route("/{sha256_ext}", web::head().to(get_blob))
                    .route("/{sha256_ext}/restore", web::post().to(restore_blob)),
            )
            // API routes
            .service(
                web::scope("/api")
                    // Open: which release is running, and nothing else.
                    .route("/version", web::get().to(version))
                    // Open: the web app reads its default Nostr relays before sign-in.
                    .route("/relays", web::get().to(relays))
                    // Open: the status page must load when sign-in is what is down.
                    .configure(crate::components::api::status::configure)
                    // Open: visitors download the app before they have an account. The
                    // handler caps links per visitor and per day; see app_download.rs.
                    .route(
                        "/app/android",
                        web::get().to(crate::components::api::app_download::android_download),
                    )
                    // Open by necessity: both are reached during signup, before a token
                    // exists. Handler docs state what that leaves exposed.
                    .route("/upload", web::post().to(get_upload_url))
                    .route(
                        "/identity_upload_url",
                        web::post().to(get_identity_upload_url),
                    )
                    // Logged-in callers only. Each previously gave any anonymous caller a
                    // write capability into the documents bucket.
                    .service(
                        web::resource("/pro_bono_upload")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::post().to(get_pro_bono_upload_url)),
                    )
                    // Presigns a GET for a caller-supplied key, but only one a table tracks and
                    // the caller may read: `resolve_document_access` in `api/aws.rs` denies an
                    // untracked key, so a new document column needs a lookup there too.
                    .service(
                        web::resource("/get_document")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::post().to(sign_url)),
                    )
                    // Room access policy, for out-of-process consumers — `yjs-server.cjs`
                    // terminates the document socket but has no DB, so it asks here. Bearer
                    // only: no role guard belongs on it, because clients are first-class
                    // callers and `room_access` itself decides host/participant/denied. The
                    // matching check lives inline in `ws_index`, which upgrades at the App
                    // root and can't be covered by this scope's middleware.
                    .service(
                        web::resource("/rooms/{room_id}/access")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_room_access)),
                    )
                    // Short-lived TURN relay credentials. Registered via `.configure()` rather
                    // than another `.service()` link: this chain is long enough that one more
                    // level of generic nesting crashes rustc's macro expander outright. See
                    // api/turn.rs::configure for the full explanation.
                    .configure(crate::components::api::turn::configure)
                    .configure(crate::components::api::lawyer_verification::configure)
                    .configure(crate::components::api::profile_display_name::configure)
                    .configure(crate::components::api::calendar_sources::configure)
                    .configure(crate::components::api::configure_calendar_write_target)
                    .configure(crate::components::api::profile_practice_details::configure)
                    .configure(crate::components::api::account_sessions::configure)
                    // Client-reported room activity (recording + document actions). Bearer
                    // only: every role that can be in a room is a legitimate caller, and the
                    // handler authorization-checks the room itself.
                    .service(
                        web::resource("/session_events")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::post().to(record_session_event)),
                    )
                    // Chat (WebSocket-backed DMs) — REST read paths, auth enforced by middleware.
                    // `require_chat_participant` restricts this to clients and *approved*
                    // lawyers: pending/rejected lawyers hold a full lawyer-role token by
                    // design (so they can reach /profile), so bearer auth alone would let a
                    // rejected lawyer message clients. The matching check lives inline in
                    // `ws_dm` — the /ws/dm upgrade is registered at the App root and can't be
                    // covered by this scope's middleware.
                    .service(
                        // Protected routes (require a valid Bearer token, enforced by middleware)
                        web::scope("/chat")
                            .wrap(from_fn(require_chat_participant))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/conversations", web::get().to(list_conversations))
                            .route("/send", web::post().to(send_message))
                            .route(
                                "/gate/{peer_npub}",
                                web::get().to(components::api::chat_gate::get_chat_gate),
                            )
                            .route(
                                "/conversations/with/{peer_npub}",
                                web::get().to(conversation_with),
                            )
                            .route("/conversations/{id}/messages", web::get().to(list_messages))
                            .route(
                                // Chat-attachment lifecycle index (AD-101 Phase 6 recovery
                                // panel). Deliberately in the /chat scope, not /api/blossom: this
                                // is our own metadata about our own `blobs` rows, and
                                // `require_chat_participant` is exactly the gate it needs (a
                                // rejected lawyer holds a full lawyer-role JWT, so plain bearer
                                // auth would let them enumerate a conversation's attachment
                                // index). Blob *bytes* still require a per-blob signed kind-24242
                                // grant -- this route returns none, and no filename/MIME (the
                                // server never learns either).
                                "/conversations/{id}/attachments",
                                web::get().to(list_conversation_attachments),
                            )
                            .route("/conversations/{id}/read", web::post().to(mark_read)),
                    )
                    // Add-time verification for a user-nominated Blossom server (AD-101 M8).
                    // Deliberately NOT under `require_chat_participant` above -- nominating a
                    // server is available to any authenticated role (Servers.tsx is a shared
                    // settings screen, not chat-specific), so this only needs plain bearer auth.
                    // Deliberately NOT nested under `/chat` either, even though it's chat-related
                    // in purpose: Actix's scope middleware matches on path *prefix*, so a
                    // `/chat/blossom/...` route here would still run the `/chat` scope's
                    // `require_chat_participant` wrap above before ever reaching this one.
                    .service(
                        web::scope("/blossom")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/verify_server", web::post().to(verify_nominated_server)),
                    )
                    // Host Dashboard API: everything below lives under `/api/host/*`. The
                    // browser-side context key (`X-Auth-Context`, the refresh-cookie name) is
                    // still `super_admin`; only the URL prefix was renamed.
                    //
                    // Lawyer Onboarding ("Investigation of Lawyer", including affidavit review,
                    // which is part of this same detail view). Gated by the `lawyers` tab
                    // authorization matrix (persona_tab_permissions), bounded by the
                    // super_admin/paralegal ceiling -- see
                    // `authentication::tab_guard::tab_decision`. This is a REAL authorization
                    // boundary, not merely sidebar visibility.
                    .service(
                        // Protected routes (require a valid Bearer token, enforced by middleware)
                        web::scope("/host/lawyers")
                            .wrap(from_fn(require_tab_lawyers))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::get().to(list_pending))
                            // Fixed paths before `/{npub}/...` so `lost_key_reports` is never
                            // read as an npub.
                            .route("/lost_key_reports", web::get().to(list_reports))
                            .route("/lost_key_reports/{id}", web::get().to(get_report))
                            .route(
                                "/lost_key_reports/{id}/reinstate",
                                web::post().to(reinstate_report),
                            )
                            .route(
                                "/lost_key_reports/{id}/decline",
                                web::post().to(decline_report),
                            )
                            .route("/{npub}/approve", web::post().to(approve_lawyer))
                            .route("/{npub}/reject", web::post().to(reject_lawyer))
                            .route("/{npub}/revoke", web::post().to(revoke_lawyer_verification))
                            .route(
                                "/{npub}/submissions/{submission_id}/reopen",
                                web::post().to(reopen_submission),
                            )
                            .route(
                                "/{npub}/submissions/{submission_id}/ibp_check",
                                web::post().to(ibp_check),
                            )
                            .route("/{npub}/link", web::post().to(link_lawyer_key))
                            .route("/{npub}/delete", web::delete().to(delete_lawyer))
                            .route(
                                "/{npub}/badge_request/approve",
                                web::post().to(approve_badge_request),
                            )
                            .route(
                                "/{npub}/badge_request/reject",
                                web::post().to(reject_badge_request),
                            )
                            .route(
                                "/{npub}/evidence/{submission_id}/{kind}",
                                web::get().to(get_evidence),
                            )
                            .route("/{npub}", web::get().to(get_detail)),
                    )
                    // Host-only switch for provoking a server fault on purpose; see api/bug_testing.rs.
                    .service(
                        web::scope("/superadmin/bug-testing")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/server-error", web::post().to(simulate_server_error)),
                    )
                    // Super Admin — Account invites (Tech Admin / Paralegal provisioning)
                    .service(
                        web::scope("/host/invites")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::post().to(create_invite))
                            .route("", web::get().to(list_invites))
                            .route("/{id}/revoke", web::post().to(revoke_invite)),
                    )
                    .service(
                        web::scope("/host/lawyer_batches")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::post().to(create_batch))
                            .route("", web::get().to(list_batches))
                            .route("/outbox", web::get().to(outbox_counts))
                            .route("/accounts", web::get().to(list_lawyer_batch_accounts))
                            .route("/accounts/export", web::get().to(export_accounts))
                            .route("/accounts/reissue", web::post().to(reissue_accounts))
                            .route("/accounts/{id}/revoke", web::post().to(revoke_account))
                            .route("/{id}/accounts", web::post().to(add_accounts)),
                    )
                    // Super Admin — Account administration (Tech Admin + Paralegal roster,
                    // deactivate/reactivate/delete). Role-agnostic sibling of the invite
                    // scope above -- same guard, same privilege-delegation rationale.
                    // Deliberately not `/techadmin/*`: it must cover paralegals too, and
                    // `accounts` is Super-Admin-only in the tab eligibility ceiling, unlike
                    // the Head-or-Super-Admin pending-queue tools under `/techadmin`.
                    .service(
                        web::scope("/host/accounts")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::get().to(list_accounts))
                            .route(
                                "/{npub}/deactivate",
                                web::post().to(deactivate_account_admin),
                            )
                            .route(
                                "/{npub}/reactivate",
                                web::post().to(reactivate_account_admin),
                            )
                            .route("/{npub}", web::delete().to(delete_account_admin)),
                    )
                    // Public invite lookup/redemption -- rate-limited (token-guessing/replay
                    // defense-in-depth; 32-byte tokens already make enumeration infeasible).
                    .service(
                        web::scope("/invites")
                            .wrap(from_fn({
                                let l = invite_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route("/redeem", web::post().to(redeem_invite))
                            .route("/{token}", web::get().to(get_invite)),
                    )
                    // The Standard setup's one-time first-admin link (install.sh). Public, and
                    // rate-limited like the invites: the code is the only thing guarding it.
                    .service(
                        web::scope("/admin-claim")
                            .wrap(from_fn({
                                let l = invite_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route("/status", web::get().to(admin_claim_status))
                            .route("/redeem", web::post().to(redeem_admin_claim)),
                    )
                    // Runtime on/off toggle for the automated lawyer-cleanup worker
                    .service(
                        web::scope("/host/lawyer_cleanup")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/status", web::get().to(get_lawyer_cleanup_status))
                            .route("/toggle", web::post().to(toggle_lawyer_cleanup)),
                    )
                    // Host-editable persona -> dashboard tab visibility matrix
                    .service(
                        web::scope("/host/tab_permissions")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::get().to(get_tab_permissions))
                            .route("", web::put().to(update_tab_permissions)),
                    )
                    // NIP-51 kind-30000 host-group roster -- see services::nostr_roster.
                    .service(
                        web::scope("/host/organization")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/roster", web::get().to(get_host_group_roster))
                            .route(
                                "/roster/republish",
                                web::post().to(republish_host_group_roster),
                            )
                            .route(
                                "/directory/republish",
                                web::post().to(republish_host_org_directory),
                            ),
                    )
                    // MoreInLaw organization registry. Only the maintainer instance answers; the
                    // scope 404s elsewhere. Guards run bearer -> Host role -> maintainer check.
                    .service(
                        web::scope("/host/registry")
                            .wrap(from_fn(require_maintainer_instance))
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/organizations", web::get().to(list_host_organizations))
                            .route(
                                "/organizations/{id}/approve",
                                web::post().to(approve_host_organization),
                            )
                            .route(
                                "/organizations/{id}/suspend",
                                web::post().to(suspend_host_organization),
                            )
                            .route(
                                "/organizations/{id}/remove",
                                web::post().to(remove_host_organization),
                            )
                            .route(
                                "/organizations/{id}/reverify",
                                web::post().to(reverify_host_organization),
                            )
                            .route("/sync", web::post().to(sync_host_registry))
                            .route("/republish_all", web::post().to(republish_all_host_entries)),
                    )
                    // Org federation. Host side: the Federation panel's list, verifications and peers.
                    .service(
                        web::scope("/host/federation")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/orgs", web::get().to(org_federation_api::list_orgs))
                            .route("/orgs", web::post().to(org_federation_api::add_org))
                            .route(
                                "/orgs/{id}/verify",
                                web::post().to(org_federation_api::verify_org),
                            )
                            .route(
                                "/orgs/{id}/verify",
                                web::delete().to(org_federation_api::unverify_org),
                            )
                            .route(
                                "/orgs/{id}/peer",
                                web::post().to(org_federation_api::set_peer_status),
                            )
                            .route(
                                "/orgs/{id}/recheck",
                                web::post().to(org_federation_api::recheck_org),
                            )
                            .route("/sync", web::post().to(org_federation_api::sync_now)),
                    )
                    // Org federation, public: the summary, the hello (rate limited) and the
                    // peers-only verified list (NIP-98, checked in the handler).
                    .service(
                        web::resource("/federation/summary")
                            .route(web::get().to(org_federation_api::get_summary)),
                    )
                    .service(
                        web::resource("/federation/hello")
                            .wrap(from_fn({
                                let l = hello_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route(web::post().to(org_federation_api::post_hello)),
                    )
                    .service(
                        web::resource("/federation/verifications")
                            .route(web::get().to(org_federation_api::get_verifications)),
                    )
                    // Public: who this instance says it is (the maintainer's address check), and
                    // the approved organizations (the phone app's list).
                    .service(
                        web::resource("/host_identity").route(web::get().to(get_host_identity)),
                    )
                    .service(
                        web::resource("/host_organizations")
                            .route(web::get().to(list_public_host_organizations)),
                    )
                    // Host branding (white-labelling). The PUT is Super Admin only; the GET is
                    // registered unauthenticated below, since the login page is branded too.
                    .service(
                        web::scope("/host/branding")
                            .wrap(from_fn(require_super_admin_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::put().to(update_host_branding)),
                    )
                    // Release check snapshot for the Host's Updates tab, gated like `/host/lawyers`.
                    .service(
                        web::scope("/host/updates")
                            .wrap(from_fn(require_tab_updates))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::get().to(get_updates)),
                    )
                    .service(
                        web::resource("/host_branding").route(web::get().to(get_host_branding)),
                    )
                    // Public descriptor for /organizations (maintainer pubkey, relays, kind).
                    .service(
                        web::resource("/org_directory").route(web::get().to(get_org_directory)),
                    )
                    .service(
                        web::resource("/host_branding/logo")
                            .route(web::get().to(get_host_branding_logo)),
                    )
                    .service(
                        web::resource("/host_branding/org_icon")
                            .route(web::get().to(get_host_branding_org_icon)),
                    )
                    .service(
                        web::resource("/tab_permissions/me")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_my_tab_permissions)),
                    )
                    // Guided tour — both self-scoped by JWT.
                    .service(
                        web::resource("/account/tour")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_account_tour)),
                    )
                    .service(
                        web::resource("/account/tour/complete")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::post().to(complete_account_tour)),
                    )
                    // The caller's country (Pro Bono needs a certificate only in PH); self-scoped.
                    .service(
                        web::resource("/account/country")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_account_country))
                            .route(web::put().to(set_account_country)),
                    )
                    // Structured audit log (gated paralegal/super_admin inline in the handler)
                    .service(
                        web::resource("/audit_logs")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(list_audit_logs)),
                    )
                    // Account — Badge (any authenticated role, self-scoped)
                    .service(
                        web::resource("/account/badge")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_account_badge)),
                    )
                    .service(
                        web::resource("/account/badge/history")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_account_badge_history)),
                    )
                    // Any signed-in user: a live feed of changes to their own bookings and bell.
                    .service(
                        web::resource("/events")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(crate::components::realtime::stream::app_events)),
                    )
                    // Notifications (any authenticated role, self-scoped)
                    .service(
                        web::scope("/notifications")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::get().to(list_notifications))
                            .route("/unread_count", web::get().to(get_unread_count))
                            .route("/read_all", web::post().to(mark_all_notifications_read))
                            .route("/{id}/read", web::post().to(mark_notification_read)),
                    )
                    // Files handed over in a room's Documents tab. Upload and list are open to
                    // any room participant (a client must be able to hand a document over);
                    // the handlers restrict the bytes and deletion to the room's lawyer.
                    .service(
                        web::scope("/session_documents")
                            .app_data(web::PayloadConfig::new(50 * 1024 * 1024 + 4096))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/{room_id}", web::post().to(upload_session_document))
                            .route("/{room_id}", web::get().to(list_session_documents))
                            .route(
                                "/{room_id}/{id}/content",
                                web::get().to(download_session_document),
                            )
                            .route("/{room_id}/{id}", web::delete().to(delete_session_document)),
                    )
                    // The lawyer's own caseload. Same guard pair as /referrals below: bearer_auth
                    // is the outer wrap (last .wrap wins) so claims exist before the approval
                    // guard reads them.
                    .service(
                        web::scope("/matters")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::get().to(list_matters)),
                    )
                    // A lawyer's shared links into their own room (services::guest_link).
                    .service(
                        web::scope("/guest_links")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::post().to(create_guest_link))
                            .route("", web::get().to(list_guest_links))
                            .route("/{id}", web::delete().to(revoke_guest_link)),
                    )
                    // Opening a guest link needs no account: the signed challenge proves the
                    // throwaway key and the token proves the link. Renew is the guest's
                    // ping, leave their sign-out.
                    .service(
                        web::scope("/guest")
                            .wrap(from_fn({
                                let l = guest_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route("/redeem", web::post().to(redeem_guest_link))
                            .service(
                                web::resource("/renew")
                                    .wrap(from_fn(bearer_auth_middleware))
                                    .route(web::post().to(renew_guest_session)),
                            )
                            .service(
                                web::resource("/leave")
                                    .wrap(from_fn(bearer_auth_middleware))
                                    .route(web::post().to(leave_guest_session)),
                            ),
                    )
                    // The lawyer app's presence ping. Approval guard, not just a lawyer role: a
                    // pending or rejected lawyer must never show as online.
                    .service(
                        web::resource("/presence/heartbeat")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::post().to(lawyer_heartbeat)),
                    )
                    // Lawyer-to-lawyer matter referrals (Counsel tab). Every route is a
                    // privileged lawyer action — referring a client's matter, and answering
                    // one — so the approval guard sits on the whole scope rather than one
                    // route, unlike screening where create is client-only. bearer_auth is the
                    // outer wrap (last .wrap wins) so claims are populated before the
                    // approval guard reads them.
                    .service(
                        web::scope("/referrals")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("", web::post().to(create_referral))
                            .route("", web::get().to(list_referrals))
                            .route("/{id}/respond", web::post().to(respond_to_referral)),
                    )
                    // Lawyer — Badge (alias, kept during transition to account_badges)
                    .service(
                        web::resource("/lawyers/badge")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_lawyer_badge)),
                    )
                    // Lawyer — self-service badge request for accounts approved before
                    // badge issuance existed (see services::badge_request).
                    .service(
                        web::resource("/lawyers/badge_request")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_badge_request_status))
                            .route(web::post().to(create_badge_request)),
                    )
                    // no auth at all — the doc comment explicitly says this is intentional.
                    // Bare approval_status only; rejection_feedback lives behind the
                    // bearer-authed, self-scoped route directly below.
                    .route(
                        "/lawyers/approval-status",
                        web::get().to(get_approval_status),
                    )
                    .service(
                        web::resource("/lawyers/my-approval-status")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(get_my_approval_status)),
                    )
                    // Global Authentication
                    .service(
                        web::scope("/login/challenge")
                            .wrap(from_fn({
                                let l = challenge_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route("", web::get().to(get_challenge)),
                    )
                    .service(
                        web::resource("/signup")
                            .wrap(from_fn({
                                let l = signup_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route(web::post().to(register_user)),
                    )
                    // GET /verify (cookie-based JWT check) was removed: it read a bare
                    // "refresh_token" cookie no login path has ever set (each role sets its
                    // own refresh_token_<role> cookie), so it could only ever 401. Its one
                    // frontend caller (VideoConference2.tsx) is itself unrouted dead code.
                    .route("/login/refresh", web::post().to(refresh_token))
                    // Unified Authentication -- one endpoint for all five personas. Resolves
                    // the role from the `users` row rather than from which URL was called, and
                    // never auto-creates an account. The role-specific verify_* routes below
                    // stay for MIL - Offline (verify_lawyer) and the frontend's silent re-auth.
                    .route(
                        "/login/verify_unified",
                        web::post().to(verify_unified_login),
                    )
                    // Client Authentication
                    .route("/login/verify", web::post().to(verify_login))
                    // Lawyer Authentication
                    .route("/login/verify_lawyer", web::post().to(verify_lawyer_login))
                    // Super Admin Authentication
                    .route(
                        "/login/verify_super_admin",
                        web::post().to(verify_super_admin_login),
                    )
                    // Paralegal Authentication — invite-only via POST /api/invites/redeem.
                    .route(
                        "/login/verify_paralegal",
                        web::post().to(verify_paralegal_login),
                    )
                    // Requires a valid Bearer token; promote_user derives the npub from the token, not the body.
                    .service(
                        web::resource("/user_promote")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::post().to(promote_user)),
                    )
                    .service(
                        web::scope("/idp_verify")
                            .wrap(from_fn({
                                let l = idp_verify_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route("", web::post().to(verify_id)),
                    )
                    // Shares /idp_verify's limiter: both decode an uploaded IBP card and call IBP.
                    .service(
                        web::scope("/lawyer_claim")
                            .wrap(from_fn({
                                let l = idp_verify_limiter.clone();
                                move |req, next| l.clone().handle(req, next)
                            }))
                            .route("", web::post().to(claim_lawyer_account)),
                    )
                    // NOTE: the standalone `POST /api/badge` attestation-signing route
                    // was removed. It was an open oracle; badge issuance is now driven
                    // server-side from the approval chokepoint (Host-authored, Host-signed).
                    // These 2 routes both require a valid bearer token.
                    .service(
                        web::resource("/verify_bearer")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::get().to(verify_bearer)),
                    )
                    .service(
                        web::resource("/logout")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(web::post().to(logout_user)),
                    )
                    // AWS services
                    .route("/geocode", web::post().to(get_geocode_address))
                    // Download links for the newest MoreInLaw - Online code chunks, for a signed-in
                    // MoreInLaw - Offline phone (any role); see api/vd_chunk.rs.
                    .service(
                        web::scope("/vd")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route("/chunk", web::get().to(get_chunk))
                            .route("/bugs", web::get().to(get_bugs)),
                    ),
            )
            // NOTE: the top-level `/sign_lawyer` route (a second, unauthenticated
            // exposure of the same attestation oracle) was removed alongside
            // `POST /api/badge`. Badge signing is server-side only now.
            // Database API
            .service(
                web::scope("/db_api")
                    // -- No auth check at all both are public endpoints --
                    .route(
                        "/lawyer_unavailable_slots/{lawyer_id}",
                        web::get().to(get_lawyer_unavailable_slots),
                    ) // intentional: doc comment says public
                    .route("/lawyers", web::get().to(get_lawyers))
                    // The practice-area vocabulary; public because the client lawyer search needs it
                    // before login. Source of truth for every area picker and filter.
                    .route("/practice_areas", web::get().to(get_practice_areas))
                    .route(
                        "/lawyers/resources",
                        web::get().to(get_approved_lawyers_resources),
                    ) // approved lawyers for resource-timeline
                    // Intentionally unauthenticated: no-op acks (real occupancy tracked via WebSocket presence)
                    .route("/join_room/{room_id}", web::post().to(join_room))
                    .route("/leave_room/{room_id}", web::post().to(leave_room))
                    // Protected routes (require a valid Bearer token, enforced by middleware)
                    .service(
                        web::scope("")
                            .wrap(from_fn(bearer_auth_middleware))
                            .route(
                                "/lawyer_unavailable_slots",
                                web::get().to(get_my_unavailable_slots),
                            )
                            .service(
                                // Backs the `schedule` tab -- gated by the tab authorization
                                // matrix, bounded by the ceiling (see `tab_guard`). The
                                // `/schedule/*` sub-scope backs the Admin Calendar (Host
                                // events/task-assignment, Paralegal own-calendar/task-status) --
                                // within-tab authorization for those (who can edit/delete which
                                // row) is enforced per-handler by `calendar_task_guard`, since
                                // `require_tab_schedule` only answers "is this role on this tab
                                // at all", not "can this caller touch this specific row".
                                web::scope("/admin")
                                    .wrap(from_fn(require_tab_schedule))
                                    .route(
                                        "/all_unavailable_slots",
                                        web::get().to(get_all_unavailable_slots),
                                    )
                                    .service(
                                        web::scope("/schedule")
                                            .route(
                                                "/paralegal_resources",
                                                web::get().to(get_paralegal_resources),
                                            )
                                            // GET and POST on the same literal path must share
                                            // one `web::resource` — two separate `.route()`
                                            // calls on an identical path register as two
                                            // distinct resources, and actix's router matches
                                            // path before method, so the second registration
                                            // would shadow the first rather than adding a method.
                                            .route(
                                                "/external",
                                                web::get().to(get_my_external_blocks),
                                            )
                                            .service(
                                                web::resource("/events")
                                                    .route(web::get().to(get_admin_calendar_events))
                                                    .route(
                                                        web::post().to(create_admin_calendar_event),
                                                    ),
                                            )
                                            .route("/tasks", web::post().to(assign_task))
                                            .service(
                                                web::scope("/events/{id}")
                                                    .service(
                                                        web::resource("")
                                                            .route(
                                                                web::patch().to(
                                                                    update_admin_calendar_event,
                                                                ),
                                                            )
                                                            .route(
                                                                web::delete().to(
                                                                    delete_admin_calendar_event,
                                                                ),
                                                            ),
                                                    )
                                                    .route(
                                                        "/status",
                                                        web::patch().to(update_task_status),
                                                    ),
                                            ),
                                    ),
                            )
                            // Bookings — full route inventory (recorded per review request):
                            //   add_booked_slot             a client, or an approved lawyer booking
                            //                                 a colleague; checked in the handler,
                            //                                 which also needs a payment or code.
                            //   lawyer_bookings             approved lawyer only — the lawyer's own
                            //                                 bookings list.
                            //   get_my_bookings/{lawyer_id}  any authenticated user — CLIENT route:
                            //                                 binds client_id = claims.user_id inside
                            //                                 the query itself (calendar.tsx:358), so
                            //                                 it must stay reachable by clients. Do
                            //                                 NOT add the lawyer-only guard here.
                            .route("/add_booked_slot", web::post().to(add_booked_slot))
                            .route("/reserve_slot", web::post().to(reserve_slot))
                            .route("/release_slot", web::post().to(release_slot))
                            .service(
                                web::scope("/lawyer_bookings")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::get().to(get_my_bookings))
                                    // Literal segment registered before "/{id}" -- actix
                                    // matches static path segments over dynamic ones within a
                                    // scope, but doing so explicitly avoids ever depending on
                                    // that (see main.rs's own caveat on GET/POST-same-path
                                    // ordering above).
                                    .route(
                                        "/reschedule_requests",
                                        web::get().to(list_reschedule_requests),
                                    )
                                    .route("/{id}", web::get().to(get_booking_by_id)),
                            )
                            // Reschedule/cancel: client requests a new time for their own
                            // booking (does NOT move it), can withdraw that request, and can
                            // cancel outright. Both check ownership via client_id in the WHERE,
                            // not via a role guard, matching add_booked_slot's pattern above.
                            .service(
                                web::resource("/booking/{slot_id}/reschedule")
                                    .route(web::post().to(request_reschedule))
                                    .route(web::delete().to(withdraw_reschedule)),
                            )
                            .route(
                                "/booking/{slot_id}/cancel",
                                web::post().to(cancel_booking_as_client),
                            )
                            // Open refunds this lawyer owes one client — the lookup that turns
                            // a refund_pending notification (which carries only a slot id) into
                            // the refund ids every paywall /refund/{id}/* route needs.
                            .service(
                                web::scope("/refunds/owed/{client_npub}")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::get().to(list_owed_refunds)),
                            )
                            // The refund of one of the lawyer's own bookings, for the
                            // booking page, which has a slot id and no client npub.
                            .service(
                                web::scope("/refunds/for-booking/{slot_id}")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::get().to(refund_for_booking)),
                            )
                            // Relayed refunds (on-chain and XBTPay Lightning payments): the
                            // client's route checks ownership against refund_requests.client_id
                            // inside the handler, like /booking/{slot_id}/cancel; the lawyer's
                            // mark-paid is guarded like /refunds/owed.
                            .route(
                                "/refund/{refund_id}/destination",
                                web::post().to(give_destination),
                            )
                            .service(
                                web::scope("/refund/{refund_id}/mark-paid")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::post().to(mark_paid)),
                            )
                            // The lawyer moving their own booking (they reschedule, never cancel).
                            .service(
                                web::scope("/lawyer/booking/{slot_id}/reschedule")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::post().to(lawyer_reschedule)),
                            )
                            // Lawyer's accept/decline for a pending reschedule request (list
                            // above lives on /lawyer_bookings/reschedule_requests).
                            .service(
                                web::scope("/reschedule_request/{id}/accept")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::post().to(accept_reschedule)),
                            )
                            .service(
                                web::scope("/reschedule_request/{id}/decline")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::post().to(decline_reschedule)),
                            )
                            .route(
                                "/get_my_bookings/{lawyer_id}",
                                web::get().to(get_user_bookings_from_a_lawyer),
                            )
                            // Client's own bookings across every lawyer, self-scoped from claims
                            // (mirrors /lawyer_bookings' pattern on the client side) — backs the
                            // "my consultations" list get_my_bookings/{lawyer_id} above can't,
                            // since that route is scoped to a single lawyer.
                            .route("/my_client_bookings", web::get().to(get_my_client_bookings))
                            .route(
                                "/my_client_bookings/summary",
                                web::get().to(get_my_client_bookings_summary),
                            )
                            .route("/user", web::get().to(get_user_info))
                            // Any authenticated user's own lud16 (unlike payment_settings
                            // below, not lawyer-gated) — needed so a client has a refund
                            // destination for a cancelled paid booking.
                            .route(
                                "/user/lightning_contact",
                                web::patch().to(update_lightning_contact),
                            )
                            // The lawyer's own Lightning/BTCPay payout settings. The
                            // handler existed and was owner-scoped, but was never
                            // registered — so Wallet.tsx's PATCH 404'd, users
                            // .lightning_contact stayed NULL, and every booking invoice
                            // failed with 422 LAWYER_NO_LIGHTNING_CONTACT. Lawyer-gated
                            // on an inner scope so bearer_auth_middleware (wrapped
                            // outside) has populated claims before the guard reads them.
                            .service(
                                web::scope("/user/payment_settings")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::patch().to(update_payment_settings)),
                            )
                            // A lawyer re-registered after losing a key links the old account; works
                            // before approval, so the plain role guard (registered before bearer auth).
                            .service(
                                web::scope("/lawyer/previous_account")
                                    .wrap(from_fn(require_lawyer_role))
                                    .route(
                                        "",
                                        web::get().to(
                                            crate::components::api::lawyer_previous_account::get_previous_account,
                                        ),
                                    )
                                    .route(
                                        "/link",
                                        web::post().to(
                                            crate::components::api::lawyer_previous_account::link_previous_account,
                                        ),
                                    ),
                            )
                            .service(
                                web::scope("/user/practice_areas")
                                    .wrap(from_fn(require_lawyer_role))
                                    .route("", web::put().to(update_practice_areas)),
                            )
                            .route("/rooms", web::get().to(get_rooms))
                            .route("/user_room", web::get().to(get_user_room))
                            .route("/data", web::get().to(get_data))
                            .route("/approvals", web::get().to(fetch_approvals))
                            .service(
                                web::scope("/approvals/{id}")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("/approve", web::post().to(approve_request))
                                    .route("/reject", web::post().to(reject_request)),
                            )
                            .service(
                                web::scope("/unavailable_slot/{slot_id}")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::patch().to(update_unavailable_slot))
                                    .route("/cancel", web::post().to(cancel_unavailable_slot)),
                            )
                            .service(
                                web::scope("/add_unavailable_slot")
                                    .wrap(from_fn(require_approved_lawyer_role))
                                    .route("", web::post().to(add_unavailable_slot)),
                            )
                            .route("/pro_bono_store", web::post().to(store_probono_docs)),
                    ),
            )
            // Certificate of Indigency Screening
            .service(
                web::scope("/screening/submissions")
                    .wrap(from_fn(bearer_auth_middleware))
                    .route("", web::post().to(create_screening_submission))
                    .route("", web::get().to(list_screening_submissions))
                    // Reports the retention window and whether the sweep is enabled, not
                    // per-lawyer data, so bearer auth alone is enough — no approval guard.
                    .route("/retention", web::get().to(get_retention_policy))
                    // Approving/rejecting a certificate is a privileged lawyer action, so it
                    // needs the approval guard on top of bearer auth — the handler itself only
                    // checks `claims.role == "lawyer"`, which a pending/rejected lawyer passes.
                    // create/list stay on bearer auth alone: create is client-only and list is
                    // ownership-scoped, and neither should require an approved lawyer.
                    .service(
                        web::resource("/{id}/decision")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .route(web::post().to(update_screening_decision)),
                    )
                    .service(
                        web::resource("/{id}/downloaded")
                            .wrap(from_fn(require_approved_lawyer_role))
                            .route(web::post().to(mark_form_downloaded)),
                    ),
            )
            // A client's own reserved codes / a lawyer's issued codes, recomputed on demand.
            .service(
                web::scope("/probono/codes")
                    .wrap(from_fn(bearer_auth_middleware))
                    .route("", web::get().to(list_probono_codes)),
            )
            // Read-only, non-sensitive (just a boolean) — any authenticated role can check
            // whether a given lawyer currently has pro bono stock, e.g. the booking page
            // deciding whether to draw attention to its "Request pro bono" button.
            .service(
                web::scope("/screening/pro-bono-availability")
                    .wrap(from_fn(bearer_auth_middleware))
                    .route("/{lawyer_id}", web::get().to(check_pro_bono_availability)),
            )
            // Affidavit of Lawyer Screening — every route needs the owner's bearer token, checked
            // inline (check_auth_bearer in the handler). A submission belongs to whoever sent it
            // and to nobody else; one with no owner is answered as not found, because the ids are
            // sequential and anything looser makes it claimable by anyone.
            .route(
                "/affidavit_screening/submissions",
                web::post().to(create_affidavit_submission),
            )
            .route(
                "/affidavit_screening/submissions",
                web::get().to(list_affidavit_submissions),
            )
            .route(
                "/affidavit_screening/submissions/{id}",
                web::get().to(get_affidavit_submission),
            )
            .route(
                "/affidavit_screening/submissions/{id}/selfie",
                web::patch().to(update_selfie_key),
            )
    };

    // Pre-flight port check: a stale process still holding 6969 (e.g. a previous
    // `cargo run` that wasn't killed) makes actix's own bind() failure path panic with a
    // misleading "no reactor running" message before the real AddrInUse error surfaces.
    // Failing fast here with a clear, actionable message avoids that noise.
    if std::net::TcpListener::bind(("0.0.0.0", 6969)).is_err() {
        error!("[BOOT] port 6969 is already in use — run `npm run kill-ports` (or `fuser -k 6969/tcp`) to free it, then retry");
        std::process::exit(1);
    }

    // Start HTTP or HTTPS server depending on USE_HTTPS. `.disable_signals()` turns off
    // actix-server's own independent SIGINT/SIGTERM handling: the ServerHandle below becomes
    // the single way to trigger its graceful shutdown, called from the same listener that
    // cancels the ML workers' token, instead of two subsystems reacting to the raw signal
    // separately and merely happening to end up in sync.
    let server = if use_https {
        info!(
            protocol = "https",
            bind = "0.0.0.0:6969",
            "[BOOT] server starting"
        );
        let mut builder = SslAcceptor::mozilla_intermediate(SslMethod::tls()).map_err(|e| {
            std::io::Error::other(format!("Failed to initialize SSL builder: {}", e))
        })?;
        // TLS material is env-configurable with a cwd-independent fallback. These
        // used to be bare relative paths, so a stale copy in src-rust/ silently
        // shadowed the canonical webrtc/ cert and only :6969 served an outdated
        // SAN list while every other service looked fine. Log what actually loaded.
        let key_path = resolve_tls_path(
            "TLS_KEY_PATH",
            &["localhost+2-key.pem", "../localhost+2-key.pem"],
        );
        let cert_path =
            resolve_tls_path("TLS_CERT_PATH", &["localhost+2.pem", "../localhost+2.pem"]);
        info!(
            key = %key_path,
            cert = %cert_path,
            "[BOOT] TLS material resolved"
        );

        builder
            .set_private_key_file(&key_path, SslFiletype::PEM)
            .map_err(|e| {
                std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("Failed to load SSL private key from {}: {}", key_path, e),
                )
            })?;
        builder
            .set_certificate_chain_file(&cert_path)
            .map_err(|e| {
                std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!(
                        "Failed to load SSL certificate chain from {}: {}",
                        cert_path, e
                    ),
                )
            })?;

        HttpServer::new(app_factory)
            .disable_signals()
            .bind_openssl(("0.0.0.0", 6969), builder)?
            .run()
    } else {
        info!(
            protocol = "http",
            bind = "0.0.0.0:6969",
            "[BOOT] server starting"
        );
        HttpServer::new(app_factory)
            .disable_signals()
            .bind(("0.0.0.0", 6969))?
            .run()
    };

    let server_handle = server.handle();
    tokio::spawn({
        let shutdown_token = shutdown_token.clone();
        async move {
            wait_for_shutdown_signal().await;
            info!("[BOOT] shutdown signal received — draining in-flight screening/affidavit submissions and HTTP requests");
            shutdown_token.cancel();
            server_handle.stop(true).await;
        }
    });

    let server_result = server.await;

    // Covers the server future resolving for a reason other than our own signal listener
    // (e.g. a fatal accept-loop error) — cancelling an already-cancelled token is a no-op.
    shutdown_token.cancel();

    server_result
}

/// Resolves on the first SIGINT (Ctrl+C) or, on Unix, SIGTERM — the same signals
/// actix-server's own graceful shutdown listens for. Multiple independent listeners for the
/// same signal are fine in tokio; this doesn't steal delivery from actix's handler.
async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Resolve the path to a TLS file: an explicit env override wins, otherwise the
/// first candidate that exists relative to the current working directory.
///
/// The candidate list is what makes this cwd-independent — running from
/// `src-rust/` falls back to the canonical copy in `webrtc/`, so a fresh clone
/// only ever needs one `mkcert` run and the two directories cannot drift apart.
///
/// Startup misconfiguration must fail loud and fast, so a missing or unreadable
/// cert exits rather than degrading to plaintext.
fn resolve_tls_path(env_var: &str, candidates: &[&str]) -> String {
    if let Ok(configured) = std::env::var(env_var) {
        let configured = configured.trim();
        if !configured.is_empty() {
            if !std::path::Path::new(configured).is_file() {
                error!(
                    "[BOOT] {} is set to '{}' but no readable file exists there",
                    env_var, configured
                );
                std::process::exit(1);
            }
            return configured.to_string();
        }
    }

    for candidate in candidates {
        if std::path::Path::new(candidate).is_file() {
            return (*candidate).to_string();
        }
    }

    error!(
        cwd = ?std::env::current_dir().unwrap_or_default(),
        tried = ?candidates,
        "[BOOT] could not locate TLS material — generate it with `mkcert localhost 127.0.0.1 ::1 <your-LAN-IP>` in webrtc/, or set {}",
        env_var
    );
    std::process::exit(1);
}

#[cfg(test)]
mod release_label_tests {
    use super::release_label;

    #[test]
    fn reports_the_deployed_label() {
        assert_eq!(release_label(Some("v0.9.0".into())), "v0.9.0");
        assert_eq!(
            release_label(Some("v0.9.0-3-gabc1234".into())),
            "v0.9.0-3-gabc1234"
        );
    }

    /// Compose passes `${APP_VERSION:-unknown}`, but a hand-edited file can still leave it
    /// empty. An empty label would tell the mobile app nothing, so it reads as unknown.
    #[test]
    fn unset_or_blank_is_unknown() {
        assert_eq!(release_label(None), "unknown");
        assert_eq!(release_label(Some(String::new())), "unknown");
        assert_eq!(release_label(Some("  ".into())), "unknown");
    }
}

#[cfg(test)]
mod tls_path_tests {
    use super::resolve_tls_path;
    use std::io::Write;

    /// Absolute candidates keep these assertions independent of the test runner's cwd.
    fn write_temp(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(name);
        let mut f = std::fs::File::create(&path).expect("create temp cert");
        f.write_all(b"not-a-real-cert").expect("write temp cert");
        path
    }

    /// The regression this guards: the backend must not depend on its cwd for TLS
    /// material. A stale copy beside the binary once shadowed the canonical one, so
    /// only :6969 served an outdated SAN list.
    #[test]
    fn falls_back_to_later_candidate_when_first_is_absent() {
        let present = write_temp("autodrafter_tls_fallback.pem");
        let missing = std::env::temp_dir().join("autodrafter_tls_does_not_exist.pem");
        let _ = std::fs::remove_file(&missing);

        let resolved = resolve_tls_path(
            "AUTODRAFTER_TLS_UNSET_FOR_FALLBACK_TEST",
            &[missing.to_str().unwrap(), present.to_str().unwrap()],
        );

        assert_eq!(resolved, present.to_str().unwrap());
        let _ = std::fs::remove_file(&present);
    }

    /// A unique var name per test keeps this safe under cargo's threaded runner.
    #[test]
    fn env_override_wins_over_candidates() {
        let override_path = write_temp("autodrafter_tls_override.pem");
        let candidate = write_temp("autodrafter_tls_candidate.pem");
        let var = "AUTODRAFTER_TLS_OVERRIDE_TEST";
        std::env::set_var(var, override_path.to_str().unwrap());

        let resolved = resolve_tls_path(var, &[candidate.to_str().unwrap()]);

        assert_eq!(resolved, override_path.to_str().unwrap());
        std::env::remove_var(var);
        let _ = std::fs::remove_file(&override_path);
        let _ = std::fs::remove_file(&candidate);
    }

    /// An empty/whitespace-only override must be ignored rather than treated as a
    /// configured path (a blank line in .env should not be fatal).
    #[test]
    fn blank_env_override_is_ignored() {
        let present = write_temp("autodrafter_tls_blank_override.pem");
        let var = "AUTODRAFTER_TLS_BLANK_TEST";
        std::env::set_var(var, "   ");

        let resolved = resolve_tls_path(var, &[present.to_str().unwrap()]);

        assert_eq!(resolved, present.to_str().unwrap());
        std::env::remove_var(var);
        let _ = std::fs::remove_file(&present);
    }
}

#[cfg(test)]
mod route_scope_tests {
    /// The regression this guards: Actix matches sibling scopes by prefix in registration
    /// order, so a scope whose path starts with an earlier sibling's path is unreachable —
    /// every request to it 404s inside the earlier scope instead of falling through. This
    /// shipped once: `/api/referrals` was registered at the App root, after `web::scope("/api")`,
    /// and every route on it returned an empty 404. Nothing caught it locally — it compiles,
    /// `cargo test` passed, and the handlers were correct; only the Newman leg failed, and it
    /// failed on all 19 requests at once, including the unauthenticated ones (the scope's own
    /// middleware never ran, so even the expected 401 came back as 404).
    ///
    /// Parsing the source is deliberate. The route tree is built inline inside
    /// `HttpServer::new`, so there is no route table to introspect without either a running
    /// server or a DB pool, and the invariant is purely about registration order in this one
    /// file. `cargo fmt --check` is enforced, which is what keeps the indentation this reads
    /// stable.
    #[test]
    fn no_scope_is_shadowed_by_an_earlier_sibling() {
        let src = include_str!("main.rs");

        // (full path, parent path, indent, line number), in registration order.
        let mut scopes: Vec<(String, String, usize, usize)> = Vec::new();
        let mut stack: Vec<(usize, String)> = Vec::new();

        for (n, line) in src.lines().enumerate() {
            let Some(open) = line.find("web::scope(\"") else {
                continue;
            };
            let rest = &line[open + "web::scope(\"".len()..];
            let Some(close) = rest.find('"') else {
                continue;
            };
            let segment = &rest[..close];
            let indent = line.len() - line.trim_start().len();

            while stack.last().is_some_and(|(i, _)| *i >= indent) {
                stack.pop();
            }
            let parent: String = stack.iter().map(|(_, p)| p.as_str()).collect();
            scopes.push((format!("{parent}{segment}"), parent, indent, n + 1));
            stack.push((indent, segment.to_string()));
        }

        assert!(
            scopes.len() > 20,
            "parsed only {} scopes — the parser has drifted from the source, not a real pass",
            scopes.len()
        );

        for (i, (path, parent, indent, line)) in scopes.iter().enumerate() {
            for (earlier, e_parent, e_indent, e_line) in &scopes[..i] {
                let shadows = earlier != path
                    && !earlier.is_empty()
                    && parent == e_parent
                    && indent == e_indent
                    && path.starts_with(&format!("{}/", earlier.trim_end_matches('/')));
                assert!(
                    !shadows,
                    "scope {path} (line {line}) is unreachable: the earlier sibling {earlier} \
                     (line {e_line}) matches its prefix first. Nest it inside {earlier} instead."
                );
            }
        }
    }
}

#[cfg(test)]
mod server_time_tests {
    use super::server_time;
    use actix_web::{test, web, App};

    #[actix_web::test]
    async fn server_time_returns_now_ms_and_is_not_cached() {
        let app = test::init_service(App::new().route("/time", web::get().to(server_time))).await;
        let before = chrono::Utc::now().timestamp_millis();

        let res =
            test::call_service(&app, test::TestRequest::get().uri("/time").to_request()).await;

        assert!(res.status().is_success());
        let cache = res
            .headers()
            .get("cache-control")
            .map(|v| v.to_str().unwrap().to_owned());
        assert_eq!(cache.as_deref(), Some("no-store"));
        let body: serde_json::Value = test::read_body_json(res).await;
        let now_ms = body["now_ms"].as_i64().expect("now_ms is a number");
        assert!(
            (now_ms - before).abs() < 5_000,
            "now_ms {now_ms} far from {before}"
        );
    }
}
