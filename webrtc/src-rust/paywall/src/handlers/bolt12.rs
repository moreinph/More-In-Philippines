//! Checks a lawyer's reusable Lightning offer and handles offer-based consultation payments.
//! If these endpoints fail, a lawyer cannot verify their offer or a client cannot confirm payment.
//! This runs when a lawyer tests or saves an offer in Profile Wallet, or when a client pays
//! an offer and submits their receipt.

use std::time::Instant;

use actix_web::{http::StatusCode, post, web, HttpRequest, HttpResponse, Responder, ResponseError};
use serde_json::{json, Value};
use sqlx::{Pool, Postgres, Row};

use crate::database::Database;
use crate::handlers::btcpay_onchain::qr_svg;
use crate::services::btcpay::{get_btcpay_onchain_payment, mark_bolt12_paid, BtcPayOnchainPayment};
use crate::services::ln_node::{
    check_invoice, normalize_preimage, offer_problem, preimage_matches, Bolt12Error, DecodedOffer,
    LnNodeClient,
};

const EMPTY_OFFER_MSG: &str =
    "This offer isn't valid. Copy it again with your dashboard's copy button.";
const CLIENT_UNREACHABLE_MSG: &str =
    "The lawyer's node didn't answer. Try another way to pay, or try again later.";
const RECEIPT_FORMAT_MSG: &str =
    "A receipt is 64 characters, 0–9 and a–f. Copy it with your wallet's copy button.";
const RECEIPT_MISMATCH_MSG: &str =
    "This receipt doesn't match the invoice. Copy it again from your wallet's Proof of payment.";

fn shorten_node_id(id: &str) -> String {
    if id.len() > 12 {
        format!("{}…{}", &id[..8], &id[id.len() - 4..])
    } else {
        id.to_string()
    }
}

/// Formats the Wallet tab's probe response for both success and expected offer/node failures.
pub(crate) fn probe_answer(result: Result<(DecodedOffer, u128), Bolt12Error>) -> Value {
    match result {
        Ok((decoded, millis)) => {
            let node_id = decoded.issuer_id_hex.as_deref().map(shorten_node_id);
            json!({
                "ok": true,
                "description": decoded.description,
                "any_amount": decoded.amount_msat == 0,
                "node_id": node_id,
                "millis": millis as u64,
            })
        }
        Err(err) => json!({
            "ok": false,
            "code": err.code,
            "reason": err.message,
        }),
    }
}

/// Verifies a lawyer's Lightning offer by decoding it and fetching a throwaway 1-sat test invoice.
/// If this fails, the Wallet tab shows why the offer or node cannot be reached. This runs when
/// the lawyer clicks Test offer or saves a new offer in Profile Wallet.
#[post("/probe-bolt12-offer")]
pub async fn probe_bolt12_offer(
    req: HttpRequest,
    ln_node: web::Data<Option<LnNodeClient>>,
    body: web::Json<Value>,
) -> impl Responder {
    if let Err(e) = crate::auth::check_auth_bearer(&req) {
        return e.error_response();
    }
    if !crate::payments_gate::payments_enabled() {
        return crate::payments_gate::payments_disabled_response();
    }

    let Some(client) = ln_node.get_ref().as_ref() else {
        return HttpResponse::ServiceUnavailable().json(json!({
            "error": "Lightning offers are not enabled on this server.",
            "code": "BOLT12_OFF",
            "details": null,
        }));
    };

    let offer = body
        .get("offer")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if offer.is_empty() {
        return HttpResponse::Ok().json(probe_answer(Err(Bolt12Error {
            code: "BOLT12_INVALID_OFFER",
            message: EMPTY_OFFER_MSG.to_string(),
        })));
    }

    let decoded = match client.decode_offer(offer).await {
        Ok(d) => d,
        Err(err) => return HttpResponse::Ok().json(probe_answer(Err(err))),
    };

    if let Some(problem) = offer_problem(&decoded, offer) {
        return HttpResponse::Ok().json(probe_answer(Err(problem)));
    }

    // Fetch a 1-sat invoice (1,000 msat) and leave it unpaid to expire.
    // This proves the lawyer's node is reachable and rejects non-canonical offers that decode accepts.
    let started = Instant::now();
    let inv = match client
        .fetch_invoice(offer, 1_000, "MoreInLaw offer test")
        .await
    {
        Ok(inv) => inv,
        Err(err) => return HttpResponse::Ok().json(probe_answer(Err(err))),
    };
    let millis = started.elapsed().as_millis();

    if let Err(err) = check_invoice(&inv, 1) {
        return HttpResponse::Ok().json(probe_answer(Err(err)));
    }

    HttpResponse::Ok().json(probe_answer(Ok((decoded, millis))))
}

