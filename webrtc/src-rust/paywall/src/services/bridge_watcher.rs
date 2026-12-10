//! Watches bridge payments and marks a booking paid once the lawyer has received it.
//! If it stops, a client who paid over the bridge waits on "waiting for payment" and can't book.
//! This runs in the background every few seconds (even with BRIDGE_ENABLED off, so quotes
//! already open still settle), and its first pass catches up on payments that settled while
//! the server was down.
//!
//! It never books: like the static watcher it only sets `paid` and keeps the client's slot
//! held, and the browser books as on every other rail. Payment proof is the preimage of the
//! row's payment hash, from the lawyer's SETTLED XBT invoice or, if the receiving node can't be
//! reached, from the bridge's settled swap (the bridge only learns it by paying the lawyer).

use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::json;
use sqlx::{Pool, Postgres, Row};

use crate::services::bridge::{open_lawyer_bridge, InvoiceState, LawyerBridge, SwapState};
use crate::services::btcpay::mark_bridge_paid;
use crate::services::ln_node::preimage_matches;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeAction {
    MarkPaid {
        preimage_hex: String,
    },
    SetFunded,
    /// The bridge gave the client's BTC back (aborted or failed). Cancel the lawyer's XBT
    /// invoice too.
    Refunded,
    /// Nobody paid the quote in time. Cancel the lawyer's XBT invoice too.
    Expired,
    NoChange,
}

/// What to do with one open bridge row. `None` means that node didn't answer this pass.
pub fn plan_bridge(
    invoice: Option<&InvoiceState>,
    swap: Option<&SwapState>,
    hash_hex: &str,
    status: &str,
) -> BridgeAction {
    if let Some(InvoiceState::Settled { preimage_hex }) = invoice {
        if preimage_matches(preimage_hex, hash_hex) {
            return BridgeAction::MarkPaid {
                preimage_hex: preimage_hex.clone(),
            };
        }
    }
    if let Some(SwapState::Settled { preimage_hex }) = swap {
        if preimage_matches(preimage_hex, hash_hex) {
            return BridgeAction::MarkPaid {
                preimage_hex: preimage_hex.clone(),
            };
        }
    }
    // Funded is only what the client's screen shows, so an unreachable receiving node (the
    // usual reason a swap sits funded) must not hide it. Aborted, failed and expired are final
    // on the bridge: it will never pay the lawyer's invoice after that, and the invoice expires
    // by itself (XBT_INVOICE_EXPIRY_S), so the row closes even if the receiving node is down.
    let invoice_open = matches!(invoice, Some(InvoiceState::Open));
    match swap {
        Some(SwapState::Funded) if status == "quoted" && (invoice_open || invoice.is_none()) => {
            BridgeAction::SetFunded
        }
        Some(SwapState::Aborted) | Some(SwapState::Failed) => BridgeAction::Refunded,
        Some(SwapState::Expired) => BridgeAction::Expired,
        _ => BridgeAction::NoChange,
    }
}

/// One open bridge row as the watcher reads it.
pub struct OpenRow {
    pub id: i32,
    pub lawyer_id: i32,
    pub client_id: Option<i64>,
    pub slot_id: Option<i64>,
    pub payment_hash: String,
    pub bridge_status: String,
    pub amount_sats: i64,
}

/// Runs forever; main.rs restarts it if it ever returns.
pub async fn bridge_watcher(db: Pool<Postgres>, poll: Duration) {
    loop {
        if let Err(e) = run_pass(&db).await {
            tracing::warn!(error = %e, "bridge watcher pass failed");
        }
        tokio::time::sleep(poll).await;
    }
}

