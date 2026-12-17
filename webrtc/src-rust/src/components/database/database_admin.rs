//! Account, room and notice lookups for the signed-in user: who they are, which room is theirs, and
//! the lawyer's case documents shown on the home dashboard.
//!
//! This runs when a lawyer opens the home dashboard, and when any signed-in user's name or role is
//! looked up. It goes wrong as: "No room assigned yet.", an account treated as not a lawyer on the
//! dashboard ("Your account isn't verified as a lawyer yet"), or an empty notices list.

use crate::components::errors::ApiError;
use crate::components::services::message_crypto;
use crate::components::structs::auth::{Claims, UserInfo};
use crate::components::structs::database::{
    DataInfo, RequestApproval, RoomInfo, UpdateLightningContactRequest,
    UpdatePaymentSettingsRequest, UpdatePracticeAreasRequest,
};
use actix_web::{web, HttpResponse, Responder, ResponseError};
use tracing::error;

/// Returns who the signed-in user is: their id, key and whether they are a lawyer. The dashboard
/// uses it to decide whether to show the lawyer home or the verification notice.
///
/// Fetches information for the currently authenticated user.
///
/// Returns a JSON response containing the user's ID, npub, and lawyer status.
/// Requires a valid Bearer token.
pub async fn get_user_info(claims: Claims, pool: web::Data<sqlx::PgPool>) -> impl Responder {
    // Select directly (not via the shared UserInfo struct) so we can include the
    // payment columns the Lightning tab prefills without touching UserInfo's other callers.
    let result = sqlx::query_as!(UserInfo,
        "SELECT u.id, u.npub, u.role, u.role = 'lawyer' AS \"is_lawyer!\", aa.approval_status AS \"approval_status!\", u.role = 'host' AS \"is_super_admin!\", aa.rejection_feedback, u.profile_pic_url, u.lightning_contact, lp.consultation_fee_sats, lpm.onchain_address FROM users u JOIN account_approval aa ON aa.user_id = u.id LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id LEFT JOIN lawyer_payment_methods lpm ON lpm.user_id = u.id WHERE u.npub = $1",
        claims.sub
    )
    .fetch_one(pool.get_ref())
    .await;

    let user = match result {
        Ok(user) => user,
        Err(sqlx::Error::RowNotFound) => return Err(ApiError::NotFound("User not found".into())),
        Err(e) => {
            error!(error = ?e, "failed to fetch user info");
            return Err(ApiError::Db(e));
        }
    };

    // BTCPay store config for the Wallet tab. Fetched separately so UserInfo (used by
    // several other endpoints) stays untouched. The API key itself is NEVER returned —
    // only a `btcpay_configured` boolean derived from whether an encrypted key exists.
    // Same pattern for the NWC connection (`nwc_configured`); `bolt12_offer` is
    // non-secret and returned as-is.
    let btcpay = sqlx::query!(
        r#"SELECT lpm.btcpay_url,
                  lpm.btcpay_store_id,
                  (lpm.btcpay_api_key_enc IS NOT NULL) AS "btcpay_configured!",
                  (lpm.nwc_connection_enc IS NOT NULL) AS "nwc_configured!",
                  lpm.bolt12_offer,
                  lp.verified_name
           FROM users u
           LEFT JOIN lawyer_payment_methods lpm ON lpm.user_id = u.id
           LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id
           WHERE u.npub = $1"#,
        claims.sub
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to fetch user btcpay config");
        ApiError::Db(e)
    })?;

    // Merge the BTCPay/NWC fields onto the serialized UserInfo without changing its struct.
    // Practice areas for the Account settings tab, which must treat the DB (not the lawyer's
    // Nostr `specialization` field) as the source of truth. Fetched separately for the same
    // reason as btcpay above — UserInfo is shared with other callers that don't need this.
    let practice_areas = sqlx::query!(
        "SELECT pa.name
           FROM lawyer_practice_areas lpa
           JOIN practice_areas pa ON pa.id = lpa.practice_area_id
          WHERE lpa.lawyer_id = $1
          ORDER BY pa.name",
        user.id
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to fetch user practice areas");
        ApiError::Db(e)
    })?
    .into_iter()
    .map(|row| row.name)
    .collect::<Vec<String>>();

    // Merge the BTCPay fields and practice areas onto the serialized UserInfo without
    // changing its struct.
    let mut user_json = serde_json::to_value(&user).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = user_json.as_object_mut() {
        obj.insert("btcpay_url".into(), serde_json::json!(btcpay.btcpay_url));
        obj.insert(
            "btcpay_store_id".into(),
            serde_json::json!(btcpay.btcpay_store_id),
        );
        obj.insert(
            "btcpay_configured".into(),
            serde_json::json!(btcpay.btcpay_configured),
        );
        obj.insert(
            "nwc_configured".into(),
            serde_json::json!(btcpay.nwc_configured),
        );
        obj.insert(
            "bolt12_offer".into(),
            serde_json::json!(btcpay.bolt12_offer),
        );
        obj.insert("practice_areas".into(), serde_json::json!(practice_areas));
        // The greeting's name until the lawyer publishes a Nostr profile; a lawyer created in
        // bulk starts with only the name the Host entered.
        obj.insert(
            "verified_name".into(),
            serde_json::json!(btcpay.verified_name),
        );
    }

    Ok(HttpResponse::Ok().json(serde_json::json!({ "user": user_json })))
}

