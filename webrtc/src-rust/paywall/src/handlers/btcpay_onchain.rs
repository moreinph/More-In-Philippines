//! Offers a client the Bitcoin ways to pay a lawyer and shows the payment's progress. If it fails,
//! no Bitcoin option appears, the Lightning code is missing or a payment never turns paid. This runs
//! when a client opens or waits on the payment screen, paying to an address or over Lightning, and
//! when a lawyer's wallet details are checked on saving in the "Wallet" tab.
use actix_web::{get, post, web, HttpRequest, HttpResponse, Responder, ResponseError};
use qrcode::{render::svg, QrCode};
use serde_json::{json, Value};
use sqlx::Row;

use crate::config::Config;
use crate::database::Database;
use crate::encrypt;
use crate::services::btcpay::{
    create_btcpay_onchain_payment, get_btcpay_onchain_payment, update_btcpay_onchain_received,
    BtcPayClient, BtcPayOnchainPayment, OnchainStatus, StoreAsset,
};
use crate::services::electrum;
use crate::services::onchain_watcher::{self, CreateRequestError, NewRequest, OnchainSettings};

/// How long a static-address request stays payable. The slot is held as long (hold_until), so
/// the request and the hold lapse together.
const STATIC_REQUEST_HOURS: i64 = 24;

/// Sats as a BIP21 BTC amount, exactly ("49999" -> "0.00049999"). Integer arithmetic, so a
/// wallet scanning the QR is asked for precisely the unique amount the watcher matches on.
fn btc_amount(sats: i64) -> String {
    format!("{}.{:08}", sats / 100_000_000, sats % 100_000_000)
}

fn bip21(address: &str, amount_sats: i64) -> String {
    format!("bitcoin:{}?amount={}", address, btc_amount(amount_sats))
}

pub(crate) fn qr_svg(uri: &str) -> String {
    QrCode::new(uri.as_bytes())
        .map(|c| c.render::<svg::Color>().min_dimensions(220, 220).build())
        .unwrap_or_default()
}

fn static_error(status: actix_web::http::StatusCode, code: &str, error: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error": error, "code": code, "details": {}}))
}

/// /generate-onchain-payment in static mode: a request to pay the lawyer's static profile
/// address a unique amount just under their fee. The watcher confirms it; nothing here talks
/// to BTCPay. Repeating the call for the same held slot returns the same open request rather
/// than a second one, so a double-click or a retry can't leave two amounts in play.
async fn generate_static_payment(
    db: &Database,
    onchain: &OnchainSettings,
    client_id: i64,
    lawyer_id: i64,
    slot_id: Option<i64>,
) -> HttpResponse {
    use actix_web::http::StatusCode;

    let row = match sqlx::query(
        "SELECT lp.consultation_fee_sats, lpm.onchain_address FROM users u \
         LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id \
         LEFT JOIN lawyer_payment_methods lpm ON lpm.user_id = u.id \
         WHERE u.id = $1 AND u.role = 'lawyer'",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return static_error(StatusCode::NOT_FOUND, "NOT_FOUND", "Lawyer not found"),
        Err(e) => {
            eprintln!("DB error loading lawyer for static on-chain payment: {}", e);
            return static_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "DB_ERROR",
                "Database error",
            );
        }
    };

    let fee_sats = i64::from(
        row.try_get::<i32, _>("consultation_fee_sats")
            .unwrap_or(1000),
    );
    let address: Option<String> = row
        .try_get::<Option<String>, _>("onchain_address")
        .ok()
        .flatten()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());
    let Some(address) = address else {
        return static_error(
            StatusCode::BAD_REQUEST,
            "ONCHAIN_ADDRESS_NOT_CONFIGURED",
            "This lawyer hasn't added a Bitcoin address for on-chain payments yet.",
        );
    };
    if electrum::parse_address(&address, onchain.network()).is_err() {
        eprintln!(
            "Lawyer {} has an on-chain address that isn't valid for {}: {}",
            lawyer_id,
            onchain.network(),
            address
        );
        return static_error(
            StatusCode::BAD_REQUEST,
            "ONCHAIN_ADDRESS_INVALID",
            "This lawyer's Bitcoin address can't receive payments on this network.",
        );
    }

    if let Some(slot_id) = slot_id {
        // The hold must be this client's own live hold with this lawyer, or the watcher would
        // extend someone else's slot when the payment arrives.
        let held = sqlx::query_scalar::<_, i64>(
            "SELECT id FROM lawyer_time_slots \
             WHERE id = $1 AND lawyer_id = $2 AND client_id = $3 AND status = 'pending'",
        )
        .bind(slot_id)
        .bind(lawyer_id)
        .bind(client_id)
        .fetch_optional(&db.pool)
        .await;
        match held {
            Ok(Some(_)) => {}
            Ok(None) => {
                return static_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_SLOT",
                    "That time slot isn't held for you. Please choose the slot again.",
                )
            }
            Err(e) => {
                eprintln!("DB error checking slot hold: {}", e);
                return static_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "DB_ERROR",
                    "Database error",
                );
            }
        }

        let existing = sqlx::query(
            "SELECT id, expected_amount_sats, expires_at FROM btcpay_onchain_payments \
             WHERE client_id = $1 AND lawyer_id = $2 AND slot_id = $3 \
               AND watch_status IN ('awaiting', 'seen') AND expires_at > now() \
             ORDER BY id DESC LIMIT 1",
        )
        .bind(client_id)
        .bind(lawyer_id as i32)
        .bind(slot_id)
        .fetch_optional(&db.pool)
        .await;
        match existing {
            Ok(Some(r)) => {
                let expires_at = r.get("expires_at");
                onchain_watcher::hold_until(&db.pool, Some(slot_id), client_id, expires_at).await;
                return static_payment_response(
                    r.get("id"),
                    &address,
                    r.get("expected_amount_sats"),
                    fee_sats,
                    expires_at,
                );
            }
            Ok(None) => {}
            Err(e) => {
                eprintln!("DB error looking up an open static request: {}", e);
                return static_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "DB_ERROR",
                    "Database error",
                );
            }
        }
    }

    let electrum_settings = onchain.electrum.clone();
    let created_height =
        match web::block(move || electrum::current_height(&electrum_settings)).await {
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                eprintln!("Electrum unavailable for a new static request: {}", e);
                return static_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "ONCHAIN_UNAVAILABLE",
                    "On-chain payments are temporarily unavailable. Please try again shortly.",
                );
            }
            Err(e) => {
                eprintln!("Electrum task failed: {}", e);
                return static_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "ONCHAIN_UNAVAILABLE",
                    "On-chain payments are temporarily unavailable. Please try again shortly.",
                );
            }
        };

    let expires_at = chrono::Utc::now() + chrono::Duration::hours(STATIC_REQUEST_HOURS);
    let created = onchain_watcher::create_request(
        &db.pool,
        NewRequest {
            lawyer_id: lawyer_id as i32,
            client_id,
            slot_id,
            address: &address,
            fee_sats,
            created_height,
            expires_at,
        },
        onchain.max_amount_offset_sats,
        onchain.expired_amount_hold_hours as i32,
    )
    .await;

    match created {
        Ok(c) => {
            onchain_watcher::hold_until(&db.pool, slot_id, client_id, expires_at).await;
            static_payment_response(c.id, &address, c.amount_sats, fee_sats, expires_at)
        }
        Err(CreateRequestError::NoAmountAvailable) => static_error(
            StatusCode::BAD_REQUEST,
            "ONCHAIN_AMOUNT_UNAVAILABLE",
            "On-chain payment isn't available for this lawyer right now (their fee is too small \
             for an on-chain payment, or too many payments to them are open). Please try \
             Lightning instead.",
        ),
        Err(CreateRequestError::Db(e)) => {
            eprintln!("Failed to store static on-chain request: {}", e);
            static_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "DB_ERROR",
                "Failed to store payment",
            )
        }
    }
}