async fn run_pass(db: &Pool<Postgres>) -> Result<(), sqlx::Error> {
    // No `enabled` filter: a lawyer switching the bridge off mid-payment must still be paid.
    let rows = sqlx::query(
        "SELECT p.id, p.lawyer_id, p.client_id, p.slot_id, p.payment_hash, p.bridge_status, \
                COALESCE(p.expected_amount_sats, 0) AS amount_sats, \
                s.bridge_code_enc, s.recv_node_url, s.recv_tls_cert_sha256, \
                s.recv_invoice_macaroon_enc \
         FROM btcpay_onchain_payments p \
         JOIN lawyer_bridge_settings s ON s.lawyer_id = p.lawyer_id \
         WHERE p.bridge_status IN ('quoted', 'funded') AND p.paid IS NOT TRUE \
         ORDER BY p.lawyer_id, p.id",
    )
    .fetch_all(db)
    .await?;
    if rows.is_empty() {
        return Ok(());
    }
    let enc_key = match crate::encrypt::load_key() {
        Ok(k) => k,
        Err(e) => {
            tracing::error!(error = %e, "bridge watcher can't read CHAT_ENCRYPTION_KEY");
            return Ok(());
        }
    };

    let mut by_lawyer: BTreeMap<i32, (Option<LawyerBridge>, Vec<OpenRow>)> = BTreeMap::new();
    for r in &rows {
        let lawyer_id: i32 = r.get("lawyer_id");
        let entry = by_lawyer.entry(lawyer_id).or_insert_with(|| {
            let opened = open_lawyer_bridge(
                &enc_key,
                &r.get::<Vec<u8>, _>("bridge_code_enc"),
                &r.get::<String, _>("recv_node_url"),
                r.get::<Option<String>, _>("recv_tls_cert_sha256")
                    .as_deref(),
                &r.get::<Vec<u8>, _>("recv_invoice_macaroon_enc"),
            );
            match opened {
                Ok(b) => (Some(b), Vec::new()),
                Err(e) => {
                    tracing::warn!(
                        lawyer_id,
                        code = e.code,
                        "bridge watcher can't open lawyer's bridge"
                    );
                    (None, Vec::new())
                }
            }
        });
        entry.1.push(OpenRow {
            id: r.get("id"),
            lawyer_id,
            client_id: r.get("client_id"),
            slot_id: r.get("slot_id"),
            payment_hash: r
                .get::<Option<String>, _>("payment_hash")
                .unwrap_or_default(),
            bridge_status: r.get("bridge_status"),
            amount_sats: r.get("amount_sats"),
        });
    }

    for (bridge, open_rows) in by_lawyer.values() {
        let Some(bridge) = bridge else { continue };
        // A node that didn't answer is skipped for the rest of this lawyer's rows this pass, so
        // one offline lawyer can't hold up everyone else's payments.
        let (mut recv_down, mut bridge_down) = (false, false);
        for row in open_rows {
            let invoice = if recv_down {
                None
            } else {
                match bridge.recv.lookup(&row.payment_hash).await {
                    Ok(s) => Some(s),
                    Err(e) => {
                        recv_down = e.code == "RECV_UNREACHABLE";
                        None
                    }
                }
            };
            let swap = if bridge_down {
                None
            } else {
                match bridge.bridge.swap(&row.payment_hash).await {
                    Ok(s) => Some(s),
                    Err(e) => {
                        bridge_down = e.code == "BRIDGE_UNREACHABLE";
                        None
                    }
                }
            };
            let action = plan_bridge(
                invoice.as_ref(),
                swap.as_ref(),
                &row.payment_hash,
                &row.bridge_status,
            );
            if let Err(e) = apply(db, bridge, row, action).await {
                tracing::warn!(error = %e, payment_id = row.id, "bridge watcher update failed");
            }
        }
    }
    Ok(())
}

async fn apply(
    db: &Pool<Postgres>,
    bridge: &LawyerBridge,
    row: &OpenRow,
    action: BridgeAction,
) -> Result<(), sqlx::Error> {
    if record_action(db, row, &action).await? {
        if let Err(e) = bridge.recv.cancel(&row.payment_hash).await {
            tracing::warn!(
                payment_id = row.id,
                code = e.code,
                "could not cancel the lawyer's XBT invoice"
            );
        }
    }
    Ok(())
}