/// Fetches a fresh BOLT12 invoice for a booking from the lawyer's saved offer and stores the row.
/// If the lawyer's node is offline or returns a bad invoice, returns 409 so the booking hold is
/// released. This runs when a client picks Lightning offer and starts payment.
pub async fn generate_bolt12_payment(
    db: &Database,
    ln: &LnNodeClient,
    client_id: i64,
    lawyer_id: i64,
    slot_id: Option<i64>,
) -> HttpResponse {
    let row = match sqlx::query(
        "SELECT u.id, lp.consultation_fee_sats, lpm.bolt12_offer \
         FROM users u \
         LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id \
         LEFT JOIN lawyer_payment_methods lpm ON lpm.user_id = u.id \
         WHERE u.id = $1",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await
    {
        Ok(Some(r)) => r,
        Ok(None) => {
            return HttpResponse::NotFound().json(json!({
                "error": "Lawyer not found",
                "code": "NOT_FOUND",
                "details": null
            }))
        }
        Err(e) => {
            tracing::error!(error = %e, lawyer_id, "loading lawyer bolt12 offer failed");
            return HttpResponse::InternalServerError().json(json!({
                "error": "Database error",
                "code": "DB_ERROR",
                "details": null
            }));
        }
    };

    let fee_sats: i64 = row
        .try_get::<Option<i64>, _>("consultation_fee_sats")
        .ok()
        .flatten()
        .or_else(|| {
            row.try_get::<Option<i32>, _>("consultation_fee_sats")
                .ok()
                .flatten()
                .map(i64::from)
        })
        .unwrap_or(1000);
    if fee_sats <= 0 {
        return HttpResponse::Conflict().json(json!({
            "error": "Lawyer consultation fee must be positive.",
            "code": "INVALID_FEE",
            "details": null
        }));
    }

    let offer = row
        .try_get::<Option<String>, _>("bolt12_offer")
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let Some(offer) = offer else {
        return HttpResponse::Conflict().json(json!({
            "error": "This lawyer hasn't added a Lightning offer yet.",
            "code": "BOLT12_NOT_CONFIGURED",
            "details": null
        }));
    };

    let payer_note = match slot_id {
        Some(id) => format!("MoreInLaw booking {id}"),
        None => "MoreInLaw booking".to_string(),
    };
    let amount_msat = (fee_sats as u64).saturating_mul(1_000);

    let inv = match ln.fetch_invoice(&offer, amount_msat, &payer_note).await {
        Ok(inv) => inv,
        Err(err) => {
            let msg = if err.code == "BOLT12_LAWYER_UNREACHABLE" {
                CLIENT_UNREACHABLE_MSG.to_string()
            } else {
                err.message
            };
            return HttpResponse::Conflict().json(json!({
                "error": msg,
                "code": err.code,
                "details": null
            }));
        }
    };

    if let Err(err) = check_invoice(&inv, fee_sats) {
        return HttpResponse::Conflict().json(json!({
            "error": err.message,
            "code": err.code,
            "details": null
        }));
    }

    let expires_ts = inv
        .created_at
        .saturating_add(i64::from(inv.relative_expiry));
    let expires_at = chrono::DateTime::from_timestamp(expires_ts, 0)
        .unwrap_or_else(|| chrono::Utc::now() + chrono::Duration::hours(1));

    // `forwarded = TRUE`: client pays the lawyer's own node directly, nothing for platform to forward.
    let inserted = sqlx::query(
        r#"
        INSERT INTO btcpay_onchain_payments
        (lawyer_id, client_id, btcpay_invoice_id, address, expected_amount_sats,
         bolt12_invoice, payment_hash, paid, forwarded, created_at, expires_at)
        VALUES ($1, $2, NULL, '', $3, $4, $5, FALSE, TRUE, CURRENT_TIMESTAMP, $6)
        RETURNING id
        "#,
    )
    .bind(lawyer_id as i32)
    .bind(client_id)
    .bind(fee_sats)
    .bind(&inv.bolt12)
    .bind(&inv.payment_hash_hex)
    .bind(expires_at)
    .fetch_one(&db.pool)
    .await;

    let id: i32 = match inserted {
        Ok(r) => r.get("id"),
        Err(e) => {
            tracing::error!(error = %e, lawyer_id, client_id, "inserting bolt12 payment failed");
            return HttpResponse::InternalServerError().json(json!({
                "error": "Database error",
                "code": "DB_ERROR",
                "details": null
            }));
        }
    };
    let hold = crate::services::onchain_watcher::offer_hold_until(expires_at);
    crate::services::onchain_watcher::hold_until(&db.pool, slot_id, client_id, hold).await;

    HttpResponse::Ok().json(json!({
        "id": id,
        "mode": "bolt12",
        "invoice": inv.bolt12,
        "qr_svg": qr_svg(&inv.bolt12.to_uppercase()),
        "amount_sats": fee_sats,
        "payment_hash": inv.payment_hash_hex,
        "expires_at": expires_at,
    }))
}

/// Formats a stored BOLT12 payment row for `/check-onchain-payment` polling and modal resume.
pub fn bolt12_status_json(p: &BtcPayOnchainPayment, now: chrono::DateTime<chrono::Utc>) -> Value {
    let expired = !p.paid && now > p.expires_at;
    let status = if p.paid {
        "settled"
    } else if expired {
        "expired"
    } else {
        "waiting"
    };
    let invoice = p.bolt12_invoice.as_deref().unwrap_or("");
    let amount_sats = p
        .amount_received_sats
        .or(p.expected_amount_sats)
        .unwrap_or(0);
    let txid = if p.paid {
        p.txid.as_deref().or(p.payment_hash.as_deref())
    } else {
        None
    };
    let paid_via = if p.paid { Some("lightning") } else { None };

    json!({
        "payment_id": p.id,
        "mode": "bolt12",
        "invoice": invoice,
        "qr_svg": qr_svg(&invoice.to_uppercase()),
        "amount_sats": amount_sats,
        "payment_hash": p.payment_hash,
        "paid": p.paid,
        "txid": txid,
        "paid_via": paid_via,
        "amount_received_sats": p.amount_received_sats,
        "status": status,
        "expired": expired,
        "expires_at": p.expires_at,
    })
}

/// Validates a client's BOLT12 payment preimage against the stored payment hash, marks the row
/// paid on match, and writes client + lawyer notifications once on the unpaid -> paid transition.
pub async fn apply_bolt12_receipt(
    pool: &Pool<Postgres>,
    client_id: i64,
    client_npub: &str,
    payment_id: i32,
    raw_preimage: &str,
) -> (StatusCode, Value) {
    let payment = match get_btcpay_onchain_payment(pool, payment_id).await {
        Ok(Some(p)) => p,
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                json!({
                    "error": "Payment not found.",
                    "code": "NOT_FOUND",
                    "details": null
                }),
            )
        }
        Err(e) => {
            tracing::error!(error = %e, payment_id, "loading payment for bolt12 receipt failed");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({
                    "error": "Database error",
                    "code": "DB_ERROR",
                    "details": null
                }),
            );
        }
    };

    if payment.client_id != Some(client_id) {
        return (
            StatusCode::FORBIDDEN,
            json!({
                "error": "You are not the owner of this payment.",
                "code": "NOT_OWNER",
                "details": null
            }),
        );
    }

    let (Some(_invoice), Some(payment_hash)) = (
        payment.bolt12_invoice.as_deref(),
        payment.payment_hash.as_deref(),
    ) else {
        return (
            StatusCode::BAD_REQUEST,
            json!({
                "error": "This payment is not a Lightning offer payment.",
                "code": "NOT_BOLT12",
                "details": null
            }),
        );
    };

    let Some(preimage_hex) = normalize_preimage(raw_preimage) else {
        return (
            StatusCode::BAD_REQUEST,
            json!({
                "error": RECEIPT_FORMAT_MSG,
                "code": "BOLT12_RECEIPT_FORMAT",
                "details": null
            }),
        );
    };

    if !preimage_matches(&preimage_hex, payment_hash) {
        return (
            StatusCode::BAD_REQUEST,
            json!({
                "error": RECEIPT_MISMATCH_MSG,
                "code": "BOLT12_RECEIPT_MISMATCH",
                "details": null
            }),
        );
    }

    let amount_sats = payment
        .amount_received_sats
        .or(payment.expected_amount_sats)
        .unwrap_or(0);

    // Accepted even after expires_at: a matching preimage cryptographically proves payment.
    let newly_paid = match mark_bolt12_paid(pool, payment.id, &preimage_hex, amount_sats).await {
        Ok(changed) => changed,
        Err(e) => {
            tracing::error!(error = %e, payment_id = payment.id, "marking bolt12 payment paid failed");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({
                    "error": "Database error",
                    "code": "DB_ERROR",
                    "details": null
                }),
            );
        }
    };

    if newly_paid {
        let lawyer_npub: Option<String> =
            sqlx::query_scalar("SELECT npub FROM users WHERE id = $1")
                .bind(payment.lawyer_id)
                .fetch_optional(pool)
                .await
                .unwrap_or(None);

        let client_body = json!({
            "lawyer_npub": lawyer_npub,
            "amount_sats": amount_sats,
            "txid": payment_hash,
            "method": "bolt12",
        })
        .to_string();
        if let Err(e) = crate::services::notifications::create_notification_once(
            pool,
            client_id as i32,
            "onchain_success",
            "Onchain payment success",
            Some(&client_body),
            payment.id as i64,
        )
        .await
        {
            tracing::warn!(error = %e, payment_id = payment.id, "failed to write onchain_success notification");
        }

        let lawyer_body = json!({
            "client_npub": client_npub,
            "amount_sats": amount_sats,
            "txid": payment_hash,
            "method": "bolt12",
        })
        .to_string();
        if let Err(e) = crate::services::notifications::create_notification_once(
            pool,
            payment.lawyer_id,
            "payment_received",
            "Payment received",
            Some(&lawyer_body),
            payment.id as i64,
        )
        .await
        {
            tracing::warn!(error = %e, payment_id = payment.id, "failed to write payment_received notification");
        }
    }

    (
        StatusCode::OK,
        json!({
            "paid": true,
            "payment_hash": payment_hash,
            "amount_sats": amount_sats,
        }),
    )
}