/// Updates the authenticated caller's own lightning address (lud16) — ANY role, not just
/// lawyers, unlike `update_payment_settings` below. Backs the Wallet tab's lud16 field for
/// clients, whose lightning address previously only ever reached their Nostr kind-0
/// profile and never `users.lightning_contact` -- so a refund for a cancelled paid booking
/// (see `services::refunds`) had nowhere to look up a destination. Owner-scoped: always
/// the caller's own row.
pub async fn update_lightning_contact(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    body: web::Json<UpdateLightningContactRequest>,
) -> impl Responder {
    let lightning_contact = body.lightning_contact.trim().to_string();
    let lightning_contact = if lightning_contact.is_empty() {
        None
    } else {
        Some(lightning_contact)
    };

    let result = sqlx::query!(
        "UPDATE users SET lightning_contact = $1 WHERE id = $2",
        lightning_contact,
        claims.user_id
    )
    .execute(pool.get_ref())
    .await;

    match result {
        Ok(_) => HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })),
        Err(e) => {
            error!(error = ?e, "failed to update lightning_contact");
            ApiError::Db(e).error_response()
        }
    }
}

/// Updates the authenticated lawyer's Lightning payment settings (payout wallet + fee).
///
/// Owner-scoped: the row is selected by `claims.user_id`, never a client-supplied id.
/// The paywall reads these columns when generating a booking invoice. Lawyer-gated at the
/// route level (`require_approved_lawyer_role`). Requires a valid Bearer token.
pub async fn update_payment_settings(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    body: web::Json<UpdatePaymentSettingsRequest>,
) -> impl Responder {
    // Normalise wallet: trim, and treat an empty string as "clear it" (NULL).
    let lightning_contact = body
        .lightning_contact
        .as_ref()
        .map(|w| w.trim().to_string())
        .filter(|w| !w.is_empty());

    // Same normalisation for the on-chain payout address.
    let onchain_address = body
        .onchain_address
        .as_ref()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());

    // Fee is optional; when present it must be a sane positive amount.
    if let Some(fee) = body.consultation_fee_sats {
        if !(1..=100_000_000).contains(&fee) {
            return HttpResponse::BadRequest().json(serde_json::json!({
                "error": "Consultation fee must be between 1 and 100000000 sats.",
                "code": "INVALID_FEE",
                "details": {}
            }));
        }
    }

    // The static address clients pay when the paywall runs ONCHAIN_PAYMENT_MODE=static.
    // COALESCE'd in the UPDATE so omitting it preserves any existing value.
    if let Some(a) = &onchain_address {
        if let Err(reason) = validate_onchain_address(a) {
            return HttpResponse::BadRequest().json(serde_json::json!({
                "error": reason,
                "code": "INVALID_ONCHAIN_ADDRESS",
                "details": {}
            }));
        } // Sweep F5: an address XBTPay already used for this lawyer belongs to the XBTPay wallet.
          // Sharing it would let one payment count for both routes, so the static route needs a
          // wallet of its own.
        let xbtpay_used: Result<bool, sqlx::Error> = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM btcpay_onchain_payments
                             WHERE lawyer_id = $1 AND address = $2 AND watch_status IS NULL)",
        )
        .bind(claims.user_id)
        .bind(a)
        .fetch_one(pool.get_ref())
        .await;
        match xbtpay_used {
            Ok(false) => {}
            Ok(true) => {
                return HttpResponse::BadRequest().json(serde_json::json!({
                    "error": ONCHAIN_ADDRESS_IS_XBTPAY_MSG,
                    "code": "ONCHAIN_ADDRESS_IS_XBTPAY",
                    "details": {}
                }));
            }
            Err(e) => {
                error!(error = ?e, "failed to check the static address against XBTPay's");
                return HttpResponse::InternalServerError().json(serde_json::json!({
                    "error": "Internal server error",
                    "code": "INTERNAL_ERROR",
                    "details": {}
                }));
            }
        }
    }

    // Lawyer's own BTCPay store: base URL + store ID are non-secret; empty clears them.
    let btcpay_url = body
        .btcpay_url
        .as_ref()
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty());

    let btcpay_store_id = body
        .btcpay_store_id
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(u) = &btcpay_url {
        if !(u.starts_with("http://") || u.starts_with("https://")) {
            return HttpResponse::BadRequest().json(serde_json::json!({
                "error": "BTCPay Server URL must start with http:// or https://.",
                "code": "INVALID_BTCPAY_URL",
                "details": {}
            }));
        }
    }

    // Reusable BOLT12 offer: non-secret, plain. Empty clears it.
    let bolt12_offer = body
        .bolt12_offer
        .as_ref()
        .map(|o| o.trim().to_string())
        .filter(|o| !o.is_empty());

    if let Some(o) = &bolt12_offer {
        if !o.starts_with("lno1") {
            return HttpResponse::BadRequest().json(serde_json::json!({
                "error": "That doesn't look like a BOLT12 offer (should start with 'lno1').",
                "code": "INVALID_BOLT12_OFFER",
                "details": {}
            }));
        }
    }

    // API key is a bearer secret: encrypt at rest (AES-256-GCM) as `nonce || ciphertext`.
    // Write-only — an omitted/empty key leaves the stored value untouched (COALESCE below),
    // so saving other settings never wipes a previously configured key.
    let btcpay_api_key_enc: Option<Vec<u8>> = match body
        .btcpay_api_key
        .as_ref()
        .map(|k| k.trim())
        .filter(|k| !k.is_empty())
    {
        Some(key_plain) => {
            let enc_key = match message_crypto::load_key() {
                Ok(k) => k,
                Err(e) => {
                    error!(error = ?e, "CHAT_ENCRYPTION_KEY unavailable; cannot encrypt BTCPay API key");
                    return HttpResponse::InternalServerError().json(serde_json::json!({
                        "error": "Server is misconfigured for storing secrets.",
                        "code": "CRYPTO_KEY_UNAVAILABLE",
                        "details": {}
                    }));
                }
            };
            match message_crypto::encrypt_message(&enc_key, key_plain) {
                // encrypt_message returns (ciphertext, nonce); store nonce first so the
                // paywall can split the fixed 12-byte prefix back off on decrypt.
                Ok((ciphertext, nonce)) => {
                    let mut enc = nonce;
                    enc.extend_from_slice(&ciphertext);
                    Some(enc)
                }
                Err(e) => {
                    error!(error = ?e, "failed to encrypt BTCPay API key");
                    return HttpResponse::InternalServerError().json(serde_json::json!({
                        "error": "Failed to secure the BTCPay API key.",
                        "code": "CRYPTO_ENCRYPT_FAILED",
                        "details": {}
                    }));
                }
            }
        }
        None => None,
    };

    // Same write-only, encrypt-at-rest treatment as the BTCPay API key above — an
    // omitted/empty connection string leaves the stored value untouched (COALESCE).
    let nwc_connection_enc: Option<Vec<u8>> = match body
        .nwc_connection
        .as_ref()
        .map(|k| k.trim())
        .filter(|k| !k.is_empty())
    {
        Some(conn_plain) => {
            let enc_key = match message_crypto::load_key() {
                Ok(k) => k,
                Err(e) => {
                    error!(error = ?e, "CHAT_ENCRYPTION_KEY unavailable; cannot encrypt NWC connection");
                    return HttpResponse::InternalServerError().json(serde_json::json!({
                        "error": "Server is misconfigured for storing secrets.",
                        "code": "CRYPTO_KEY_UNAVAILABLE",
                        "details": {}
                    }));
                }
            };
            match message_crypto::encrypt_message(&enc_key, conn_plain) {
                Ok((ciphertext, nonce)) => {
                    let mut enc = nonce;
                    enc.extend_from_slice(&ciphertext);
                    Some(enc)
                }
                Err(e) => {
                    error!(error = ?e, "failed to encrypt NWC connection");
                    return HttpResponse::InternalServerError().json(serde_json::json!({
                        "error": "Failed to secure the NWC connection string.",
                        "code": "CRYPTO_ENCRYPT_FAILED",
                        "details": {}
                    }));
                }
            }
        }
        None => None,
    };

    // lightning_contact / btcpay_url / btcpay_store_id / bolt12_offer are all
    // unconditional-set-on-empty by design, NOT COALESCE'd: Wallet.tsx's own helper
    // text documents "leave it empty" as the intentional way to clear the Lightning
    // address, and "leave them empty to disable both" for the BTCPay url/store pair —
    // COALESCE-ing these would silently make that documented clear-via-empty UX
    // impossible (a lawyer clearing the field and saving would find the old value
    // still active). Only the two write-only SECRETS below (btcpay_api_key_enc,
    // nwc_connection_enc) are COALESCE'd — for those, omitted/empty is the ONLY way to
    // say "keep existing", since the plaintext is never echoed back to the client for
    // a masked field to distinguish "untouched" from "intentionally cleared".
    // `lightning_contact` stays on `users` (clients use it too); the fee and wallet columns live on
    // `lawyer_profiles` / `lawyer_payment_methods`. One transaction, so a failure part-way can't
    // leave a lawyer with a new fee but the old wallet.
    let result: Result<Option<i32>, sqlx::Error> = async {
        let mut tx = pool.begin().await?;

        let found = sqlx::query_scalar!(
            "UPDATE users SET lightning_contact = $1 WHERE id = $2 RETURNING id",
            lightning_contact,
            claims.user_id
        )
        .fetch_optional(&mut *tx)
        .await?;
        if found.is_none() {
            return Ok(None);
        }

        // The profile row normally exists already (every lawyer gets one), but upsert so a lawyer
        // saving settings can never fail on a missing row. 1000 is the long-standing default fee.
        sqlx::query!(
            "INSERT INTO lawyer_profiles (user_id, consultation_fee_sats)
             VALUES ($1, COALESCE($2, 1000))
             ON CONFLICT (user_id) DO UPDATE
                SET consultation_fee_sats = COALESCE($2, lawyer_profiles.consultation_fee_sats),
                    updated_at = now()",
            claims.user_id,
            body.consultation_fee_sats
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query!(
            "INSERT INTO lawyer_payment_methods
                    (user_id, onchain_address, btcpay_url, btcpay_store_id, btcpay_api_key_enc,
                     nwc_connection_enc, bolt12_offer)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (user_id) DO UPDATE
                SET onchain_address    = COALESCE($2, lawyer_payment_methods.onchain_address),
                    btcpay_url         = $3,
                    btcpay_store_id    = $4,
                    btcpay_api_key_enc = COALESCE($5, lawyer_payment_methods.btcpay_api_key_enc),
                    nwc_connection_enc = COALESCE($6, lawyer_payment_methods.nwc_connection_enc),
                    bolt12_offer       = $7,
                    updated_at         = now()",
            claims.user_id,
            onchain_address,
            btcpay_url,
            btcpay_store_id,
            btcpay_api_key_enc,
            nwc_connection_enc,
            bolt12_offer
        )
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(found)
    }
    .await;

    match result {
        Ok(Some(_)) => {
            HttpResponse::Ok().json(serde_json::json!({ "message": "Payment settings updated" }))
        }
        Ok(None) => HttpResponse::NotFound().json(serde_json::json!({
            "error": "User not found.",
            "code": "USER_NOT_FOUND",
            "details": {}
        })),
        Err(e) => {
            eprintln!("Failed to update payment settings: {:?}", e);
            HttpResponse::InternalServerError().json(serde_json::json!({
                "error": "Failed to update payment settings.",
                "code": "DB_ERROR",
                "details": {}
            }))
        }
    }
}