/// The database half of an action. Returns true when the lawyer's XBT invoice should now be
/// cancelled (the row closed unpaid), so nothing can settle it after the client's BTC is back.
pub async fn record_action(
    db: &Pool<Postgres>,
    row: &OpenRow,
    action: &BridgeAction,
) -> Result<bool, sqlx::Error> {
    match action {
        BridgeAction::NoChange => Ok(false),
        BridgeAction::SetFunded => {
            sqlx::query(
                "UPDATE btcpay_onchain_payments SET bridge_status = 'funded' \
                 WHERE id = $1 AND bridge_status = 'quoted' AND paid IS NOT TRUE",
            )
            .bind(row.id)
            .execute(db)
            .await?;
            Ok(false)
        }
        BridgeAction::Refunded | BridgeAction::Expired => {
            let status = if *action == BridgeAction::Refunded {
                "refunded"
            } else {
                "expired"
            };
            let res = sqlx::query(
                "UPDATE btcpay_onchain_payments SET bridge_status = $2 \
                 WHERE id = $1 AND bridge_status IN ('quoted', 'funded') AND paid IS NOT TRUE",
            )
            .bind(row.id)
            .bind(status)
            .execute(db)
            .await?;
            Ok(res.rows_affected() > 0)
        }
        BridgeAction::MarkPaid { preimage_hex } => {
            if mark_bridge_paid(db, row.id, preimage_hex).await? {
                tracing::info!(payment_id = row.id, "bridge payment settled");
                crate::services::onchain_watcher::extend_hold(db, row.slot_id, row.client_id).await;
                notify_paid(db, row).await;
            }
            Ok(false)
        }
    }
}

