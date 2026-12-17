//! The steps of a refund for a payment made on-chain or over XBTPay Lightning: the client
//! pastes where the money should go, the lawyer is told, sends it from their own wallet and
//! says so, which closes the refund. MoreInLaw never holds or checks the money. This runs when
//! a client saves a refund address or invoice, when a lawyer presses "I have paid this refund",
//! and when either opens a cancelled booking. A user would report a refund that will not accept
//! their address, a paid button that does nothing or says the refund cannot be marked, or a
//! refund the other side was never told about.

use actix_web::http::StatusCode;
use actix_web::{web, HttpResponse};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use tracing::error;

use crate::components::errors::ApiError;
use crate::components::services::notifications::{
    create_notification, CreateNotificationParams, NotifType,
};
use crate::components::structs::auth::Claims;

/// Long enough for any address or BOLT11 invoice; short enough that the column cannot be
/// used as free storage.
const MAX_DESTINATION_CHARS: usize = 512;

/// Trims the pasted destination. It is stored as typed and never parsed, so the only
/// refusals are an empty paste, an absurd length, and whitespace inside it, which a wallet
/// would reject anyway.
pub(crate) fn clean_destination(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_DESTINATION_CHARS
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err("INVALID_DESTINATION");
    }
    Ok(trimmed.to_string())
}

/// Whether a pasted destination's own checksum holds (sweep F14): any bech32 or bech32m string
/// (addresses and Lightning invoices, whatever their prefix, so XBT's work too) or a base58check
/// address. A copy that gained, lost or changed a character fails here instead of in the
/// lawyer's wallet. The prefix and amount are not judged: the lawyer's wallet does that.
pub(crate) fn destination_checks_out(destination: &str) -> bool {
    use bitcoin::bech32::primitives::decode::CheckedHrpstring;
    use bitcoin::bech32::{Bech32, Bech32m};

    CheckedHrpstring::new::<Bech32>(destination).is_ok()
        || CheckedHrpstring::new::<Bech32m>(destination).is_ok()
        || bitcoin::base58::decode_check(destination).is_ok()
}

/// The status a refund moves to when the client supplies a destination, or `None` when the
/// destination is locked: once the lawyer has said it was sent the money went to the old one.
pub(crate) fn status_after_destination(status: &str) -> Option<&'static str> {
    // settled (and the retired marked_paid / confirming) fall through to None: the lawyer has
    // already sent the money to the old destination.
    match status {
        "needs_client_destination" | "pending" => Some("pending"),
        // The original payment is still confirming; keep waiting, destination in hand.
        "awaiting_original_confirmation" => Some("awaiting_original_confirmation"),
        _ => None,
    }
}

/// Whether the lawyer may say "sent" now: only once the client has said where to send it and
/// the original payment is confirmed. A sent refund is closed, so a second press is refused.
pub(crate) fn can_mark_paid(status: &str, destination: Option<&str>) -> bool {
    status == "pending" && destination.is_some()
}

/// What every route answers with: the refund as it now stands.
#[derive(Debug, Serialize)]
pub struct RefundSummary {
    pub id: i64,
    pub slot_id: i64,
    pub status: String,
    pub original_rail: String,
    pub amount_sats: i64,
    pub refund_destination: Option<String>,
    pub settled_at: Option<DateTime<Utc>>,
    pub destination_given_at: Option<DateTime<Utc>>,
    pub marked_paid_at: Option<DateTime<Utc>>,
    pub refund_txid: Option<String>,
    /// What actually arrived, whatever the amount; the screens show it when it is short.
    pub refund_received_sats: Option<i64>,
    pub refund_confirmations: i32,
    /// Written by the paywall when it first sees the payment, since only it knows its setting.
    pub refund_confirmations_required: Option<i32>,
    /// True when the lawyer pays this refund by hand and says so here; false for the old
    /// Lightning rail, which is paid through the paywall's minted invoice. Both can carry
    /// `original_rail = lightning`, so the rail alone does not tell them apart.
    pub relayed: bool,
}

struct RefundRow {
    id: i64,
    slot_id: i64,
    client_id: Option<i64>,
    lawyer_id: Option<i64>,
    amount_sats: i64,
    status: String,
    source_invoice_id: Option<i32>,
    refund_destination: Option<String>,
}

