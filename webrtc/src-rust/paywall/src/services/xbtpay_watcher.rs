//! Watches XBTPay payments from the server (sweep F10), so a payment that reaches a lawyer is
//! never lost. Until now only the client's open tab asked XBTPay: a payment made after the tab
//! closed booked nothing, and one made after its invoice expired left no trace. Each pass asks
//! XBTPay about the open payments and either books the client's held slot, records a stray
//! payment with a refund for the client, or gives up on an invoice nothing reached in 7 days.
//! A client would report paying and never being booked; a lawyer, money with no booking.

use std::time::Duration;

use sqlx::{PgPool, Row};

use crate::services::btcpay::OnchainStatus;
use crate::services::notifications::create_notification_once;

/// How long an invoice is asked about. XBTPay keeps watching an expired invoice's address, so
/// a late payment can still arrive (dev7, 17 Dec: 7 days).
pub const WATCH_FOR: Duration = Duration::from_secs(7 * 24 * 3600);

/// The client's slot, as the payment row points at it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hold {
    /// Still this client's own pending hold with this lawyer, and not yet started.
    Held,
    /// Swept, cancelled, taken by someone else, or already started.
    Gone,
}

/// What a pass does with one payment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// Nothing conclusive yet: ask again next pass.
    Wait,
    /// Paid in time and confirmed, the hold is still there: book it.
    Book,
    /// Money arrived that can't book: record it and open a refund for the client.
    Stray { amount_sats: i64 },
    /// Nothing reached it in the watch window: stop asking.
    Dead,
    /// The booking already exists (the tab made it): just stop asking.
    AlreadyBooked,
}

/// Decides one payment. `linked`: a booking already records this payment. `age`: since the
/// payment row was made.
pub fn plan_xbtpay(status: &OnchainStatus, hold: Hold, linked: bool, age: Duration) -> Plan {
    if linked {
        return Plan::AlreadyBooked;
    }
    let received = status.amount_sats.unwrap_or(0);
    let window_over = age >= WATCH_FOR;
    if received <= 0 {
        return if window_over { Plan::Dead } else { Plan::Wait };
    }
    // Money still in the mempool can be replaced: never book or refund on it (X2/X3).
    if !status.confirmed {
        return if window_over { Plan::Dead } else { Plan::Wait };
    }
    // XBTPay leaves a paid-late invoice "Expired"; one paid in time goes on to "Settled".
    let late = status.invoice_status == "Expired";
    if status.is_settled && !late {
        return match hold {
            Hold::Held => Plan::Book,
            Hold::Gone => Plan::Stray {
                amount_sats: received,
            },
        };
    }
    // Confirmed but short of the fee: the client can still top up until the invoice expires.
    if late || window_over {
        Plan::Stray {
            amount_sats: received,
        }
    } else {
        Plan::Wait
    }
}

// ==================== Database ====================

/// An XBTPay payment the watcher hasn't concluded on.
#[derive(Debug, Clone)]
pub struct OpenPayment {
    pub id: i32,
    pub lawyer_id: i32,
    pub client_id: Option<i64>,
    /// The client's held slot, as they sent it. Only trusted after `hold_of` checks it.
    pub slot_id: Option<i64>,
    pub invoice_id: String,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

/// XBTPay counts no money on the invoice: whatever was seen before was replaced in the mempool.
pub fn money_gone(status: &OnchainStatus) -> bool {
    status.amount_sats.unwrap_or(0) <= 0
}

/// Drops the txid and amount of a payment that was replaced before it confirmed, so the payment
/// lists stop showing it as pending (sweep F16). A paid row is never touched.
async fn forget_replaced(pool: &PgPool, id: i32) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE btcpay_onchain_payments
            SET txid = NULL, amount_received_sats = NULL, lawyer_amount_sats = NULL
          WHERE id = $1 AND paid IS NOT TRUE AND amount_received_sats IS NOT NULL",
    )
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

/// XBTPay payments not yet concluded, from the last 8 days (a day past the watch window, so a
/// payment that just crossed it is still concluded). Oldest first, a bounded batch per pass.
pub async fn load_open(pool: &PgPool) -> sqlx::Result<Vec<OpenPayment>> {
    let rows = sqlx::query(
        "SELECT id, lawyer_id, client_id, slot_id, btcpay_invoice_id, created_at
           FROM btcpay_onchain_payments
          WHERE resolution IS NULL AND watch_status IS NULL AND bolt12_invoice IS NULL
            AND bridge_status IS NULL AND COALESCE(btcpay_invoice_id, '') <> ''
            AND created_at > now() - interval '8 days'
          ORDER BY created_at
          LIMIT 200",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| OpenPayment {
            id: r.get("id"),
            lawyer_id: r.get("lawyer_id"),
            client_id: r.get("client_id"),
            slot_id: r.get("slot_id"),
            invoice_id: r.get("btcpay_invoice_id"),
            created_at: r.get("created_at"),
        })
        .collect())
}

