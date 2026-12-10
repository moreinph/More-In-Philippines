//! Shared request/response and DB structs: AI chat, auth (claims, challenges, Nostr events), database (rooms, slots, approvals).

pub mod account_admin;
pub mod affidavit;
pub mod audit_log;
pub mod auth;
pub mod aws;
pub mod database;
pub mod host_branding;
pub mod host_group_roster;
pub mod host_identity;
pub mod host_org_directory;
pub mod host_organizations;
pub mod lawyer_batches;
pub mod matters;
pub mod notifications;
pub mod org_federation;
pub mod referrals;
pub mod roles;
pub mod screening;
pub mod tab_permissions;
pub mod user_invites;
