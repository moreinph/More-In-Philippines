//! Super-Admin-only endpoints for the NIP-51 kind-30000 host-group roster (see
//! `services::nostr_roster`). Mounted under `/host/organization`, Super Admin guard before the
//! bearer check.

use actix_web::{web, HttpResponse};
use sqlx::PgPool;
use tracing::error;

use crate::components::errors::ApiError;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::nostr_roster::{
    count_roster_members, listed_member_count, publish_host_group_roster,
};
use crate::components::structs::auth::Claims;
use crate::components::structs::host_group_roster::{
    HostGroupRosterResponse, RepublishHostGroupRosterResponse,
};

/// GET /api/host/organization/roster — how many members the roster has now (from Postgres, no
/// relay round-trip) plus metadata from the last publish. The count, not the list: the Host's
/// panel shows one number.
pub async fn get_host_group_roster(pool: web::Data<PgPool>) -> Result<HttpResponse, ApiError> {
    let current_member_count = count_roster_members(pool.get_ref()).await?;

    let state = sqlx::query!(
        "SELECT last_event_id, last_published_at, member_count FROM host_group_roster_state WHERE id = 1"
    )
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "[HOST_GROUP_ROSTER] failed to load roster state");
        ApiError::Db(e)
    })?;

    let (last_event_id, last_published_at, member_count) = match state {
        Some(row) => (row.last_event_id, row.last_published_at, row.member_count),
        None => (None, None, 0),
    };

    Ok(HttpResponse::Ok().json(HostGroupRosterResponse {
        current_member_count,
        listed_member_count: listed_member_count(current_member_count),
        last_event_id,
        last_published_at,
        member_count,
    }))
}

/// POST /api/host/organization/roster/republish — recomputes membership from Postgres,
/// signs and publishes the kind-30000 event, and returns the result. Unlike badge publishing,
/// failures here are surfaced to the caller (see `nostr_roster` module doc).
pub async fn republish_host_group_roster(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    let result = publish_host_group_roster(pool.get_ref(), Some(claims.user_id)).await;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "account_admin",
            event_type: "account_admin.host_group_roster_republished",
            severity: if result.is_ok() { "info" } else { "warning" },
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: "Host group roster republish attempted",
            details: Some(serde_json::json!({
                "success": result.is_ok(),
            })),
        },
    )
    .await;

    let (event_id, member_count) = result?;
    Ok(HttpResponse::Ok().json(RepublishHostGroupRosterResponse {
        event_id,
        member_count,
    }))
}