/// The same two notifications as a BOLT12 receipt. Log-and-continue: the lawyer is already paid.
async fn notify_paid(db: &Pool<Postgres>, row: &OpenRow) {
    let npub = |id: i64| {
        sqlx::query_scalar::<_, Option<String>>("SELECT npub FROM users WHERE id = $1")
            .bind(id)
            .fetch_optional(db)
    };
    let lawyer_npub = npub(i64::from(row.lawyer_id))
        .await
        .ok()
        .flatten()
        .flatten();
    let notes = [
        (
            row.client_id.map(|c| c as i32),
            "onchain_success",
            "Onchain payment success",
            json!({"lawyer_npub": lawyer_npub, "amount_sats": row.amount_sats,
                   "txid": row.payment_hash, "method": "bridge"}),
        ),
        (
            Some(row.lawyer_id),
            "payment_received",
            "Payment received",
            json!({"client_npub": match row.client_id {
                       Some(c) => npub(c).await.ok().flatten().flatten(),
                       None => None,
                   },
                   "amount_sats": row.amount_sats, "txid": row.payment_hash, "method": "bridge"}),
        ),
    ];
    for (recipient, kind, title, body) in notes {
        let Some(recipient) = recipient else { continue };
        if let Err(e) = crate::services::notifications::create_notification_once(
            db,
            recipient,
            kind,
            title,
            Some(&body.to_string()),
            i64::from(row.id),
        )
        .await
        {
            tracing::warn!(error = %e, payment_id = row.id, kind, "bridge notification failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // L2 paid run: sha256(PRE) == HASH.
    const HASH: &str = "732b1dcc5141913b20d4ea0f68e228a98c997729c7dd4a3561c0b4aad50cf94c";
    const PRE: &str = "2ae3d0908f42fe2ee2779bc0d9faae446803660f62e3d0e34cc39a6b3753e1d8";

    fn settled_inv(p: &str) -> InvoiceState {
        InvoiceState::Settled {
            preimage_hex: p.into(),
        }
    }
    fn settled_swap(p: &str) -> SwapState {
        SwapState::Settled {
            preimage_hex: p.into(),
        }
    }
    fn paid() -> BridgeAction {
        BridgeAction::MarkPaid {
            preimage_hex: PRE.into(),
        }
    }

    #[test]
    fn fixture_preimage_matches_hash() {
        assert!(preimage_matches(PRE, HASH));
    }

    #[test]
    fn settled_invoice_marks_paid_whatever_the_swap_says() {
        for swap in [
            None,
            Some(SwapState::Funded),
            Some(SwapState::Other("x".into())),
        ] {
            assert_eq!(
                plan_bridge(Some(&settled_inv(PRE)), swap.as_ref(), HASH, "quoted"),
                paid()
            );
        }
    }

    #[test]
    fn settled_swap_marks_paid_when_invoice_unreachable_or_open() {
        assert_eq!(
            plan_bridge(None, Some(&settled_swap(PRE)), HASH, "funded"),
            paid()
        );
        assert_eq!(
            plan_bridge(
                Some(&InvoiceState::Open),
                Some(&settled_swap(PRE)),
                HASH,
                "quoted"
            ),
            paid()
        );
    }

    #[test]
    fn open_and_funded_sets_funded_once() {
        let inv = InvoiceState::Open;
        assert_eq!(
            plan_bridge(Some(&inv), Some(&SwapState::Funded), HASH, "quoted"),
            BridgeAction::SetFunded
        );
        assert_eq!(
            plan_bridge(Some(&inv), Some(&SwapState::Funded), HASH, "funded"),
            BridgeAction::NoChange
        );
    }

    #[test]
    fn funded_shows_even_when_receiving_node_is_down() {
        assert_eq!(
            plan_bridge(None, Some(&SwapState::Funded), HASH, "quoted"),
            BridgeAction::SetFunded
        );
    }

    #[test]
    fn terminal_swap_closes_even_when_receiving_node_is_down() {
        assert_eq!(
            plan_bridge(None, Some(&SwapState::Aborted), HASH, "funded"),
            BridgeAction::Refunded
        );
        assert_eq!(
            plan_bridge(None, Some(&SwapState::Expired), HASH, "quoted"),
            BridgeAction::Expired
        );
    }

    #[test]
    fn failed_swap_is_refunded_even_when_receiving_node_is_down() {
        for status in ["quoted", "funded"] {
            assert_eq!(
                plan_bridge(None, Some(&SwapState::Failed), HASH, status),
                BridgeAction::Refunded
            );
            assert_eq!(
                plan_bridge(
                    Some(&InvoiceState::Canceled),
                    Some(&SwapState::Failed),
                    HASH,
                    status
                ),
                BridgeAction::Refunded
            );
        }
    }

    #[test]
    fn settled_invoice_beats_failed_swap() {
        assert_eq!(
            plan_bridge(
                Some(&settled_inv(PRE)),
                Some(&SwapState::Failed),
                HASH,
                "quoted"
            ),
            paid()
        );
    }

    #[test]
    fn open_and_expired_is_expired() {
        assert_eq!(
            plan_bridge(
                Some(&InvoiceState::Open),
                Some(&SwapState::Expired),
                HASH,
                "quoted"
            ),
            BridgeAction::Expired
        );
    }

    #[test]
    fn unknown_or_unreachable_is_no_change() {
        assert_eq!(
            plan_bridge(None, None, HASH, "quoted"),
            BridgeAction::NoChange
        );
        assert_eq!(
            plan_bridge(
                Some(&InvoiceState::Open),
                Some(&SwapState::Other("weird".into())),
                HASH,
                "quoted"
            ),
            BridgeAction::NoChange
        );
        assert_eq!(
            plan_bridge(
                Some(&InvoiceState::Open),
                Some(&SwapState::Offered),
                HASH,
                "quoted"
            ),
            BridgeAction::NoChange
        );
    }

    #[test]
    fn bad_preimage_is_not_paid() {
        let wrong = "00".repeat(32);
        assert_eq!(
            plan_bridge(
                Some(&settled_inv(&wrong)),
                Some(&settled_swap(&wrong)),
                HASH,
                "quoted"
            ),
            BridgeAction::NoChange
        );
    }
}