#[derive(Clone, Copy)]
enum Party {
    Client,
    Lawyer,
}

/// Loads the refund for one of its two parties, locked for the rest of the transaction.
/// "Not yours" is a 403 rather than a 404 so the client UI can tell a stale id from a
/// wrong account. The LNURL rail (an `invoices` payment) is refunded through the paywall's
/// `/refund/{id}/mint` flow and never through these routes.
async fn load_for(
    conn: &mut PgConnection,
    refund_id: i64,
    party: Party,
    user_id: i64,
) -> Result<RefundRow, ApiError> {
    let row = sqlx::query_as!(
        RefundRow,
        "SELECT id, slot_id, client_id, lawyer_id, amount_sats, status, source_invoice_id,
                refund_destination
           FROM refund_requests WHERE id = $1 FOR UPDATE",
        refund_id
    )
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(|| ApiError::NotFound("Refund not found".to_string()))?;

    let owner = match party {
        Party::Client => row.client_id,
        Party::Lawyer => row.lawyer_id,
    };
    if owner != Some(user_id) {
        return Err(ApiError::Forbidden("This refund is not yours".to_string()));
    }
    if row.source_invoice_id.is_some() {
        return Err(ApiError::Coded {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "REFUND_WRONG_RAIL",
            message: "This refund is paid through a Lightning refund invoice, not marked by hand"
                .to_string(),
        });
    }
    Ok(row)
}

/// Writes the notification inside the caller's transaction, so the other side is told
/// exactly when the change commits. A missing recipient (a deleted account) is logged and
/// skipped: the refund record still has to change.
async fn tell(
    conn: &mut PgConnection,
    recipient: Option<i64>,
    notif_type: NotifType,
    body: &serde_json::Value,
    reference_id: i64,
) -> Result<(), ApiError> {
    let Some(recipient) = recipient else {
        error!(
            reference_id,
            kind = notif_type.as_str(),
            "refund notification has no recipient"
        );
        return Ok(());
    };
    let body = body.to_string();
    create_notification(
        &mut *conn,
        CreateNotificationParams {
            recipient_user_id: recipient as i32,
            notif_type,
            body: Some(&body),
            reference_id: Some(reference_id),
        },
    )
    .await?;
    Ok(())
}

async fn summary(conn: &mut PgConnection, refund_id: i64) -> Result<RefundSummary, ApiError> {
    Ok(sqlx::query_as!(
        RefundSummary,
        r#"SELECT id, slot_id, status, original_rail, amount_sats, refund_destination,
                  settled_at, destination_given_at, marked_paid_at, refund_txid,
                  refund_received_sats, refund_confirmations, refund_confirmations_required,
                  (source_onchain_payment_id IS NOT NULL) AS "relayed!"
             FROM refund_requests WHERE id = $1"#,
        refund_id
    )
    .fetch_one(&mut *conn)
    .await?)
}

#[derive(Deserialize)]
pub struct DestinationBody {
    pub destination: String,
}

/// POST /db_api/refund/{refund_id}/destination — the client says where the refund should go:
/// an XBT address, or a Lightning invoice for the full amount. Saved exactly as pasted.
pub async fn give_destination(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    path: web::Path<i64>,
    body: web::Json<DestinationBody>,
) -> Result<HttpResponse, ApiError> {
    let refund_id = path.into_inner();
    let destination = clean_destination(&body.destination).map_err(|code| ApiError::Coded {
        status: StatusCode::BAD_REQUEST,
        code,
        message: "Paste one address or one Lightning invoice, with no spaces".to_string(),
    })?;
    if !destination_checks_out(&destination) {
        return Err(ApiError::Coded {
            status: StatusCode::BAD_REQUEST,
            code: "DESTINATION_TYPO",
            message: "That address or invoice has a typo in it. Copy it again from your wallet."
                .to_string(),
        });
    }

    let mut tx = pool.begin().await?;
    let row = load_for(&mut tx, refund_id, Party::Client, i64::from(claims.user_id)).await?;
    let Some(next_status) = status_after_destination(&row.status) else {
        return Err(ApiError::Coded {
            status: StatusCode::CONFLICT,
            code: "REFUND_DESTINATION_LOCKED",
            message: "The refund destination can no longer be changed".to_string(),
        });
    };

    sqlx::query!(
        "UPDATE refund_requests
            SET refund_destination = $2, status = $3, updated_at = now(),
                destination_given_at = now(), refund_watch_from_height = NULL
          WHERE id = $1",
        row.id,
        destination,
        next_status
    )
    .execute(&mut *tx)
    .await?;

    let body = serde_json::json!({ "client_npub": claims.sub, "amount_sats": row.amount_sats });
    tell(
        &mut tx,
        row.lawyer_id,
        NotifType::RefundRequested,
        &body,
        row.slot_id,
    )
    .await?;

    let out = summary(&mut tx, row.id).await?;
    tx.commit().await?;
    Ok(HttpResponse::Ok().json(out))
}