/// The practice-area vocabulary, in the order the areas were added (which keeps the original
/// eight in their original order). Public, like `GET /db_api/lawyers`: the client lawyer search
/// needs it before anyone has logged in, and it carries nothing private.
///
/// This table is the single source of truth. It replaced three hand-kept copies -- a const here,
/// `src/constants/practiceAreas.ts`, and a label map in `Client/Home.tsx` -- so adding an area is
/// a row insert rather than a deploy.
pub async fn get_practice_areas(pool: web::Data<sqlx::PgPool>) -> Result<HttpResponse, ApiError> {
    let names = sqlx::query_scalar!("SELECT name FROM practice_areas ORDER BY id")
        .fetch_all(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to fetch practice areas");
            ApiError::Db(e)
        })?;

    Ok(HttpResponse::Ok().json(names))
}

/// Replaces the authenticated lawyer's selected practice areas with the submitted set.
///
/// Full-replacement semantics (hence PUT), applied as a diff so an area the lawyer kept keeps
/// its row -- its `id` and `created_at` -- instead of being deleted and re-inserted on every
/// save. Areas no longer submitted are deleted; new ones are inserted; duplicates in the
/// request are ignored rather than failing the `(lawyer_id, practice_area_id)` unique key.
///
/// Owner-scoped: rows are keyed by `claims.user_id`, never a client-supplied id.
/// Lawyer-gated at the route level (`require_lawyer_role`). Requires a valid Bearer token.
/// The frontend is responsible for also publishing the same list into the lawyer's Nostr
/// kind-0 `specialization` field.
pub async fn update_practice_areas(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    body: web::Json<UpdatePracticeAreasRequest>,
) -> Result<HttpResponse, ApiError> {
    let mut wanted: Vec<String> = body.practice_areas.clone();
    wanted.sort();
    wanted.dedup();

    let known = sqlx::query!(
        "SELECT id, name FROM practice_areas WHERE name = ANY($1)",
        &wanted
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to resolve practice areas");
        ApiError::Db(e)
    })?;

    if let Some(bad) = wanted
        .iter()
        .find(|name| !known.iter().any(|k| &k.name == *name))
    {
        return Err(ApiError::BadRequest(format!(
            "Unknown practice area: {}",
            bad
        )));
    }

    let ids: Vec<i64> = known.iter().map(|k| k.id).collect();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to start transaction for practice areas update");
        ApiError::Db(e)
    })?;

    // Also clears any row with no practice_area_id: one written by an image older than
    // migration 075 that only knew the text column, which the new code can never display.
    sqlx::query!(
        "DELETE FROM lawyer_practice_areas
          WHERE lawyer_id = $1
            AND (practice_area_id IS NULL OR practice_area_id <> ALL($2))",
        claims.user_id,
        &ids
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to remove deselected practice areas");
        ApiError::Db(e)
    })?;

    sqlx::query!(
        "INSERT INTO lawyer_practice_areas (lawyer_id, practice_area_id)
         SELECT $1, UNNEST($2::bigint[])
         ON CONFLICT (lawyer_id, practice_area_id) DO NOTHING",
        claims.user_id,
        &ids
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to insert practice areas");
        ApiError::Db(e)
    })?;

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "failed to commit practice areas update");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "message": "Practice areas updated" })))
}

