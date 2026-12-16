//! Shows the Host which version this server runs, whether a newer one is out, and what changed.
//! When the check could not run it says so.
//!
//! This runs when the Host opens the Updates tab. They would report a wrong version, missing notes or
//! a check that never runs.

use actix_web::HttpResponse;

use crate::components::errors::ApiError;
use crate::components::services::release_check::current_snapshot;
use crate::components::structs::auth::Claims;

/// GET /api/host/updates. The tab guard has already limited this to the Host.
pub async fn get_updates(_claims: Claims) -> Result<HttpResponse, ApiError> {
    Ok(HttpResponse::Ok().json(current_snapshot()))
}
