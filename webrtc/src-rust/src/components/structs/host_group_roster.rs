//! DTOs for `GET /api/host/organization/roster` and
//! `POST /api/host/organization/roster/republish`.

use serde::Serialize;

/// One member of the host-group roster, as currently reflected in Postgres (not a relay
/// round-trip — see `services::nostr_roster`).
#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct HostGroupRosterMember {
    pub user_id: i32,
    pub npub: String,
}

/// `GET /api/host/organization/roster` response. `member_count` is what the last publish
/// listed; `current_member_count` is who the next one would, of whom it can list only
/// `listed_member_count` (the kernel's cap).
#[derive(Debug, Serialize)]
pub struct HostGroupRosterResponse {
    pub current_member_count: i64,
    pub listed_member_count: i64,
    pub last_event_id: Option<String>,
    pub last_published_at: Option<chrono::DateTime<chrono::Utc>>,
    pub member_count: i32,
}

/// `POST /api/host/organization/roster/republish` response.
#[derive(Debug, Serialize)]
pub struct RepublishHostGroupRosterResponse {
    pub event_id: String,
    pub member_count: i32,
}