/// POST /db_api/refund/{refund_id}/mark-paid — the lawyer says they have paid the refund from
/// their own wallet, and it closes on their word, on either rail, and the client is told. The
/// network is not watched: the product decided the lawyer's word is final (migration 139).
pub async fn mark_paid(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    path: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let refund_id = path.into_inner();
    let mut tx = pool.begin().await?;
    let row = load_for(&mut tx, refund_id, Party::Lawyer, i64::from(claims.user_id)).await?;

    if !can_mark_paid(&row.status, row.refund_destination.as_deref()) {
        return Err(ApiError::CodedWithDetails {
            status: StatusCode::CONFLICT,
            code: "REFUND_NOT_PAYABLE",
            message: "This refund cannot be marked as sent right now".to_string(),
            details: serde_json::json!({ "status": row.status }),
        });
    }

    sqlx::query!(
        "UPDATE refund_requests
            SET status = 'settled', marked_paid_at = now(), settled_at = now(), updated_at = now()
          WHERE id = $1",
        row.id
    )
    .execute(&mut *tx)
    .await?;

    // The same kind, body and reference (the refund id) the paywall writes when an old
    // Lightning refund settles, so the client's bell shows both the same way.
    let body = serde_json::json!({ "lawyer_npub": claims.sub, "amount_sats": row.amount_sats });
    tell(
        &mut tx,
        row.client_id,
        NotifType::RefundSettled,
        &body,
        row.id,
    )
    .await?;

    let out = summary(&mut tx, row.id).await?;
    tx.commit().await?;
    Ok(HttpResponse::Ok().json(out))
}

