//! The lawyer's payment log on the Gain tab (sweep F11): the payments that reached the lawyer,
//! from every client, newest first. When it is wrong, a paid lawyer reads "No payments yet."
//! This runs when a lawyer opens the Gain tab.

use sqlx::{PgPool, Row};

use crate::handlers::btcpay_onchain::history_rail;

/// One payment that reached the lawyer. No running total is ever built from these, by design.
#[derive(Debug, serde::Serialize)]
pub struct LawyerPayment {
    /// Unique across both sources, for the screen's list keys: "p-<id>" or "u-<id>".
    pub key: String,
    /// What reached the lawyer, in sats (the lawyer's XBT for a bridge payment).
    pub amount_sats: i64,
    /// `onchain` (XBTPay), `static`, `bolt12` or `bridge`, as the payment histories name them.
    pub rail: &'static str,
    /// `paid`; `pending` while money has arrived but not counted as paid (confirming, or
    /// short); `refund` for money that couldn't book and is owed back (sweep F10);
    /// `unmatched` for a static payment no request claimed, sender unknown (F10).
    pub status: &'static str,
    pub txid: Option<String>,
    pub at: chrono::DateTime<chrono::Utc>,
}

fn status_of(paid: bool, resolution: Option<&str>, unmatched: bool) -> &'static str {
    match (unmatched, resolution, paid) {
        (true, _, _) => "unmatched",
        (_, Some("stray"), _) => "refund",
        (_, _, true) => "paid",
        _ => "pending",
    }
}

/// The lawyer's latest payments that received something, and static payments that matched
/// no request. Attempts nothing reached stay out.
pub async fn received_payments(
    pool: &PgPool,
    lawyer_id: i32,
    limit: i64,
) -> sqlx::Result<Vec<LawyerPayment>> {
    let rows = sqlx::query(
        r#"
        SELECT * FROM (
            SELECT 'p-' || id AS key, paid, COALESCE(amount_received_sats, 0)::bigint AS amount_sats,
                   txid, paid_via, bridge_status, bolt12_invoice IS NOT NULL AS is_bolt12,
                   watch_status IS NOT NULL AS is_static,
                   created_at AS at, resolution, FALSE AS unmatched
              FROM btcpay_onchain_payments
             WHERE lawyer_id = $1 AND (paid OR COALESCE(amount_received_sats, 0) > 0)
            UNION ALL
            SELECT 'u-' || id, FALSE, amount_sats, txid, 'onchain', NULL, FALSE, TRUE,
                   seen_at, NULL, TRUE
              FROM unmatched_payments
             WHERE lawyer_id = $1
        ) p
        ORDER BY at DESC
        LIMIT $2
        "#,
    )
    .bind(lawyer_id)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| LawyerPayment {
            key: r.get("key"),
            amount_sats: r.get("amount_sats"),
            rail: history_rail(
                r.get::<Option<&str>, _>("paid_via"),
                r.get::<Option<&str>, _>("bridge_status"),
                r.get::<bool, _>("is_bolt12"),
                r.get::<bool, _>("is_static"),
            ),
            status: status_of(
                r.get("paid"),
                r.get::<Option<&str>, _>("resolution"),
                r.get("unmatched"),
            ),
            txid: r.get("txid"),
            at: r.get("at"),
        })
        .collect())
}