/// Returns the signed-in user's own room and whether it is active. No room means "No room assigned
/// yet." on the lawyer home.
///
/// Fetches the room associated with the authenticated user.
///
/// Returns room details (ID, name, user count, active status) in JSON format.
/// Requires a valid Bearer token.
pub async fn get_user_room(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let result = sqlx::query_as!(
        RoomInfo,
        "SELECT room_id, room_name, user_count, active FROM rooms WHERE room_id = $1",
        claims.user_id
    )
    .fetch_one(pool.get_ref())
    .await;

    match result {
        Ok(room) => Ok(HttpResponse::Ok().json(room)),
        Err(sqlx::Error::RowNotFound) => Err(ApiError::NotFound("Room not found".into())),
        Err(e) => {
            error!(error = ?e, "failed to fetch user room");
            Err(ApiError::Db(e))
        }
    }
}

/// Returns the lawyer's case documents (the notices list on the home dashboard). A document moves
/// with its matter when a referral is accepted.
///
/// Fetches ticket data associated with the authenticated lawyer.
///
/// Returns the authenticated lawyer's case documents (`DataInfo`) in JSON format.
/// Requires a valid Bearer token.
///
/// A document is owned through its matter (`matters.lawyer_id`), so it follows the matter when a
/// referral hands it to another lawyer. `case_documents.matter_id` is NOT NULL once the legacy
/// matter-less rows are cleared, and the old `case_documents.lawyer_id` is dropped, so this reads
/// through `matters` only.
pub async fn get_data(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let result = sqlx::query_as!(
        DataInfo,
        r#"SELECT cd.id, cd.ticket_number, cd.name, cd.description, cd.docs, cd.image,
                  m.lawyer_id AS "lawyer_id?",
                  cd.created_at::date AS created_at
             FROM case_documents cd
             JOIN matters m ON m.id = cd.matter_id
            WHERE m.lawyer_id = $1"#,
        claims.user_id
    )
    .fetch_all(pool.get_ref())
    .await;

    let documents = result.map_err(|e| {
        error!(error = ?e, "database query failed while fetching case documents");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(documents))
}

/// Lists the pro bono requests addressed to the signed-in lawyer, for the screening queue and the
/// notification bell. If a client's request never shows up there, this list came back without it.
///
/// `?pending=true` returns only requests not yet approved or rejected, which is all the bell
/// shows; without it every request is returned, as the screening queue needs.
/// Requires a valid Bearer token.
pub async fn fetch_approvals(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> Result<HttpResponse, ApiError> {
    let pending_only = query.get("pending").is_some_and(|v| v == "true");
    // NULL-safe on purpose: the status CHECK admits NULL, and the bell has always counted a
    // request with no status as undecided.
    let result = sqlx::query_as!(
        RequestApproval,
        r#"Select id, lawyer_id, client_id AS "client_id?", matter_id, document1, document2, status, created_at::date as created_at, updated_at::date as updated_at from probono_requests
           WHERE lawyer_id = $1
             AND ($2 = false OR status IS NULL OR status NOT IN ('approved', 'rejected'))"#,
        claims.user_id,
        pending_only
    ).
    fetch_all(pool.get_ref())
    .await;

    let approvals = result.map_err(|e| {
        error!(error = ?e, "database query failed while fetching approvals");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(approvals))
}

/// Approves a specific pro-bono request, and opens the matter it becomes.
///
/// Sets the status to 'approved' and, when the request names its client, opens a `matters` row
/// for that client with this lawyer and links it (`probono_requests.matter_id`) -- in one
/// transaction, so a request is never approved without the case that follows from it, nor a case
/// opened for a request that is not approved. A request filed before the client was recorded
/// (`client_id` is NULL) is still approved, but has no one to open a matter for.
///
/// Approving twice is harmless: the second call sees the matter already linked and opens no
/// second one. Route is gated by `require_approved_lawyer_role`; only the lawyer the request is
/// addressed to may decide it.
pub async fn approve_request(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    path: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let approval_id = path.into_inner();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to start transaction to approve request");
        ApiError::Db(e)
    })?;

    let request = sqlx::query!(
        "UPDATE probono_requests SET status = 'approved', updated_at = NOW()
         WHERE id = $1 AND lawyer_id = $2
         RETURNING client_id AS \"client_id?\", matter_id",
        approval_id,
        claims.user_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to approve request");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Approval request not found".into()))?;

    if let (Some(client_id), None) = (request.client_id, request.matter_id) {
        let matter_id = sqlx::query_scalar!(
            "INSERT INTO matters (client_id, lawyer_id, title)
             VALUES ($1, $2, 'Pro bono request')
             RETURNING id",
            client_id,
            claims.user_id
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to open matter for approved pro-bono request");
            ApiError::Db(e)
        })?;

        sqlx::query!(
            "UPDATE probono_requests SET matter_id = $1 WHERE id = $2",
            matter_id,
            approval_id
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to link matter to pro-bono request");
            ApiError::Db(e)
        })?;
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "failed to commit pro-bono approval");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "message": "Approved" })))
}