/// GET /db_api/refunds/for-booking/{slot_id} — the refund of one of the caller's own bookings,
/// for the lawyer's booking page, which knows the booking but not the refund id. Any rail;
/// `relayed` says whether it is paid by hand here or through the minted Lightning invoice.
pub async fn refund_for_booking(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    path: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let slot_id = path.into_inner();
    let out = sqlx::query_as!(
        RefundSummary,
        r#"SELECT id, slot_id, status, original_rail, amount_sats, refund_destination,
                  settled_at, destination_given_at, marked_paid_at, refund_txid,
                  refund_received_sats, refund_confirmations, refund_confirmations_required,
                  (source_onchain_payment_id IS NOT NULL) AS "relayed!"
             FROM refund_requests
            WHERE slot_id = $1 AND lawyer_id = $2 AND status <> 'cancelled'
            ORDER BY id DESC
            LIMIT 1"#,
        slot_id,
        i64::from(claims.user_id)
    )
    .fetch_optional(pool.get_ref())
    .await?
    .ok_or_else(|| ApiError::NotFound("This booking has no refund".to_string()))?;
    Ok(HttpResponse::Ok().json(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Sweep F14: a destination whose checksum fails is refused before the lawyer sees it.
    mod checksum {
        use super::super::destination_checks_out;
        use bitcoin::bech32::{self, Bech32, Hrp};

        /// A bech32 string the length of a real invoice, under a prefix that isn't Bitcoin's.
        fn invoice(hrp: &str) -> String {
            let data: Vec<u8> = (0..230u32).map(|i| (i * 7 % 256) as u8).collect();
            bech32::encode::<Bech32>(Hrp::parse(hrp).unwrap(), &data).unwrap()
        }

        #[test]
        fn takes_good_addresses_and_invoices_whatever_their_prefix() {
            for good in [
                "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080".to_string(),
                "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4".to_string(),
                // taproot (bech32m)
                "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0".to_string(),
                // legacy base58check
                "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2".to_string(),
                invoice("lnbcrt30u"),
                invoice("lnxbt30u"),
                invoice("lnbcrt30u").to_uppercase(),
            ] {
                assert!(destination_checks_out(&good), "refused a good one: {good}");
            }
        }

        #[test]
        fn refuses_a_copy_that_gained_or_lost_characters() {
            let inv = invoice("lnbcrt30u");
            // What the terminal copy did in X6: extra q's in a long run.
            let extra_q = inv.replacen("qq", "qqqq", 1);
            let extra_q = if extra_q == inv {
                format!("{}q{}", &inv[..60], &inv[60..])
            } else {
                extra_q
            };
            let one_off = {
                let mut c: Vec<char> = inv.chars().collect();
                let i = c.len() - 9;
                c[i] = if c[i] == 'q' { 'p' } else { 'q' };
                c.into_iter().collect::<String>()
            };
            for bad in [
                extra_q,
                one_off,
                inv[..inv.len() - 1].to_string(),
                "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt081".to_string(),
                "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3".to_string(),
                "hello".to_string(),
            ] {
                assert!(!destination_checks_out(&bad), "took a broken one: {bad}");
            }
        }
    }

    #[test]
    fn clean_destination_trims() {
        assert_eq!(
            clean_destination("  xbt1qabc \n"),
            Ok("xbt1qabc".to_string())
        );
    }

    #[test]
    fn clean_destination_rejects_empty() {
        assert_eq!(clean_destination("   "), Err("INVALID_DESTINATION"));
        assert_eq!(clean_destination(""), Err("INVALID_DESTINATION"));
    }

    #[test]
    fn clean_destination_rejects_inner_whitespace() {
        assert_eq!(clean_destination("xbt1q abc"), Err("INVALID_DESTINATION"));
        assert_eq!(clean_destination("lnxbt1\tabc"), Err("INVALID_DESTINATION"));
    }

    #[test]
    fn clean_destination_rejects_over_512() {
        let long = "a".repeat(513);
        assert_eq!(clean_destination(&long), Err("INVALID_DESTINATION"));
        let max = "a".repeat(512);
        assert_eq!(clean_destination(&max), Ok(max.clone()));
    }

    #[test]
    fn status_after_destination_pending_and_needs() {
        assert_eq!(
            status_after_destination("needs_client_destination"),
            Some("pending")
        );
        assert_eq!(status_after_destination("pending"), Some("pending"));
    }

    #[test]
    fn status_after_destination_keeps_awaiting_original() {
        assert_eq!(
            status_after_destination("awaiting_original_confirmation"),
            Some("awaiting_original_confirmation")
        );
    }

    #[test]
    fn status_after_destination_locked_after_settled() {
        for s in [
            "settled",
            "cancelled",
            "needs_client_lightning_address",
            "awaiting_payment",
        ] {
            assert_eq!(status_after_destination(s), None, "{s}");
        }
    }

    #[test]
    fn can_mark_paid_pending_with_destination() {
        assert!(can_mark_paid("pending", Some("xbt1q")));
    }

    #[test]
    fn can_mark_paid_not_without_destination() {
        assert!(!can_mark_paid("pending", None));
        assert!(!can_mark_paid("needs_client_destination", None));
        assert!(!can_mark_paid(
            "awaiting_original_confirmation",
            Some("xbt1q")
        ));
    }

    #[test]
    fn can_mark_paid_not_after_settled() {
        assert!(!can_mark_paid("settled", Some("xbt1q")));
        assert!(!can_mark_paid("cancelled", Some("xbt1q")));
    }

    #[test]
    fn status_after_destination_locked_once_sent() {
        assert_eq!(status_after_destination("settled"), None);
        assert_eq!(status_after_destination("marked_paid"), None);
        assert_eq!(status_after_destination("confirming"), None);
    }

    #[test]
    fn can_mark_paid_not_on_retired_watch_statuses() {
        assert!(!can_mark_paid("marked_paid", Some("xbt1q")));
        assert!(!can_mark_paid("confirming", Some("xbt1q")));
    }
}