/// Whether the payment's slot is still this client's own pending hold with this lawyer, and
/// not yet started. Anything else (swept, cancelled, someone else's, no slot) is gone.
pub async fn hold_of(pool: &PgPool, p: &OpenPayment) -> sqlx::Result<Hold> {
    let (Some(slot_id), Some(client_id)) = (p.slot_id, p.client_id) else {
        return Ok(Hold::Gone);
    };
    let held: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM lawyer_time_slots
                         WHERE id = $1 AND lawyer_id = $2 AND client_id = $3
                           AND status = 'pending' AND start_time > now())",
    )
    .bind(slot_id)
    .bind(i64::from(p.lawyer_id))
    .bind(client_id)
    .fetch_one(pool)
    .await?;
    Ok(if held { Hold::Held } else { Hold::Gone })
}

/// Whether a booking already records this payment (the client's tab booked it).
pub async fn is_linked(pool: &PgPool, payment_id: i32) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM slot_payments WHERE onchain_payment_id = $1)")
        .bind(payment_id)
        .fetch_one(pool)
        .await
}

async fn npub(pool: &PgPool, user_id: i64) -> Option<String> {
    sqlx::query_scalar("SELECT npub FROM users WHERE id = $1")
        .bind(user_id as i32)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
}

/// Books the client's held slot for a paid payment, as `add_booked_slot` does for the tab:
/// the hold becomes a confirmed booking, the payment is recorded against it, and the client
/// and lawyer are told. `None` when there was nothing to book (already booked, or the hold
/// went between the check and now).
pub async fn book(pool: &PgPool, p: &OpenPayment) -> sqlx::Result<Option<i64>> {
    let (Some(slot_id), Some(client_id)) = (p.slot_id, p.client_id) else {
        return Ok(None);
    };
    let mut tx = pool.begin().await?;
    let promoted: Option<i64> = sqlx::query_scalar(
        "UPDATE lawyer_time_slots
            SET status = 'booked', reserved_until = NULL, updated_at = now(),
                attorney_confirmed = TRUE
          WHERE id = $1 AND lawyer_id = $2 AND client_id = $3 AND status = 'pending'
            AND start_time > now()
          RETURNING id",
    )
    .bind(slot_id)
    .bind(i64::from(p.lawyer_id))
    .bind(client_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(slot) = promoted else {
        return Ok(None);
    };
    let linked = sqlx::query(
        "INSERT INTO slot_payments (slot_id, onchain_payment_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING",
    )
    .bind(slot)
    .bind(p.id)
    .execute(&mut *tx)
    .await?;
    if linked.rows_affected() == 0 {
        // The payment already funds another booking: leave this hold as it was.
        tx.rollback().await?;
        return Ok(None);
    }
    tx.commit().await?;

    let lawyer_npub = npub(pool, i64::from(p.lawyer_id)).await;
    let client_npub = npub(pool, client_id).await;
    let to_client = serde_json::json!({ "lawyer_npub": lawyer_npub }).to_string();
    let to_lawyer = serde_json::json!({ "client_npub": client_npub }).to_string();
    for (user, kind, title, body) in [
        (
            client_id as i32,
            "payment_verified",
            "Payment verified",
            to_client,
        ),
        (p.lawyer_id, "booking_created", "New booking", to_lawyer),
    ] {
        if let Err(e) = create_notification_once(pool, user, kind, title, Some(&body), slot).await {
            tracing::error!(error = %e, slot, "watcher booking notification failed");
        }
    }
    Ok(Some(slot))
}

/// Records money that reached the lawyer but can't book: a refund for the client against the
/// slot it was for (the client pastes where it goes, as for a cancelled booking), and a
/// notification to each. `rail` is how it was paid: "onchain" or "lightning". Returns the
/// refund's id, or `None` when there is no slot or client to refund against, or the slot
/// already has an open refund; the lawyer is told either way.
pub async fn record_stray(
    pool: &PgPool,
    p: &OpenPayment,
    amount_sats: i64,
    rail: &str,
) -> sqlx::Result<Option<i64>> {
    let refund: Option<i64> = match (p.slot_id, p.client_id) {
        (Some(slot_id), Some(client_id)) => {
            sqlx::query_scalar(
                "INSERT INTO refund_requests
                    (slot_id, client_id, lawyer_id, original_rail, amount_sats,
                     source_onchain_payment_id, cancelled_by, status)
                 VALUES ($1, $2, $3, $4, $5, $6, 'system', 'needs_client_destination')
                 ON CONFLICT (slot_id) WHERE status <> 'cancelled' DO NOTHING
                 RETURNING id",
            )
            .bind(slot_id)
            .bind(client_id)
            .bind(i64::from(p.lawyer_id))
            .bind(rail)
            .bind(amount_sats)
            .bind(p.id)
            .fetch_optional(pool)
            .await?
        }
        _ => None,
    };

    let client_npub = match p.client_id {
        Some(c) => npub(pool, c).await,
        None => None,
    };
    let to_lawyer = serde_json::json!({
        "client_npub": client_npub, "amount_sats": amount_sats, "refund": refund.is_some(),
    })
    .to_string();
    let mut tell = vec![(p.lawyer_id, to_lawyer)];
    if let (Some(client_id), Some(_)) = (p.client_id, refund) {
        let lawyer_npub = npub(pool, i64::from(p.lawyer_id)).await;
        let body = serde_json::json!({ "lawyer_npub": lawyer_npub, "amount_sats": amount_sats });
        tell.push((client_id as i32, body.to_string()));
    }
    for (user, body) in tell {
        let sent = create_notification_once(
            pool,
            user,
            "payment_stray",
            "Payment to refund",
            Some(&body),
            i64::from(p.id),
        )
        .await;
        if let Err(e) = sent {
            tracing::error!(error = %e, payment = p.id, "stray payment notification failed");
        }
    }
    Ok(refund)
}

/// Stops the watcher asking XBTPay about a payment.
pub async fn resolve(pool: &PgPool, payment_id: i32, resolution: &str) -> sqlx::Result<()> {
    sqlx::query("UPDATE btcpay_onchain_payments SET resolution = $2 WHERE id = $1")
        .bind(payment_id)
        .bind(resolution)
        .execute(pool)
        .await?;
    Ok(())
}

// ==================== The loop ====================

/// How often the watcher asks XBTPay about open payments.
pub const POLL: Duration = Duration::from_secs(30);

/// Runs forever. main.rs restarts it if it ever returns, like the other background jobs.
pub async fn xbtpay_watcher(db: crate::database::Database, config: crate::config::Config) {
    loop {
        if let Err(e) = run_pass(&db, &config).await {
            tracing::error!(error = %e, "XBTPay watcher pass failed");
        }
        tokio::time::sleep(POLL).await;
    }
}

async fn run_pass(
    db: &crate::database::Database,
    config: &crate::config::Config,
) -> sqlx::Result<()> {
    let pool = &db.pool;
    for p in load_open(pool).await? {
        if is_linked(pool, p.id).await? {
            resolve(pool, p.id, "booked").await?;
            continue;
        }
        // A lawyer whose store can't be read now is asked again next pass.
        let Ok(store) = crate::handlers::btcpay_onchain::lawyer_store_client(
            db,
            config,
            i64::from(p.lawyer_id),
        )
        .await
        else {
            continue;
        };
        let status = match store.check_onchain_invoice(&p.invoice_id).await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(payment = p.id, error = %e, "XBTPay watcher could not read an invoice");
                continue;
            }
        };
        let late = status.invoice_status == "Expired";
        if let (Some(txid), Some(amount)) = (&status.txid, status.amount_sats) {
            crate::services::btcpay::update_btcpay_onchain_received(
                pool,
                p.id,
                txid,
                amount,
                0,
                amount,
                status.is_settled && !late,
                status.paid_via,
            )
            .await?;
        } else if money_gone(&status) {
            forget_replaced(pool, p.id).await?;
        }
        let hold = hold_of(pool, &p).await?;
        let age = (chrono::Utc::now() - p.created_at)
            .to_std()
            .unwrap_or_default();
        match plan_xbtpay(&status, hold, false, age) {
            Plan::Wait => {}
            Plan::AlreadyBooked => resolve(pool, p.id, "booked").await?,
            Plan::Dead => resolve(pool, p.id, "dead").await?,
            Plan::Book => {
                if book(pool, &p).await?.is_some() || is_linked(pool, p.id).await? {
                    tracing::info!(payment = p.id, "XBTPay watcher booked a paid payment");
                    resolve(pool, p.id, "booked").await?;
                }
                // Otherwise the hold went just now: the next pass finds it gone (a stray).
            }
            Plan::Stray { amount_sats } => {
                let rail = if status.paid_via == Some("lightning") {
                    "lightning"
                } else {
                    "onchain"
                };
                let refund = record_stray(pool, &p, amount_sats, rail).await?;
                tracing::warn!(
                    payment = p.id,
                    amount_sats,
                    ?refund,
                    "XBTPay payment can't book: stray"
                );
                resolve(pool, p.id, "stray").await?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Sweep F16: a replaced payment kept its txid and 3,000 sats on the row, so the lawyer's Gain
    // log and the client's history showed a "Pending" payment that no longer existed.
    #[test]
    fn forgets_money_xbtpay_no_longer_counts() {
        assert!(money_gone(&status("New", None, false, false)));
        assert!(money_gone(&status("New", Some(0), false, false)));
        assert!(!money_gone(&status("Processing", Some(3000), true, false)));
    }

    fn status(
        invoice_status: &str,
        received: Option<i64>,
        covered: bool,
        confirmed: bool,
    ) -> OnchainStatus {
        OnchainStatus {
            invoice_status: invoice_status.into(),
            txid: received.map(|_| "tx".into()),
            amount_sats: received,
            is_settled: covered && confirmed,
            covered,
            confirmed,
            due_sats: None,
            paid_via: received.map(|_| "onchain"),
            references: Vec::new(),
        }
    }
    const HOUR: Duration = Duration::from_secs(3600);

    #[test]
    fn books_a_confirmed_payment_whose_tab_closed() {
        let s = status("Settled", Some(3000), true, true);
        assert_eq!(plan_xbtpay(&s, Hold::Held, false, HOUR), Plan::Book);
    }

    #[test]
    fn leaves_a_booking_the_tab_already_made() {
        let s = status("Settled", Some(3000), true, true);
        assert_eq!(plan_xbtpay(&s, Hold::Held, true, HOUR), Plan::AlreadyBooked);
    }

    #[test]
    fn never_acts_on_a_payment_still_in_the_mempool() {
        let s = status("Processing", Some(3000), true, false);
        assert_eq!(plan_xbtpay(&s, Hold::Held, false, HOUR), Plan::Wait);
        let late = status("Expired", Some(3000), true, false);
        assert_eq!(plan_xbtpay(&late, Hold::Gone, false, HOUR), Plan::Wait);
    }

    #[test]
    fn refunds_a_payment_made_after_the_invoice_expired() {
        // X4 / F8: 3,000 sent to an expired invoice booked nothing and left no trace.
        let s = status("Expired", Some(3000), true, true);
        assert_eq!(
            plan_xbtpay(&s, Hold::Gone, false, 30 * HOUR),
            Plan::Stray { amount_sats: 3000 }
        );
        // Even if the time happens to be held again: paid late means refund only (dev7).
        assert_eq!(
            plan_xbtpay(&s, Hold::Held, false, 30 * HOUR),
            Plan::Stray { amount_sats: 3000 }
        );
    }

    #[test]
    fn refunds_a_paid_payment_whose_slot_is_gone() {
        let s = status("Settled", Some(3000), true, true);
        assert_eq!(
            plan_xbtpay(&s, Hold::Gone, false, HOUR),
            Plan::Stray { amount_sats: 3000 }
        );
    }

    #[test]
    fn waits_for_a_top_up_until_the_invoice_expires_then_refunds_the_part() {
        let open = status("New", Some(2000), false, true);
        assert_eq!(plan_xbtpay(&open, Hold::Held, false, HOUR), Plan::Wait);
        let expired = status("Expired", Some(2000), false, true);
        assert_eq!(
            plan_xbtpay(&expired, Hold::Gone, false, 25 * HOUR),
            Plan::Stray { amount_sats: 2000 }
        );
    }

    #[test]
    fn gives_up_on_an_invoice_nothing_reached_in_7_days() {
        let s = status("Expired", None, false, false);
        assert_eq!(
            plan_xbtpay(&s, Hold::Gone, false, 6 * 24 * HOUR),
            Plan::Wait
        );
        assert_eq!(plan_xbtpay(&s, Hold::Gone, false, WATCH_FOR), Plan::Dead);
    }

    #[test]
    fn a_replaced_payment_is_nothing_received() {
        // onchain_status_from drops Invalid payments from the amount.
        let s = status("Invalid", Some(0), false, false);
        assert_eq!(plan_xbtpay(&s, Hold::Held, false, HOUR), Plan::Wait);
    }
}