/// Accepts a client's payment receipt (preimage) for a Lightning offer booking and marks it paid.
/// If this fails, the client sees why their receipt was not accepted and the booking stays unpaid.
/// This runs when the client clicks Check receipt after paying a Lightning invoice.
#[post("/submit-bolt12-receipt")]
pub async fn submit_bolt12_receipt(
    req: HttpRequest,
    db: web::Data<Database>,
    body: web::Json<Value>,
) -> impl Responder {
    if !crate::payments_gate::payments_enabled() {
        return crate::payments_gate::payments_disabled_response();
    }
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let client_id = claims.user_id as i64;

    let Some(payment_id) = body
        .get("payment_id")
        .and_then(|v| v.as_i64())
        .and_then(|id| i32::try_from(id).ok())
        .filter(|id| *id > 0)
    else {
        return HttpResponse::BadRequest().json(json!({
            "error": "Invalid payment_id",
            "code": "INVALID_INPUT",
            "details": null
        }));
    };

    let preimage = body.get("preimage").and_then(|v| v.as_str()).unwrap_or("");
    let (status, payload) =
        apply_bolt12_receipt(&db.pool, client_id, &claims.sub, payment_id, preimage).await;
    HttpResponse::build(status).json(payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::ln_node::{Bolt12Error, DecodedOffer};

    #[test]
    fn probe_answer_ok_shape() {
        let node_id = format!("032a5a40{}6a22", "ab".repeat(27));
        assert_eq!(node_id.len(), 66);
        let offer = DecodedOffer {
            kind: "offer".to_string(),
            for_this_chain: true,
            offer_id_hex: "11".repeat(32),
            canonical: "lno1abc".to_string(),
            description: "MoreInLaw consultations".to_string(),
            amount_msat: 0,
            issuer_id_hex: Some(node_id),
        };
        let ans = probe_answer(Ok((offer, 1120)));
        assert_eq!(ans["ok"], true);
        assert_eq!(ans["description"], "MoreInLaw consultations");
        assert_eq!(ans["any_amount"], true);
        assert_eq!(ans["node_id"], "032a5a40…6a22");
        assert_eq!(ans["millis"], 1120);
    }

    #[test]
    fn probe_answer_error_shape() {
        let err = Bolt12Error {
            code: "BOLT12_FIXED_AMOUNT",
            message:
                "Make the offer for any amount. MoreInLaw asks for your consultation fee each time."
                    .to_string(),
        };
        let ans = probe_answer(Err(err));
        assert_eq!(ans["ok"], false);
        assert_eq!(ans["code"], "BOLT12_FIXED_AMOUNT");
        assert_eq!(
            ans["reason"],
            "Make the offer for any amount. MoreInLaw asks for your consultation fee each time."
        );
    }

    fn sample_bolt12_row(
        paid: bool,
        txid: Option<&str>,
        expires_at: chrono::DateTime<chrono::Utc>,
    ) -> crate::services::btcpay::BtcPayOnchainPayment {
        let now = chrono::Utc::now();
        crate::services::btcpay::BtcPayOnchainPayment {
            id: 42,
            lawyer_id: 7,
            client_id: Some(9),
            btcpay_invoice_id: String::new(),
            address: String::new(),
            txid: txid.map(str::to_string),
            amount_received_sats: if paid { Some(50_000) } else { None },
            platform_fee_sats: if paid { Some(0) } else { None },
            lawyer_amount_sats: if paid { Some(50_000) } else { None },
            paid,
            forwarded: true,
            created_at: now,
            paid_at: if paid { Some(now) } else { None },
            expires_at,
            watch_status: None,
            expected_amount_sats: Some(50_000),
            bolt12_invoice: Some("lni1exampleinvoice".to_string()),
            payment_hash: Some("aa".repeat(32)),
            receipt_preimage: if paid { Some("bb".repeat(32)) } else { None },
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

    #[test]
    fn bolt12_status_waiting_then_settled() {
        let now = chrono::Utc::now();
        let future = now + chrono::Duration::hours(1);
        let hash = "aa".repeat(32);

        let waiting_row = sample_bolt12_row(false, None, future);
        let waiting = bolt12_status_json(&waiting_row, now);
        assert_eq!(waiting["mode"], "bolt12");
        assert_eq!(waiting["status"], "waiting");
        assert_eq!(waiting["paid"], false);
        assert_eq!(waiting["expired"], false);
        assert!(waiting["txid"].is_null());
        assert!(waiting["paid_via"].is_null());
        assert_eq!(waiting["amount_sats"], 50_000);

        let settled_row = sample_bolt12_row(true, Some(&hash), future);
        let settled = bolt12_status_json(&settled_row, now);
        assert_eq!(settled["status"], "settled");
        assert_eq!(settled["paid"], true);
        assert_eq!(settled["expired"], false);
        assert_eq!(settled["txid"], hash);
        assert_eq!(settled["paid_via"], "lightning");
        assert_eq!(settled["amount_received_sats"], 50_000);
    }

    #[test]
    fn bolt12_status_expired_only_when_unpaid() {
        let now = chrono::Utc::now();
        let past = now - chrono::Duration::minutes(5);
        let hash = "aa".repeat(32);

        let unpaid_expired = bolt12_status_json(&sample_bolt12_row(false, None, past), now);
        assert_eq!(unpaid_expired["status"], "expired");
        assert_eq!(unpaid_expired["expired"], true);

        let paid_after_expiry =
            bolt12_status_json(&sample_bolt12_row(true, Some(&hash), past), now);
        assert_eq!(paid_after_expiry["status"], "settled");
        assert_eq!(paid_after_expiry["expired"], false);
    }
}