fn static_payment_response(
    id: i32,
    address: &str,
    amount_sats: i64,
    fee_sats: i64,
    expires_at: chrono::DateTime<chrono::Utc>,
) -> HttpResponse {
    let uri = bip21(address, amount_sats);
    HttpResponse::Ok().json(json!({
        "id": id,
        "mode": "static",
        "address": address,
        "amount_sats": amount_sats,
        "amount_btc": btc_amount(amount_sats),
        // The lawyer's full fee, so the screen can show why the amount is a few sats under it.
        "fee_sats": fee_sats,
        "bip21": uri,
        "qr_svg": qr_svg(&uri),
        // Kept for older frontends that read it; static mode has no hosted checkout.
        "checkout_url": "",
        "message": "Send exactly this amount to the address shown.",
        "expires_at": expires_at,
    }))
}

/// /check-onchain-payment for a static-address row, from the database only: the watcher
/// keeps the row current, so polling never reaches Electrum.
async fn check_static_payment(db: &Database, payment: &BtcPayOnchainPayment) -> HttpResponse {
    let extra = sqlx::query(
        "SELECT p.expected_amount_sats, p.confirmations, lp.consultation_fee_sats \
         FROM btcpay_onchain_payments p \
         LEFT JOIN lawyer_profiles lp ON lp.user_id = p.lawyer_id WHERE p.id = $1",
    )
    .bind(payment.id)
    .fetch_one(&db.pool)
    .await;
    let (amount_sats, confirmations, fee_sats): (i64, i32, Option<i64>) = match extra {
        Ok(r) => (
            r.try_get::<Option<i64>, _>("expected_amount_sats")
                .ok()
                .flatten()
                .unwrap_or(0),
            r.try_get("confirmations").unwrap_or(0),
            r.try_get::<Option<i32>, _>("consultation_fee_sats")
                .ok()
                .flatten()
                .map(i64::from),
        ),
        Err(e) => {
            eprintln!("DB error reading static request: {}", e);
            return HttpResponse::InternalServerError().json(json!({"error": "Database error"}));
        }
    };

    let watch = payment.watch_status.as_deref().unwrap_or("awaiting");
    let now = chrono::Utc::now();
    // A cancelled request (the client backed out before paying) reads as expired to the modal.
    let expired = matches!(watch, "expired" | "cancelled")
        || (watch == "awaiting" && now > payment.expires_at);
    let (status, message) = match watch {
        "confirmed" => ("paid", "Payment confirmed!"),
        "seen" => ("confirming", "Transaction detected, confirming..."),
        _ if expired => ("expired", "Payment expired"),
        _ => ("waiting", "Waiting for your payment..."),
    };
    let uri = bip21(&payment.address, amount_sats);

    HttpResponse::Ok().json(json!({
        "payment_id": payment.id,
        "mode": "static",
        "address": payment.address,
        "amount_sats": amount_sats,
        "amount_btc": btc_amount(amount_sats),
        "fee_sats": fee_sats,
        "bip21": uri,
        // Only needed while the client still has to pay, e.g. after a reload.
        "qr_svg": if status == "waiting" { qr_svg(&uri) } else { String::new() },
        "amount_received_sats": payment.amount_received_sats,
        "platform_fee_sats": 0,
        "lawyer_amount_sats": payment.amount_received_sats,
        "paid": watch == "confirmed",
        "txid": payment.txid,
        "confirmations": confirmations,
        "status": status,
        "message": message,
        "expires_at": payment.expires_at,
        "expired": expired,
    }))
}

