//! API handlers: AI chat, AWS S3 presigning (upload, pro bono, get document).

pub mod account_admin;
pub mod account_country;
pub mod account_sessions;
pub mod account_tour;
pub mod admin_claim;
pub mod affidavit_screening;
#[cfg(test)]
mod affidavit_screening_db_tests;
pub mod app_download;
pub mod approval_status;
pub mod audit_logs;
pub mod aws;
pub mod badge;
pub mod blossom;
pub mod bug_testing;
pub mod calendar_sources;
#[cfg(feature = "sync")]
pub mod calendar_write_target;
pub mod chat;
pub mod chat_gate;
pub mod guest_links;
#[cfg(test)]
mod guest_links_db_tests;
pub mod host_branding;
pub mod host_group_roster;
pub mod host_identity;
pub mod host_org_directory;
pub mod host_registry;
pub mod lawyer_batches;
pub mod lawyer_claim;
#[cfg(test)]
mod lawyer_claim_db_tests;
pub mod lawyer_cleanup_settings;
pub mod lawyer_onboarding;
pub mod lawyer_previous_account;
pub mod lawyer_verification;
pub mod lost_key_reports;
pub mod matters;
pub mod notifications;
pub mod org_federation;
pub mod presence;
pub mod probono_codes;
pub mod profile_display_name;
pub mod profile_practice_details;
pub mod referrals;
pub mod release_updates;
pub mod rooms;
pub mod screening;
pub mod session_documents;
pub mod session_events;
pub mod status;
pub mod tab_permissions;
pub mod turn;
pub mod user_deletion;
pub mod user_invites;
pub mod vd_bugs;
pub mod vd_chunk;

/// Registers `/calendar_write_target` in a `sync` build and nothing otherwise, so one call site in
/// `main.rs` serves both builds and the plain build has no route that can write to a calendar.
pub fn configure_calendar_write_target(cfg: &mut actix_web::web::ServiceConfig) {
    #[cfg(feature = "sync")]
    calendar_write_target::configure(cfg);
    #[cfg(not(feature = "sync"))]
    let _ = cfg;
}