/// Rejects a specific pro-bono request.
///
/// Sets the status to 'rejected'. A request that has already been approved and opened a matter
/// cannot be rejected afterwards -- the matter exists and the database forbids a matter-backed
/// request from leaving 'approved' (`probono_requests_matter_status_check`) -- so that case is a
/// 409 with its own code, not a generic failure. Route is gated by
/// `require_approved_lawyer_role`; only the lawyer the request is addressed to may decide it.
pub async fn reject_request(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    path: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let approval_id = path.into_inner();

    let result = sqlx::query!(
        "UPDATE probono_requests SET status = 'rejected', updated_at = NOW()
         WHERE id = $1 AND lawyer_id = $2 AND matter_id IS NULL",
        approval_id,
        claims.user_id
    )
    .execute(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to reject request");
        ApiError::Db(e)
    })?;

    if result.rows_affected() == 0 {
        // Nothing matched: either the request is not this lawyer's (or does not exist), or it is
        // theirs but already opened a matter. Ownership is in the WHERE, so only the caller's own
        // request can reach the second answer -- it does not leak which ids exist.
        let already_approved = sqlx::query_scalar!(
            r#"SELECT EXISTS(
                 SELECT 1 FROM probono_requests
                  WHERE id = $1 AND lawyer_id = $2 AND matter_id IS NOT NULL
               ) AS "exists!""#,
            approval_id,
            claims.user_id
        )
        .fetch_one(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to check pro-bono request state");
            ApiError::Db(e)
        })?;

        return Err(if already_approved {
            ApiError::ConflictWithCode(
                "This request was already approved and its matter is open".into(),
                "PROBONO_ALREADY_APPROVED",
            )
        } else {
            ApiError::NotFound("Approval request not found".into())
        });
    }

    Ok(HttpResponse::Ok().json(serde_json::json!({ "message": "Rejected" })))
}