/// Build a BTCPay client for a lawyer's OWN store from their stored credentials.
///
/// On-chain booking invoices are now created directly on the lawyer's BTCPay instance
/// (URL + store ID + encrypted API key on the `users` row), so funds settle straight to
/// the lawyer — the platform never custodies or forwards them. This replaces the old
/// shared `config.btcpay_client()` for the on-chain flow.
///
/// Returns a ready-to-use client, or an `HttpResponse` the caller can return verbatim if
/// the lawyer hasn't configured on-chain payments or the key can't be decrypted.
pub(crate) async fn lawyer_btcpay_client(
    db: &Database,
    lawyer_id: i64,
) -> Result<BtcPayClient, HttpResponse> {
    let row = match sqlx::query(
        "SELECT lpm.btcpay_url, lpm.btcpay_store_id, lpm.btcpay_api_key_enc \
         FROM users u \
         LEFT JOIN lawyer_payment_methods lpm ON lpm.user_id = u.id \
         WHERE u.id = $1",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await
    {
        Ok(Some(r)) => r,
        Ok(None) => {
            return Err(HttpResponse::NotFound()
                .json(json!({"error": "Lawyer not found", "code": "NOT_FOUND"})));
        }
        Err(e) => {
            eprintln!("DB error loading BTCPay credentials: {}", e);
            return Err(HttpResponse::InternalServerError()
                .json(json!({"error": "Database error", "code": "DB_ERROR"})));
        }
    };

    let url: Option<String> = row.try_get("btcpay_url").ok().flatten();
    let store_id: Option<String> = row.try_get("btcpay_store_id").ok().flatten();
    let key_enc: Option<Vec<u8>> = row.try_get("btcpay_api_key_enc").ok().flatten();

    let (url, store_id, key_enc) = match (url, store_id, key_enc) {
        (Some(u), Some(s), Some(k))
            if !u.trim().is_empty() && !s.trim().is_empty() && !k.is_empty() =>
        {
            (u.trim().to_string(), s.trim().to_string(), k)
        }
        _ => {
            return Err(HttpResponse::BadRequest().json(json!({
                "error": "This lawyer hasn't set up on-chain payments yet (their BTCPay store isn't configured).",
                "code": "BTCPAY_NOT_CONFIGURED"
            })));
        }
    };

    if let Err(reason) = crate::services::btcpay::validate_public_http_url(&url).await {
        eprintln!(
            "Rejected lawyer BTCPay URL for lawyer {}: {}",
            lawyer_id, reason
        );
        return Err(HttpResponse::BadRequest().json(json!({
            "error": "This lawyer's BTCPay URL is not reachable or not allowed.",
            "code": "BTCPAY_URL_INVALID"
        })));
    }

    let enc_key = match encrypt::load_key() {
        Ok(k) => k,
        Err(e) => {
            eprintln!("BTCPay key load failed: {}", e);
            return Err(HttpResponse::InternalServerError().json(json!({
                "error": "Server is misconfigured for reading stored secrets.",
                "code": "CRYPTO_KEY_UNAVAILABLE"
            })));
        }
    };

    let api_key = match encrypt::decrypt_api_key(&enc_key, &key_enc) {
        Ok(k) => k,
        Err(e) => {
            eprintln!("BTCPay key decrypt failed: {}", e);
            return Err(HttpResponse::InternalServerError().json(json!({
                "error": "Could not read the lawyer's BTCPay credentials.",
                "code": "CRYPTO_DECRYPT_FAILED"
            })));
        }
    };

    Ok(BtcPayClient::new(url, api_key, store_id))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum OnchainMethod {
    Static,
    Store,
    Bolt12,
    Bridge,
}

/// The client's pick on the payment screen. Older clients send none and get the server's
/// ONCHAIN_PAYMENT_MODE, so this can deploy before the screen that sends it.
pub(crate) fn choose_method(
    requested: Option<&str>,
    onchain_static: bool,
) -> Result<OnchainMethod, ()> {
    match requested {
        None if onchain_static => Ok(OnchainMethod::Static),
        None => Ok(OnchainMethod::Store),
        Some("static") => Ok(OnchainMethod::Static),
        Some("xbtpay") => Ok(OnchainMethod::Store),
        Some("bolt12") => Ok(OnchainMethod::Bolt12),
        Some("bridge") => Ok(OnchainMethod::Bridge),
        Some(_) => Err(()),
    }
}

fn short_payment_json(
    payment: &BtcPayOnchainPayment,
    status: &OnchainStatus,
    received: i64,
    expired: bool,
) -> Value {
    let expired = expired || matches!(status.invoice_status.as_str(), "Expired" | "Invalid");
    let due = status.due_sats.unwrap_or(0);
    let uri = (!expired && due > 0).then(|| bip21(&payment.address, due));
    json!({
        "payment_id": payment.id,
        "address": payment.address,
        "amount_received_sats": received,
        "amount_due_sats": due,
        "paid": false,
        "txid": null,
        "paid_via": status.paid_via,
        "status": if expired { "expired" } else { "underpaid" },
        "bip21": uri,
        "qr_svg": uri.as_deref().map(qr_svg),
        "expires_at": payment.expires_at,
        "expired": expired,
    })
}

/// The screen's status once the fee has arrived. XBTPay's own invoice status is left out:
/// it can call the invoice expired while still waiting on the network fee it added (F12).
/// Only the booking's own expiry makes a payment late.
fn covered_payment_status(is_settled: bool, expired: bool) -> &'static str {
    if expired {
        "expired"
    } else if is_settled {
        "paid"
    } else {
        "confirming"
    }
}

/// The payment screen's status for a store invoice. Expiry wins: a payment arriving after it
/// is not matched to the booking.
pub(crate) fn store_status(invoice_status: &str, settled: bool, expired: bool) -> &'static str {
    if expired || matches!(invoice_status, "Expired" | "Invalid") {
        "expired"
    } else if settled || invoice_status == "Settled" {
        "paid"
    } else if invoice_status == "Processing" {
        "confirming"
    } else {
        "waiting"
    }
}

/// Which options the payment screen may offer for one lawyer: (XBTPay store, static address).
pub(crate) fn onchain_options(
    has_store: bool,
    xbtpay_configured: bool,
    has_address: bool,
    electrum_configured: bool,
) -> (bool, bool) {
    (
        has_store && xbtpay_configured,
        has_address && electrum_configured,
    )
}