/// Why a static address from the XBTPay wallet is refused (sweep F5).
const ONCHAIN_ADDRESS_IS_XBTPAY_MSG: &str = "XBTPay has already used this address for one of your payments, so it belongs to your XBTPay wallet. Use a separate wallet for this address, such as a new Shrike wallet.";

/// Checks a lawyer's on-chain address against ONCHAIN_NETWORK, the same setting the paywall
/// reads. See `check_onchain_address`.
fn validate_onchain_address(address: &str) -> Result<(), &'static str> {
    check_onchain_address(address, std::env::var("ONCHAIN_NETWORK").ok().as_deref())
}

/// With a network set, the address must parse as a Bitcoin address for that network, so an
/// address that could never receive a client's payment is refused when it's saved rather than
/// when a client tries to pay. With none, on-chain payments to static addresses aren't in use,
/// and only the old length check applies.
fn check_onchain_address(address: &str, network: Option<&str>) -> Result<(), &'static str> {
    use std::str::FromStr;

    let network = match network.map(|v| v.trim().to_lowercase()).as_deref() {
        None | Some("") => {
            return if (26..=90).contains(&address.len()) {
                Ok(())
            } else {
                Err("That doesn't look like a valid Bitcoin address.")
            };
        }
        Some("bitcoin") | Some("mainnet") => bitcoin::Network::Bitcoin,
        Some("testnet") => bitcoin::Network::Testnet,
        Some("signet") => bitcoin::Network::Signet,
        Some("regtest") => bitcoin::Network::Regtest,
        // A typo in the setting shouldn't block every lawyer from saving; the paywall refuses
        // to start with it when payments are on.
        Some(_) => return Ok(()),
    };
    bitcoin::Address::from_str(address)
        .map_err(|_| "That isn't a valid Bitcoin address.")?
        .require_network(network)
        .map_err(|_| "That Bitcoin address is for a different network than this server uses.")?;
    Ok(())
}

#[cfg(test)]
mod onchain_address_tests {
    use super::check_onchain_address;

    const REGTEST: &str = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
    const MAINNET: &str = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

    #[test]
    fn without_a_network_only_the_length_is_checked() {
        for network in [None, Some(""), Some("  ")] {
            assert!(check_onchain_address(MAINNET, network).is_ok());
            assert!(check_onchain_address(&"x".repeat(30), network).is_ok());
            assert!(check_onchain_address("short", network).is_err());
        }
    }

    #[test]
    fn with_a_network_the_address_must_belong_to_it() {
        assert!(check_onchain_address(REGTEST, Some("regtest")).is_ok());
        assert!(check_onchain_address(MAINNET, Some("regtest")).is_err());
        assert!(check_onchain_address(&"x".repeat(30), Some("regtest")).is_err());
        assert!(check_onchain_address(MAINNET, Some("Bitcoin")).is_ok());
        assert!(check_onchain_address(REGTEST, Some("mainnet")).is_err());
    }

    #[test]
    fn an_unknown_network_does_not_block_saving() {
        assert!(check_onchain_address("anything", Some("dogecoin")).is_ok());
    }
}