/// The lawyer's store for on-chain invoices. With XBTPAY_URL set, every store is on the
/// platform's XBTPay whatever URL the lawyer once saved; without it, their own BTCPay.
pub(crate) async fn lawyer_store_client(
    db: &Database,
    config: &Config,
    lawyer_id: i64,
) -> Result<BtcPayClient, HttpResponse> {
    let Some(xbtpay_url) = &config.xbtpay_url else {
        return lawyer_btcpay_client(db, lawyer_id).await;
    };
    let row = sqlx::query(
        "SELECT btcpay_store_id, btcpay_api_key_enc FROM lawyer_payment_methods WHERE user_id = $1",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await
    .map_err(|e| {
        tracing::error!(error = %e, lawyer_id, "loading an XBTPay store failed");
        HttpResponse::InternalServerError()
            .json(json!({"error": "Database error", "code": "DB_ERROR", "details": null}))
    })?;
    let store_id = row
        .as_ref()
        .and_then(|r| {
            r.try_get::<Option<String>, _>("btcpay_store_id")
                .ok()
                .flatten()
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let key_enc = row
        .as_ref()
        .and_then(|r| {
            r.try_get::<Option<Vec<u8>>, _>("btcpay_api_key_enc")
                .ok()
                .flatten()
        })
        .filter(|k| !k.is_empty());
    let (Some(store_id), Some(key_enc)) = (store_id, key_enc) else {
        return Err(HttpResponse::BadRequest().json(json!({
            "error": "This lawyer hasn't connected an XBTPay store yet.",
            "code": "XBTPAY_NOT_CONFIGURED",
            "details": null
        })));
    };
    let crypto_failed = |e: String| {
        tracing::error!(error = %e, lawyer_id, "reading a stored XBTPay key failed");
        HttpResponse::InternalServerError().json(json!({
            "error": "Could not read the lawyer's XBTPay credentials.",
            "code": "CRYPTO_DECRYPT_FAILED",
            "details": null
        }))
    };
    let enc_key = encrypt::load_key().map_err(|e| crypto_failed(e.to_string()))?;
    let api_key =
        encrypt::decrypt_api_key(&enc_key, &key_enc).map_err(|e| crypto_failed(e.to_string()))?;
    // The operator set this URL, so the SSRF check meant for user-entered URLs doesn't apply.
    Ok(BtcPayClient::new(xbtpay_url.clone(), api_key, store_id).with_asset(StoreAsset::Xbt))
}

/// GET /onchain-options/{lawyer_id} — which on-chain options the payment screen may show for
/// this lawyer. Yes/no answers only, so nothing about the store or the address leaks.
#[get("/onchain-options/{lawyer_id}")]
pub async fn get_onchain_options(
    req: HttpRequest,
    db: web::Data<Database>,
    config: web::Data<Config>,
    bridge_cache: web::Data<crate::handlers::bridge::BridgeInfoCache>,
    path: web::Path<i64>,
) -> impl Responder {
    if let Err(e) = crate::auth::check_auth_bearer(&req) {
        return e.error_response();
    }
    if !crate::payments_gate::payments_enabled() {
        return HttpResponse::Ok()
            .json(json!({"xbtpay": false, "static": false, "bolt12": false, "bridge": false}));
    }
    let lawyer_id = path.into_inner();
    let row = match sqlx::query(
        "SELECT btcpay_store_id, btcpay_api_key_enc, onchain_address, bolt12_offer \
         FROM lawyer_payment_methods WHERE user_id = $1",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "loading on-chain options failed");
            return HttpResponse::InternalServerError()
                .json(json!({"error": "Database error", "code": "DB_ERROR", "details": null}));
        }
    };
    let has_text = |col: &str| {
        row.as_ref()
            .and_then(|r| r.try_get::<Option<String>, _>(col).ok().flatten())
            .is_some_and(|v| !v.trim().is_empty())
    };
    let has_key = row
        .as_ref()
        .and_then(|r| {
            r.try_get::<Option<Vec<u8>>, _>("btcpay_api_key_enc")
                .ok()
                .flatten()
        })
        .is_some_and(|k| !k.is_empty());
    let (xbtpay, static_address) = onchain_options(
        has_text("btcpay_store_id") && has_key,
        config.xbtpay_url.is_some(),
        has_text("onchain_address"),
        config.onchain.is_some(),
    );
    let bolt12 = config.ln_node.is_some() && has_text("bolt12_offer");
    let mut answer = json!({"xbtpay": xbtpay, "static": static_address, "bolt12": bolt12});
    let bridge =
        crate::handlers::bridge::bridge_options_json(&db, &bridge_cache, &config, lawyer_id).await;
    if let (Some(a), Value::Object(b)) = (answer.as_object_mut(), bridge) {
        a.extend(b);
    }
    HttpResponse::Ok().json(answer)
}

#[post("/generate-onchain-payment")]
pub async fn generate_onchain_payment(
    req: HttpRequest,
    db: web::Data<Database>,
    config: web::Data<Config>,
    ln_node: web::Data<Option<crate::services::ln_node::LnNodeClient>>,
    query: web::Json<serde_json::Value>,
) -> impl Responder {
    // PAYMENT_GATE
    if !crate::payments_gate::payments_enabled() {
        return crate::payments_gate::payments_disabled_response();
    }

    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;

    let lawyer_id = match query.get("lawyer_id").and_then(|v| v.as_i64()) {
        Some(id) if id > 0 => id,
        _ => return HttpResponse::BadRequest().json(json!({"error": "Invalid lawyer_id"})),
    };

    let method = match choose_method(
        query.get("method").and_then(|v| v.as_str()),
        config.onchain_static,
    ) {
        Ok(m) => m,
        Err(()) => {
            return HttpResponse::BadRequest().json(json!({
                "error": "Unknown on-chain payment method.",
                "code": "INVALID_METHOD",
                "details": null
            }))
        }
    };
    let slot_id = query
        .get("slot_id")
        .and_then(|v| v.as_i64())
        .filter(|id| *id > 0);
    if method == OnchainMethod::Static {
        let Some(onchain) = &config.onchain else {
            return HttpResponse::Conflict().json(json!({
                "error": "Paying a lawyer's Bitcoin address isn't available on this server.",
                "code": "ONCHAIN_UNAVAILABLE",
                "details": null
            }));
        };
        return generate_static_payment(&db, onchain, client_id, lawyer_id, slot_id).await;
    }
    if method == OnchainMethod::Bolt12 {
        let Some(client) = ln_node.get_ref().as_ref() else {
            return HttpResponse::Conflict().json(json!({
                "error": "Lightning offers are not enabled on this server.",
                "code": "BOLT12_OFF",
                "details": null
            }));
        };
        return crate::handlers::bolt12::generate_bolt12_payment(
            &db, client, client_id, lawyer_id, slot_id,
        )
        .await;
    }
    if method == OnchainMethod::Bridge {
        if !config.bridge_enabled {
            return HttpResponse::Conflict().json(json!({
                "error": crate::handlers::bridge::BRIDGE_HELD_MSG,
                "code": "BRIDGE_OFF",
                "details": null
            }));
        }
        return crate::handlers::bridge::generate_bridge_payment(
            &db, client_id, lawyer_id, slot_id,
        )
        .await;
    }

    // Verify lawyer exists and grab the consultation fee. On-chain readiness is no longer
    // gated on onchain_address (dormant) — it's the lawyer's BTCPay store config, checked
    // when we build the per-lawyer client below.
    let row = match sqlx::query(
        "SELECT u.id, lp.consultation_fee_sats FROM users u \
         LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id WHERE u.id = $1",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await
    {
        Ok(Some(r)) => r,
        Ok(None) => {
            return HttpResponse::NotFound()
                .json(json!({"error": "Lawyer not found", "code": "NOT_FOUND"}))
        }
        Err(e) => {
            eprintln!("DB error: {}", e);
            return HttpResponse::InternalServerError()
                .json(json!({"error": "Database error", "code": "DB_ERROR"}));
        }
    };

    let consultation_fee_sats: i32 = row.try_get("consultation_fee_sats").unwrap_or(1000);
    let return_url = query
        .get("return_url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    // Invoice is created on the LAWYER'S OWN store — funds go directly to them.
    let btcpay = match lawyer_store_client(&db, &config, lawyer_id).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };

    let (btcpay_invoice_id, address, checkout_link) = if btcpay.asset == StoreAsset::Xbt {
        match btcpay
            .create_xbt_invoice(consultation_fee_sats, return_url.as_deref())
            .await
        {
            Ok(inv) => (inv.invoice_id, inv.address, inv.checkout_link),
            Err(e) => {
                tracing::error!(code = e.code, message = %e.message, lawyer_id, "XBTPay invoice creation failed");
                let mut response = if e.code == "UPSTREAM_ERROR" {
                    HttpResponse::InternalServerError()
                } else {
                    HttpResponse::Conflict()
                };
                return response.json(json!({"error": e.message, "code": e.code, "details": null}));
            }
        }
    } else {
        // BTCPay creates invoice + returns address in one flow
        match btcpay
            .create_onchain_invoice(consultation_fee_sats, return_url.as_deref())
            .await
        {
            Ok((id, address, link)) => (id, Some(address), link),
            Err(e) => {
                eprintln!("❌ BTCPay invoice creation failed: {}", e);
                return HttpResponse::InternalServerError().json(json!({
                    "error": format!("Failed to create payment address: {}", e),
                    "code": "UPSTREAM_ERROR"
                }));
            }
        }
    };

    // Sweep F5: a store on the same wallet as the static route can hand out the static address,
    // and one payment would then count for both. Refuse that invoice; the client picks another way.
    if let Some(addr) = address.as_deref().filter(|a| !a.is_empty()) {
        match crate::services::onchain_watcher::address_used_by_static_route(
            &db.pool,
            lawyer_id as i32,
            addr,
        )
        .await
        {
            Ok(false) => {}
            Ok(true) => {
                tracing::warn!(
                    lawyer_id,
                    invoice = %btcpay_invoice_id,
                    "XBTPay gave the static route's address; the store shares the static wallet"
                );
                return HttpResponse::Conflict().json(json!({
                    "error": XBTPAY_SHARES_STATIC_WALLET_MSG,
                    "code": "XBTPAY_SHARES_STATIC_WALLET"
                }));
            }
            Err(e) => {
                tracing::error!(error = %e, lawyer_id, "static address check failed");
                return HttpResponse::InternalServerError()
                    .json(json!({"error": "Database error", "code": "DB_ERROR"}));
            }
        }
    }

    let expires_at = chrono::Utc::now() + chrono::Duration::hours(24);

    let payment_id = match create_btcpay_onchain_payment(
        &db.pool,
        lawyer_id as i32,
        client_id,
        btcpay_invoice_id.clone(),
        address.clone().unwrap_or_default(),
        expires_at,
        slot_id,
    )
    .await
    {
        Ok(id) => id,
        Err(e) => {
            eprintln!("❌ Failed to store payment: {}", e);
            return HttpResponse::InternalServerError().json(json!({
                "error": "Failed to store payment",
                "code": "DB_ERROR"
            }));
        }
    };
    crate::services::onchain_watcher::hold_until(&db.pool, slot_id, client_id, expires_at).await;

    // The client renders this straight into the modal. It was never sent — the response
    // carried no `qr_svg` at all — so `paymentData.qr_svg` was always undefined and the
    // on-chain QR silently rendered nothing.
    //
    // BIP21 rather than a bare address, matching the Lightning path: a wallet scanning this
    // gets the amount too, instead of the payer typing it and getting it wrong.
    let amount_btc = btc_amount(consultation_fee_sats as i64);
    let uri = address
        .as_ref()
        .map(|a| format!("bitcoin:{}?amount={}", a, amount_btc));
    let qr_svg = uri.as_deref().map(qr_svg);

    HttpResponse::Ok().json(json!({
        "id": payment_id,
        "mode": if btcpay.asset == StoreAsset::Xbt { "xbtpay" } else { "btcpay" },
        "address": address,
        "amount_sats": consultation_fee_sats,
        "amount_btc": amount_btc,
        "fee_sats": consultation_fee_sats,
        "bip21": uri,
        "qr_svg": qr_svg,
        "checkout_url": checkout_link,
        "message": "Complete your payment in the secure checkout.",
        "expires_at": expires_at,
    }))
}

#[get("/check-onchain-payment")]
pub async fn check_onchain_payment(
    req: HttpRequest,
    db: web::Data<Database>,
    config: web::Data<Config>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> impl Responder {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;

    let payment_id: i32 = match query.get("payment_id").and_then(|v| v.parse().ok()) {
        Some(id) => id,
        None => return HttpResponse::BadRequest().json(json!({"error": "Invalid payment_id"})),
    };

    let payment = match get_btcpay_onchain_payment(&db.pool, payment_id).await {
        Ok(Some(p)) => p,
        Ok(None) => return HttpResponse::NotFound().json(json!({"error": "Payment not found"})),
        Err(e) => {
            eprintln!("DB error: {}", e);
            return HttpResponse::InternalServerError().json(json!({"error": "Database error"}));
        }
    };

    // client_id is None only for rows created before this column existed (migration
    // 046) — those age out within their 24h expiry window, so denying rather than
    // guessing ownership is the safe default.
    if payment.client_id != Some(client_id) {
        return HttpResponse::Forbidden().json(json!({
            "error": "You are not the owner of this payment.",
            "code": "NOT_OWNER"
        }));
    }

    // Bridge rows: the bridge watcher keeps them current, so this is a database read. Answered
    // even with BRIDGE_ENABLED off, so a payment started before a switch-off still shows.
    if payment.bridge_hold_invoice.is_some() {
        return HttpResponse::Ok().json(crate::handlers::bridge::bridge_status_json(
            &payment,
            chrono::Utc::now(),
        ));
    }

    // Static-address rows are answered from the database whatever the current mode, so a
    // payment started before a switch back to btcpay still completes.
    if payment.watch_status.is_some() {
        return check_static_payment(&db, &payment).await;
    }

    // BOLT12 offer rows are answered directly from the database (paid via receipt submission).
    if payment.bolt12_invoice.is_some() {
        return HttpResponse::Ok().json(crate::handlers::bolt12::bolt12_status_json(
            &payment,
            chrono::Utc::now(),
        ));
    }

    let now = chrono::Utc::now();
    let expired = now > payment.expires_at;

    // The invoice lives on the LAWYER'S OWN store, so poll their instance (not the
    // platform's) using their stored credentials.
    let btcpay = match lawyer_store_client(&db, &config, payment.lawyer_id as i64).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };

    match btcpay
        .check_onchain_invoice(&payment.btcpay_invoice_id)
        .await
    {
        Ok(status) => {
            // A part payment books nothing and writes no txid: the txid is what lets
            // add_booked_slot book. The client is asked for the rest at the same address.
            if let (Some(received), false) = (status.amount_sats, status.covered) {
                return HttpResponse::Ok()
                    .json(short_payment_json(&payment, &status, received, expired));
            }

            if let (Some(txid), Some(amount_sats)) = (&status.txid, status.amount_sats) {
                let platform_fee = 0i64;
                let lawyer_amount = amount_sats;

                // Update DB if new info
                let is_settled = status.is_settled;

                // `payment` was fetched by get_btcpay_onchain_payment BEFORE the update
                // below, so this is the PRIOR paid state. Capture it now: this handler is
                // polled by the client, so firing the notification on `is_settled` alone
                // would add a row on every poll after settlement. Fire only on the
                // not-paid -> paid edge (create_notification_once backstops the race where
                // two concurrent polls both observe was_paid = false).
                let was_paid = payment.paid;

                let _ = update_btcpay_onchain_received(
                    &db.pool,
                    payment.id,
                    txid,
                    amount_sats,
                    platform_fee,
                    lawyer_amount,
                    is_settled,
                    status.paid_via,
                )
                .await;

                if !was_paid && is_settled && !expired {
                    // claims.sub is the CLIENT's npub here (the client polls this route),
                    // so unlike confirm_booking the lawyer's npub needs a lookup.
                    let lawyer_npub: Option<String> =
                        sqlx::query_scalar("SELECT npub FROM users WHERE id = $1")
                            .bind(payment.lawyer_id)
                            .fetch_optional(&db.pool)
                            .await
                            .unwrap_or(None);

                    let body = json!({
                        "lawyer_npub": lawyer_npub,
                        "amount_sats": amount_sats,
                        "txid": txid,
                    })
                    .to_string();

                    // Log-and-continue, NOT the main crate's rollback-on-failure contract:
                    // this handler reports payment status to a polling client and the
                    // payment has already settled on-chain. A failed notification insert
                    // must not turn a confirmed payment into a 500.
                    if let Err(e) = crate::services::notifications::create_notification_once(
                        &db.pool,
                        client_id as i32,
                        "onchain_success",
                        "Onchain payment success",
                        Some(&body),
                        payment.id as i64,
                    )
                    .await
                    {
                        eprintln!("failed to write onchain_success notification: {}", e);
                    }

                    // The lawyer's side of the same moment. A hire has no booking, so this is the
                    // only notice the lawyer gets; for a booking it adds the amount and txid that
                    // booking_created does not carry.
                    let lawyer_body = json!({
                        "client_npub": claims.sub,
                        "amount_sats": amount_sats,
                        "txid": txid,
                    })
                    .to_string();
                    if let Err(e) = crate::services::notifications::create_notification_once(
                        &db.pool,
                        payment.lawyer_id,
                        "payment_received",
                        "Payment received",
                        Some(&lawyer_body),
                        payment.id as i64,
                    )
                    .await
                    {
                        eprintln!("failed to write payment_received notification: {}", e);
                    }
                }

                let payment_status = covered_payment_status(is_settled, expired);

                return HttpResponse::Ok().json(json!({
                    "payment_id": payment.id,
                    "address": payment.address,
                    "amount_received_sats": amount_sats,
                    "platform_fee_sats": platform_fee,
                    "lawyer_amount_sats": lawyer_amount,
                    "paid": is_settled && !expired,
                    "txid": txid,
                    "paid_via": status.paid_via,
                    // Sweep F13: every transaction of a fee paid in more than one go.
                    "references": status.references.iter()
                        .map(|(txid, sats)| json!({"txid": txid, "amount_sats": sats}))
                        .collect::<Vec<_>>(),
                    "status": payment_status,
                    "message": if is_settled { "Payment confirmed!" } else { "Transaction detected, confirming..." },
                    "expires_at": payment.expires_at,
                    "expired": expired,
                }));
            }

            // No transaction yet
            let payment_status = store_status(&status.invoice_status, false, expired);

            HttpResponse::Ok().json(json!({
                "payment_id": payment.id,
                "address": payment.address,
                "amount_received_sats": null,
                "paid": false,
                "txid": null,
                "paid_via": null,
                "status": payment_status,
                "message": if expired {
                    "Payment expired".to_string()
                } else if payment.address.is_empty() {
                    "Waiting for payment...".to_string()
                } else {
                    format!("Waiting for payment to {}...", payment.address)
                },
                "expires_at": payment.expires_at,
                "expired": expired,
            }))
        }
        Err(e) => {
            eprintln!("❌ BTCPay status check failed: {}", e);
            HttpResponse::InternalServerError().json(json!({
                "error": format!("Failed to check payment: {}", e)
            }))
        }
    }
}

/// What the client sees when the lawyer's XBTPay handed out the static route's address (F5).
const XBTPAY_SHARES_STATIC_WALLET_MSG: &str =
    "This lawyer's XBTPay can't take this payment right now. Choose another way to pay.";

#[get("/user-onchain-payments")]
pub async fn get_user_onchain_payments(
    req: HttpRequest,
    db: web::Data<Database>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> impl Responder {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;

    let lawyer_id: i32 = match query.get("lawyer_id").and_then(|v| v.parse().ok()) {
        Some(id) => id,
        None => return HttpResponse::BadRequest().json(json!({"error": "Missing lawyer_id"})),
    };

    // Scoped to the caller's OWN payments to this lawyer — previously this returned the
    // lawyer's 5 most recent payments from ANY client (address/amount/txid included),
    // a cross-client leak. See migration 046_btcpay_onchain_client_binding.sql.
    // `limit` was read from the query string by the caller and ignored here — the modal asks
    // for 1000 and always received 5. Clamped rather than trusted: this is client input.
    let limit: i64 = query
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(5)
        .clamp(1, 1000);

    let payments = sqlx::query_as::<_, BtcPayOnchainPayment>(
        r#"
        SELECT id, lawyer_id, client_id,
               COALESCE(btcpay_invoice_id, '') AS btcpay_invoice_id, address, txid,
               amount_received_sats, platform_fee_sats, lawyer_amount_sats,
               paid, forwarded, created_at, paid_at, expires_at, watch_status
        FROM btcpay_onchain_payments
        WHERE lawyer_id = $1 AND client_id = $2
        ORDER BY created_at DESC
        LIMIT $3
        "#,
    )
    .bind(lawyer_id)
    .bind(client_id)
    .bind(limit)
    .fetch_all(&db.pool)
    .await;

    match payments {
        Ok(rows) => {
            let now = chrono::Utc::now();
            let response: Vec<serde_json::Value> = rows
                .into_iter()
                .map(|p| {
                    let expired = now > p.expires_at;
                    // Static rows are always forwarded = TRUE (nothing to forward), so their
                    // status comes from the watcher's state instead.
                    let status = if let Some(watch) = p.watch_status.as_deref() {
                        match watch {
                            "confirmed" => "paid",
                            "seen" => "confirming",
                            "awaiting" if !expired => "waiting",
                            _ => "expired",
                        }
                    } else if p.forwarded {
                        "forwarded"
                    } else if p.paid && !expired {
                        "paid"
                    } else if p.txid.is_some() && !expired {
                        "confirming"
                    } else if expired {
                        "expired"
                    } else {
                        "waiting"
                    };

                    json!({
                        "payment_id": p.id,
                        "address": p.address,
                        "amount_received_sats": p.amount_received_sats,
                        "platform_fee_sats": p.platform_fee_sats,
                        "lawyer_amount_sats": p.lawyer_amount_sats,
                        "paid": p.paid,
                        "txid": p.txid,
                        "status": status,
                        "expired": expired,
                        "expires_at": p.expires_at,
                    })
                })
                .collect();

            HttpResponse::Ok().json(response)
        }
        Err(e) => {
            eprintln!("DB error: {:?}", e);
            HttpResponse::InternalServerError().json(json!({"error": "Failed to fetch payments"}))
        }
    }
}

/// Save-time connectivity probe for a lawyer's BTCPay store, called from Profile → Wallet.
///
/// Takes the credentials the lawyer just typed (the API key is only available client-side
/// at entry time, since it's write-only once stored) and test-calls their BTCPay store.
/// Always responds 200 with `{ reachable: bool, reason? }` — like `/probe-lnurl`, it warns
/// non-blockingly so a save is never blocked by a probe failure.
#[post("/probe-btcpay")]
pub async fn probe_btcpay(
    req: HttpRequest,
    config: web::Data<Config>,
    body: web::Json<serde_json::Value>,
) -> impl Responder {
    if let Err(e) = crate::auth::check_auth_bearer(&req) {
        return e.error_response();
    }

    let url = body
        .get("btcpay_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let store_id = body
        .get("btcpay_store_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let api_key = body
        .get("btcpay_api_key")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if let Some(xbtpay_url) = &config.xbtpay_url {
        return probe_xbtpay_store(xbtpay_url, store_id, api_key).await;
    }

    if url.is_empty() || store_id.is_empty() || api_key.is_empty() {
        return HttpResponse::Ok().json(json!({
            "reachable": false,
            "reason": "BTCPay URL, store ID, and API key are all required."
        }));
    }
    if let Err(reason) = crate::services::btcpay::validate_public_http_url(&url).await {
        return HttpResponse::Ok().json(json!({ "reachable": false, "reason": reason }));
    }

    let client = BtcPayClient::new(url, api_key, store_id);
    match client.test_connection().await {
        Ok(()) => HttpResponse::Ok().json(json!({ "reachable": true })),
        Err(reason) => HttpResponse::Ok().json(json!({ "reachable": false, "reason": reason })),
    }
}

/// The Wallet page's check of a lawyer's XBTPay store: the key works, can do no more than
/// MoreInLaw needs, and the store takes XBT on-chain. Lightning is not asked about: clients pay
/// it to the lawyer's own BOLT12 offer. A submitted URL is ignored.
async fn probe_xbtpay_store(xbtpay_url: &str, store_id: String, api_key: String) -> HttpResponse {
    if store_id.is_empty() || api_key.is_empty() {
        return HttpResponse::Ok().json(json!({
            "reachable": false,
            "reason": "The XBTPay store ID and API key are both required.",
            "code": "XBTPAY_NOT_CONFIGURED"
        }));
    }
    let client =
        BtcPayClient::new(xbtpay_url.to_string(), api_key, store_id).with_asset(StoreAsset::Xbt);
    if let Err(reason) = client.test_connection().await {
        return HttpResponse::Ok().json(json!({
            "reachable": false, "reason": reason, "code": "XBTPAY_UNREACHABLE"
        }));
    }
    let checks = async {
        client.check_key_permissions().await?;
        client.store_payment_methods().await
    };
    match checks.await {
        Ok(methods) => HttpResponse::Ok().json(json!({
            "reachable": true, "onchain": methods.onchain
        })),
        Err(e) => HttpResponse::Ok().json(json!({
            "reachable": false, "reason": e.message, "code": e.code
        })),
    }
}

/// The history route for a `btcpay_onchain_payments` row. BOLT12 and bridge payments share
/// that table with on-chain ones, so the table alone would label them all "On-chain".
pub(crate) fn history_rail(
    paid_via: Option<&str>,
    bridge_status: Option<&str>,
    bolt12: bool,
    watched: bool,
) -> &'static str {
    match (paid_via, bridge_status) {
        (Some("bridge"), _) | (_, Some(_)) => "bridge",
        (Some("lightning"), _) => "bolt12",
        _ if bolt12 => "bolt12",
        // A row our own watcher follows is the lawyer's static address, not XBTPay (sweep C2).
        _ if watched => "static",
        _ => "onchain",
    }
}

/// A history row's status (sweep C2): a refund, once opened, says so; a refunded payment no
/// longer reads Paid. `pending`: money has arrived but not yet counted as paid.
pub(crate) fn history_status(paid: bool, refund_status: Option<&str>) -> &'static str {
    match refund_status {
        Some("settled") => "refunded",
        Some(s) if s != "cancelled" => "refund_owed",
        _ if paid => "paid",
        _ => "pending",
    }
}

/// `GET /lawyer-payments` — the CALLING LAWYER's latest payments that reached them (sweep F11).
///
/// The Gain tab used `/user-onchain-payments`, which is scoped to the caller as the CLIENT, and
/// called it without a token, so a paid lawyer always read "No payments yet." Scoped to
/// `claims.user_id` with no client-supplied id, like `/client-payments`.
#[get("/lawyer-payments")]
pub async fn get_lawyer_payments(req: HttpRequest, db: web::Data<Database>) -> impl Responder {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let lawyer_id = claims.user_id;
    match crate::services::lawyer_payments::received_payments(&db.pool, lawyer_id, 5).await {
        Ok(rows) => HttpResponse::Ok().json(rows),
        Err(e) => {
            tracing::error!(error = ?e, lawyer_id, "lawyer payment log read failed");
            HttpResponse::InternalServerError()
                .json(json!({"error": "Failed to load payment history"}))
        }
    }
}

/// `GET /client-payments` — every payment the CALLING CLIENT has made, both rails.
///
/// The Consultations page carried a "Payment History" section hardcoded to an empty array
/// with a TODO for an endpoint that was never built, so it could only ever say "None yet".
/// The data was there the whole time: `btcpay_onchain_payments` and `invoices` both carry
/// `client_id`, `lawyer_id`, an amount and timestamps.
///
/// Deliberately a new endpoint rather than relaxing `/user-onchain-payments`: that one is the
/// on-chain modal's poller, capped at 5 rows and scoped to one lawyer, and widening it would
/// change what the modal renders. This is also the only view that spans BOTH rails — an
/// on-chain-only history would silently omit every Lightning payment.
///
/// Scoped to `claims.user_id` with no client-supplied id anywhere, so there is no IDOR
/// surface — the same stance migration 046 established for the handler above after it was
/// found returning other clients' payments.
#[get("/client-payments")]
pub async fn get_client_payments(req: HttpRequest, db: web::Data<Database>) -> impl Responder {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;

    // `total_amount_sats` is `integer` where the on-chain column is `bigint`, so the cast is
    // what lets the two legs union at all. The lawyer's npub rides along so the page can name the
    // lawyer itself: it used to borrow names from the consultations it had loaded, and those are
    // now paged, so an older payment would have lost its lawyer's name.
    let rows = sqlx::query(
        r#"
        SELECT p.*, u.npub AS lawyer_npub
        FROM (
            SELECT 'onchain' AS rail, o.id, o.lawyer_id,
                   -- A bridge row's amount_received_sats is the lawyer's XBT; the client paid
                   -- the BTC hold amount, rounded up as the Pay screen shows it.
                   CASE WHEN o.bridge_status IS NOT NULL
                        THEN (COALESCE(o.bridge_incoming_msat, 0) + 999) / 1000
                        ELSE COALESCE(o.amount_received_sats, 0)
                   END AS amount_sats,
                   o.paid, o.created_at, o.paid_at, o.paid_via, o.bridge_status,
                   o.bolt12_invoice IS NOT NULL AS is_bolt12,
                   o.watch_status IS NOT NULL AS is_static,
                   (SELECT rr.status FROM refund_requests rr
                     WHERE rr.source_onchain_payment_id = o.id AND rr.status <> 'cancelled'
                     ORDER BY rr.created_at DESC LIMIT 1)::text AS refund_status
            FROM btcpay_onchain_payments o
            -- Sweep C2: attempts nothing reached are left out of the client's history.
            WHERE o.client_id = $1 AND (o.paid OR COALESCE(o.amount_received_sats, 0) > 0
                                        OR o.bridge_status = 'funded')
            UNION ALL
            SELECT 'lightning' AS rail, i.id, i.lawyer_id,
                   i.total_amount_sats::bigint AS amount_sats, i.paid, i.created_at, i.paid_at,
                   NULL::text, NULL::text, FALSE, FALSE,
                   (SELECT rr.status FROM refund_requests rr
                     WHERE rr.source_invoice_id = i.id AND rr.status <> 'cancelled'
                     ORDER BY rr.created_at DESC LIMIT 1)::text
            FROM invoices i
            WHERE i.client_id = $1 AND i.paid
        ) p
        LEFT JOIN users u ON u.id = p.lawyer_id
        ORDER BY p.created_at DESC
        LIMIT 200
        "#,
    )
    .bind(client_id)
    .fetch_all(&db.pool)
    .await;

    match rows {
        Ok(rows) => {
            let payments: Vec<serde_json::Value> = rows
                .into_iter()
                .map(|r| {
                    let paid: bool = r.get("paid");
                    let table: &str = r.get("rail");
                    let rail = if table == "onchain" {
                        history_rail(
                            r.get::<Option<&str>, _>("paid_via"),
                            r.get::<Option<&str>, _>("bridge_status"),
                            r.get::<bool, _>("is_bolt12"),
                            r.get::<bool, _>("is_static"),
                        )
                    } else {
                        table
                    };
                    let status = history_status(paid, r.get::<Option<&str>, _>("refund_status"));
                    json!({
                        "id": format!("{}-{}", table, r.get::<i32, _>("id")),
                        "rail": rail,
                        "lawyer_id": r.get::<i32, _>("lawyer_id"),
                        "lawyer_npub": r.get::<Option<String>, _>("lawyer_npub"),
                        "amount_sats": r.get::<i64, _>("amount_sats"),
                        "status": status,
                        "created_at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at"),
                        "paid_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("paid_at"),
                    })
                })
                .collect();
            HttpResponse::Ok().json(payments)
        }
        Err(e) => {
            eprintln!("DB error fetching client payments: {:?}", e);
            HttpResponse::InternalServerError()
                .json(json!({"error": "Failed to fetch payment history"}))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_rail_names_each_route() {
        assert_eq!(
            history_rail(Some("bridge"), Some("paid"), false, false),
            "bridge"
        );
        // Unpaid rows have no paid_via yet: a bridge quote has its status, a BOLT12 row its invoice.
        assert_eq!(history_rail(None, Some("quoted"), false, false), "bridge");
        assert_eq!(history_rail(None, None, true, false), "bolt12");
        assert_eq!(history_rail(Some("lightning"), None, true, false), "bolt12");
        assert_eq!(history_rail(Some("onchain"), None, false, false), "onchain");
        assert_eq!(history_rail(None, None, false, false), "onchain");
        // Sweep C2: the lawyer's own address is named apart from XBTPay.
        assert_eq!(history_rail(Some("onchain"), None, false, true), "static");
    }

    // Sweep C2: a refunded payment no longer reads Paid.
    #[test]
    fn history_status_follows_the_refund() {
        assert_eq!(history_status(true, None), "paid");
        assert_eq!(history_status(false, None), "pending");
        assert_eq!(history_status(true, Some("settled")), "refunded");
        assert_eq!(
            history_status(true, Some("needs_client_destination")),
            "refund_owed"
        );
        assert_eq!(history_status(false, Some("pending")), "refund_owed");
        assert_eq!(history_status(true, Some("cancelled")), "paid");
    }

    #[test]
    fn btc_amounts_are_exact() {
        assert_eq!(btc_amount(49_999), "0.00049999");
        assert_eq!(btc_amount(1), "0.00000001");
        assert_eq!(btc_amount(100_000_000), "1.00000000");
        assert_eq!(btc_amount(123_456_789), "1.23456789");
    }

    #[test]
    fn bip21_carries_the_exact_amount() {
        assert_eq!(
            bip21("bcrt1qexample", 49_999),
            "bitcoin:bcrt1qexample?amount=0.00049999"
        );
    }
}

#[cfg(test)]
mod xbtpay_choice_tests {
    use super::*;

    #[test]
    fn store_status_maps_each_state() {
        assert_eq!(store_status("New", false, false), "waiting");
        assert_eq!(store_status("Processing", false, false), "confirming");
        assert_eq!(store_status("Settled", true, false), "paid");
        assert_eq!(store_status("Processing", true, false), "paid");
        assert_eq!(store_status("Expired", false, false), "expired");
        assert_eq!(store_status("Invalid", false, false), "expired");
        assert_eq!(store_status("Settled", true, true), "expired");
    }

    #[test]
    fn store_status_lightning_settle_skips_processing() {
        assert_eq!(store_status("New", false, false), "waiting");
        assert_eq!(store_status("Settled", true, false), "paid");
    }

    #[test]
    fn method_choice_falls_back_to_mode_when_missing() {
        assert_eq!(choose_method(None, true), Ok(OnchainMethod::Static));
        assert_eq!(choose_method(None, false), Ok(OnchainMethod::Store));
        assert_eq!(
            choose_method(Some("static"), false),
            Ok(OnchainMethod::Static)
        );
        assert_eq!(
            choose_method(Some("xbtpay"), true),
            Ok(OnchainMethod::Store)
        );
        assert!(choose_method(Some("lightning"), true).is_err());
    }

    #[test]
    fn choose_method_accepts_bolt12() {
        assert_eq!(
            choose_method(Some("bolt12"), false),
            Ok(OnchainMethod::Bolt12)
        );
        assert_eq!(
            choose_method(Some("bolt12"), true),
            Ok(OnchainMethod::Bolt12)
        );
    }

    #[test]
    fn choose_method_accepts_bridge() {
        assert_eq!(
            choose_method(Some("bridge"), false),
            Ok(OnchainMethod::Bridge)
        );
        assert_eq!(
            choose_method(Some("bridge"), true),
            Ok(OnchainMethod::Bridge)
        );
    }

    #[test]
    fn options_reflect_store_and_address() {
        assert_eq!(onchain_options(true, true, true, true), (true, true));
        assert_eq!(onchain_options(false, true, true, true), (false, true));
        assert_eq!(onchain_options(true, false, true, true), (false, true));
        assert_eq!(onchain_options(true, true, false, true), (true, false));
        assert_eq!(onchain_options(true, true, true, false), (true, false));
    }

    fn store_row() -> BtcPayOnchainPayment {
        let now = chrono::Utc::now();
        BtcPayOnchainPayment {
            id: 5,
            lawyer_id: 7,
            client_id: Some(9),
            btcpay_invoice_id: "inv".into(),
            address: "xbt1qaddress".into(),
            txid: None,
            amount_received_sats: None,
            platform_fee_sats: None,
            lawyer_amount_sats: None,
            paid: false,
            forwarded: true,
            created_at: now,
            paid_at: None,
            expires_at: now + chrono::Duration::minutes(30),
            watch_status: None,
            expected_amount_sats: None,
            bolt12_invoice: None,
            payment_hash: None,
            receipt_preimage: None,
            slot_id: None,
            paid_via: None,
            bridge_hold_invoice: None,
            bridge_incoming_msat: None,
            bridge_outgoing_msat: None,
            bridge_spread: None,
            bridge_cltv_delta: None,
            bridge_status: None,
            settled_at: None,
        }
    }

    fn short(invoice_status: &str) -> OnchainStatus {
        OnchainStatus {
            invoice_status: invoice_status.into(),
            txid: Some("tx0".into()),
            amount_sats: Some(2_000),
            is_settled: false,
            covered: false,
            confirmed: true,
            due_sats: Some(1_000),
            paid_via: Some("onchain"),
            references: Vec::new(),
        }
    }

    #[test]
    fn short_payment_asks_for_the_rest_without_a_txid() {
        let v = short_payment_json(&store_row(), &short("New"), 2_000, false);
        assert_eq!(v["status"], "underpaid");
        assert_eq!(v["paid"], false);
        assert!(v["txid"].is_null());
        assert_eq!(v["amount_received_sats"], 2_000);
        assert_eq!(v["amount_due_sats"], 1_000);
        assert_eq!(v["bip21"], "bitcoin:xbt1qaddress?amount=0.00001000");
        assert!(v["qr_svg"].as_str().unwrap().contains("<svg"));
    }

    #[test]
    fn short_payment_on_an_expired_invoice_reports_what_arrived() {
        let v = short_payment_json(&store_row(), &short("Expired"), 2_000, false);
        assert_eq!(v["status"], "expired");
        assert_eq!(v["expired"], true);
        assert_eq!(v["amount_received_sats"], 2_000);
        assert!(v["bip21"].is_null());
        assert!(v["txid"].is_null());
    }

    #[test]
    fn a_covered_payment_ignores_xbtpay_expiring_its_invoice() {
        assert_eq!(covered_payment_status(false, false), "confirming");
        assert_eq!(covered_payment_status(true, false), "paid");
        assert_eq!(covered_payment_status(true, true), "expired");
    }
}
