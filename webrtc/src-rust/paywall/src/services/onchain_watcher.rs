//! Moves a client's Bitcoin payment from waiting to detected to confirmed, and keeps their slot.
//! When it stops, the payment screen stays on waiting and the lawyer's booking never confirms.
//! A booking cancelled while its payment was only detected keeps a refund waiting here: it goes
//! ahead once the payment confirms and is dropped if the payment request expires unpaid.
//! This runs when the user pays a lawyer's Bitcoin address and keeps the payment screen open.
//
// Confirms on-chain payments to lawyers' static addresses. Every few seconds it reads the open
// requests (watch_status 'awaiting' or 'seen') from btcpay_onchain_payments, asks the private
// Electrum server what has been paid to those addresses, and moves each request along:
//
//   awaiting -> seen       an output pays the address exactly expected_amount_sats
//   seen     -> confirmed  the payment has reached the required confirmations (paid = TRUE)
//   seen     -> awaiting   the payment vanished from the address history (reorg or replaced)
//   awaiting -> expired    nothing matched before expires_at
//
// BTCPay rows leave watch_status NULL and are never touched here. The deciding logic is the
// pure `plan` function, so it can be tested without a database or an Electrum server.

use crate::services::electrum::{self, ChainSnapshot, ElectrumSettings};
use electrum_client::bitcoin::{Network, ScriptBuf, Transaction, Txid};
use serde_json::json;
use sqlx::{Pool, Postgres, Row};
use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::time::Duration;

/// Outputs below this can't be relayed, so no amount is ever set under it.
pub const DUST_LIMIT_SATS: i64 = 546;

#[derive(Clone, Debug, PartialEq)]
pub struct OnchainSettings {
    pub electrum: ElectrumSettings,
    pub required_confirmations: i64,
    pub poll_seconds: u64,
    /// The most a booking's amount may sit below the fee (see `pick_amount`).
    pub max_amount_offset_sats: i64,
    /// How long after expiry an amount stays reserved for its address, so a late payment for an
    /// expired request can't be taken as payment for a newer booking to the same lawyer. Short,
    /// because every reserved amount pushes the next booking's amount one sat further under the fee.
    pub expired_amount_hold_hours: i64,
}

impl OnchainSettings {
    pub fn network(&self) -> Network {
        self.electrum.network
    }
}

// ==================== Amount picking ====================

/// The amount a new request should ask for: the fee minus the smallest offset (1, 2, 3, ...
/// sats) whose amount no open request to the same address is using. Below the fee rather than
/// above it, so a client never pays more than the lawyer's rate. None if every allowed amount
/// is taken, or the fee is too small to go under it without dropping below the dust limit.
pub fn pick_amount(fee_sats: i64, max_offset_sats: i64, taken: &HashSet<i64>) -> Option<i64> {
    let max_offset = max_offset_sats.min(fee_sats - DUST_LIMIT_SATS - 1);
    (1..=max_offset)
        .map(|offset| fee_sats - offset)
        .find(|amount| !taken.contains(amount))
}

// ==================== Creating requests ====================

#[derive(Debug)]
pub enum CreateRequestError {
    /// Every allowed amount under the fee is in use, or the fee is too small to go under.
    NoAmountAvailable,
    Db(sqlx::Error),
}

/// A new static-address request, as /generate-onchain-payment returns it.
#[derive(Debug)]
pub struct CreatedRequest {
    pub id: i32,
    pub amount_sats: i64,
}

pub struct NewRequest<'a> {
    pub lawyer_id: i32,
    pub client_id: i64,
    pub slot_id: Option<i64>,
    pub address: &'a str,
    pub fee_sats: i64,
    pub created_height: i64,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

/// Inserts an 'awaiting' request with an amount no open (or recently expired) request to the
/// same address uses. Two clients booking the same lawyer at once can both pick the same
/// amount; the unique index lets only one insert win, and the other retries with a fresh pick.
pub async fn create_request(
    db: &Pool<Postgres>,
    req: NewRequest<'_>,
    max_offset_sats: i64,
    expired_hold_hours: i32,
) -> Result<CreatedRequest, CreateRequestError> {
    for _ in 0..5 {
        let taken: HashSet<i64> = sqlx::query_scalar::<_, i64>(
            "SELECT expected_amount_sats FROM btcpay_onchain_payments
              WHERE address = $1 AND expected_amount_sats IS NOT NULL
                AND (watch_status IN ('awaiting', 'seen')
                     OR (watch_status = 'expired'
                         AND expires_at > now() - make_interval(hours => $2)))",
        )
        .bind(req.address)
        .bind(expired_hold_hours)
        .fetch_all(db)
        .await
        .map_err(CreateRequestError::Db)?
        .into_iter()
        .collect();

        let amount = pick_amount(req.fee_sats, max_offset_sats, &taken)
            .ok_or(CreateRequestError::NoAmountAvailable)?;

        // forwarded = TRUE: the client pays the lawyer directly, so the custodial forwarder
        // must never pick this row up (migration 125 enforces it too).
        let inserted = sqlx::query_scalar::<_, i32>(
            "INSERT INTO btcpay_onchain_payments
                (lawyer_id, client_id, address, expected_amount_sats, created_height, slot_id,
                 watch_status, paid, forwarded, created_at, expires_at, paid_via)
             VALUES ($1, $2, $3, $4, $5, $6, 'awaiting', FALSE, TRUE, CURRENT_TIMESTAMP, $7, 'onchain')
             RETURNING id",
        )
        .bind(req.lawyer_id)
        .bind(req.client_id)
        .bind(req.address)
        .bind(amount)
        .bind(req.created_height as i32)
        .bind(req.slot_id)
        .bind(req.expires_at)
        .fetch_one(db)
        .await;

        match inserted {
            Ok(id) => {
                return Ok(CreatedRequest {
                    id,
                    amount_sats: amount,
                })
            }
            Err(e) if is_unique_violation(&e) => continue,
            Err(e) => return Err(CreateRequestError::Db(e)),
        }
    }
    Err(CreateRequestError::NoAmountAvailable)
}

// ==================== Planning (pure) ====================

#[derive(Clone, Debug, PartialEq)]
pub enum WatchStatus {
    Awaiting,
    Seen,
}

#[derive(Clone, Debug)]
pub struct OpenRequest {
    pub id: i32,
    pub script: ScriptBuf,
    pub expected_amount_sats: i64,
    pub created_height: i64,
    pub status: WatchStatus,
    pub txid: Option<Txid>,
    pub confirmations: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Seen {
        id: i32,
        txid: Txid,
        vout: u32,
        amount_sats: i64,
        confirmations: i64,
    },
    Confirmations {
        id: i32,
        confirmations: i64,
    },
    Confirmed {
        id: i32,
        confirmations: i64,
    },
    Reverted {
        id: i32,
    },
}

/// Blocks on top of and including the one holding the transaction; 0 while in the mempool.
pub fn confirmations(tip_height: i64, tx_height: i32) -> i64 {
    if tx_height <= 0 {
        0
    } else {
        (tip_height - i64::from(tx_height) + 1).max(0)
    }
}

/// The output of `tx` paying `script` exactly `amount_sats`, if any.
fn matching_output(tx: &Transaction, script: &ScriptBuf, amount_sats: i64) -> Option<u32> {
    tx.output
        .iter()
        .position(|out| &out.script_pubkey == script && out.value.to_sat() as i64 == amount_sats)
        .map(|vout| vout as u32)
}

/// Decides what changes for each open request, given one consistent snapshot of the chain.
pub fn plan(requests: &[OpenRequest], snapshot: &ChainSnapshot, required: i64) -> Vec<Action> {
    let mut actions = Vec::new();
    // Outputs already used by a seen request, or matched earlier in this pass.
    let mut claimed: HashSet<(Txid, u32)> = HashSet::new();
    for r in requests {
        if let (WatchStatus::Seen, Some(txid)) = (&r.status, r.txid) {
            if let Some(tx) = snapshot.transactions.get(&txid) {
                if let Some(vout) = matching_output(tx, &r.script, r.expected_amount_sats) {
                    claimed.insert((txid, vout));
                }
            }
        }
    }

    for r in requests {
        let history = snapshot.histories.get(&r.script);
        let height_of =
            |txid: Txid| history.and_then(|h| h.iter().find(|e| e.txid == txid).map(|e| e.height));

        match (&r.status, r.txid) {
            (WatchStatus::Seen, Some(txid)) => match height_of(txid) {
                None => actions.push(Action::Reverted { id: r.id }),
                Some(height) => {
                    let confs = confirmations(snapshot.tip_height, height);
                    if confs >= required {
                        actions.push(Action::Confirmed {
                            id: r.id,
                            confirmations: confs,
                        });
                    } else if confs != r.confirmations {
                        actions.push(Action::Confirmations {
                            id: r.id,
                            confirmations: confs,
                        });
                    }
                }
            },
            // A seen row always has a txid; one without is treated as still awaiting.
            _ => {
                let Some(history) = history else { continue };
                let found = history
                    .iter()
                    .filter(|e| electrum::is_eligible(e.height, r.created_height))
                    .find_map(|e| {
                        let tx = snapshot.transactions.get(&e.txid)?;
                        let vout = matching_output(tx, &r.script, r.expected_amount_sats)?;
                        (!claimed.contains(&(e.txid, vout))).then_some((e, vout))
                    });
                if let Some((entry, vout)) = found {
                    claimed.insert((entry.txid, vout));
                    let confs = confirmations(snapshot.tip_height, entry.height);
                    actions.push(Action::Seen {
                        id: r.id,
                        txid: entry.txid,
                        vout,
                        amount_sats: r.expected_amount_sats,
                        confirmations: confs,
                    });
                    if confs >= required {
                        actions.push(Action::Confirmed {
                            id: r.id,
                            confirmations: confs,
                        });
                    }
                }
            }
        }
    }
    actions
}

/// An output to a watched static address that no request claims (sweep F10): a wrong amount,
/// or a payment after its request lapsed. Recorded for the lawyer; nothing says who sent it.
#[derive(Clone, Debug, PartialEq)]
pub struct Unmatched {
    pub script: ScriptBuf,
    pub txid: Txid,
    pub vout: u32,
    pub amount_sats: i64,
    pub height: i32,
}

/// The outputs in this snapshot that pay a watched address and that no open request claims,
/// counting those `plan` just matched. Only outputs in a block (a mempool payment can still be
/// replaced) and mined after the address's oldest open request (older history isn't listed).
/// Outputs of requests that already closed are filtered when recording, by their (txid, vout).
pub fn unmatched_outputs(
    requests: &[OpenRequest],
    snapshot: &ChainSnapshot,
    actions: &[Action],
) -> Vec<Unmatched> {
    let mut claimed: HashSet<(Txid, u32)> = HashSet::new();
    for r in requests {
        if let (WatchStatus::Seen, Some(txid)) = (&r.status, r.txid) {
            if let Some(tx) = snapshot.transactions.get(&txid) {
                for (vout, out) in tx.output.iter().enumerate() {
                    if out.script_pubkey == r.script {
                        claimed.insert((txid, vout as u32));
                    }
                }
            }
        }
    }
    for a in actions {
        if let Action::Seen { txid, vout, .. } = a {
            claimed.insert((*txid, *vout));
        }
    }
    let mut oldest: HashMap<&ScriptBuf, i64> = HashMap::new();
    for r in requests {
        oldest
            .entry(&r.script)
            .and_modify(|h| *h = (*h).min(r.created_height))
            .or_insert(r.created_height);
    }
    let mut found = Vec::new();
    let mut scripts: Vec<_> = oldest.into_iter().collect();
    scripts.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    for (script, from_height) in scripts {
        for entry in snapshot.histories.get(script).into_iter().flatten() {
            if entry.height <= 0 || i64::from(entry.height) <= from_height {
                continue;
            }
            let Some(tx) = snapshot.transactions.get(&entry.txid) else {
                continue;
            };
            for (vout, out) in tx.output.iter().enumerate() {
                let vout = vout as u32;
                if &out.script_pubkey == script && !claimed.contains(&(entry.txid, vout)) {
                    found.push(Unmatched {
                        script: script.clone(),
                        txid: entry.txid,
                        vout,
                        amount_sats: out.value.to_sat() as i64,
                        height: entry.height,
                    });
                }
            }
        }
    }
    found
}

/// Records an unmatched output for the lawyer and tells them, once. Skipped when a payment row
/// already owns the output (a request that has since closed). True when newly recorded.
pub async fn record_unmatched(
    db: &Pool<Postgres>,
    lawyer_id: i32,
    address: &str,
    txid: &str,
    vout: i32,
    amount_sats: i64,
    height: i32,
) -> Result<bool, sqlx::Error> {
    let id: Option<i64> = sqlx::query_scalar(
        "INSERT INTO unmatched_payments (lawyer_id, address, txid, vout, amount_sats, height)
         SELECT $1, $2, $3, $4, $5, $6
          WHERE NOT EXISTS (SELECT 1 FROM btcpay_onchain_payments WHERE txid = $3 AND vout = $4)
         ON CONFLICT (txid, vout) DO NOTHING
         RETURNING id",
    )
    .bind(lawyer_id)
    .bind(address)
    .bind(txid)
    .bind(vout)
    .bind(amount_sats)
    .bind(height)
    .fetch_optional(db)
    .await?;
    let Some(id) = id else { return Ok(false) };
    let body = serde_json::json!({ "amount_sats": amount_sats, "txid": txid }).to_string();
    if let Err(e) = crate::services::notifications::create_notification_once(
        db,
        lawyer_id,
        "payment_unmatched",
        "Payment matched no booking",
        Some(&body),
        id,
    )
    .await
    {
        eprintln!("[onchain watcher] unmatched payment notification failed: {e}");
    }
    Ok(true)
}

// ==================== The loop ====================

/// Runs forever. main.rs restarts it if it ever returns, like the other background jobs.
pub async fn onchain_watcher(db: Pool<Postgres>, settings: OnchainSettings) {
    let pause = Duration::from_secs(settings.poll_seconds.max(1));
    loop {
        if let Err(e) = run_once(&db, &settings).await {
            eprintln!("[onchain watcher] pass failed: {e}");
        }
        tokio::time::sleep(pause).await;
    }
}

async fn run_once(db: &Pool<Postgres>, settings: &OnchainSettings) -> Result<(), String> {
    expire_stale(db).await?;
    confirm_bookings(db).await?;

    let requests = load_open_requests(db, settings.network()).await?;
    if requests.is_empty() {
        return Ok(());
    }

    // One history lookup per address, going back to its oldest open request.
    let mut oldest: HashMap<ScriptBuf, i64> = HashMap::new();
    let heights = requests.iter().map(|r| (&r.script, r.created_height));
    for (script, height) in heights {
        oldest
            .entry(script.clone())
            .and_modify(|h| *h = (*h).min(height))
            .or_insert(height);
    }
    let watch: Vec<(ScriptBuf, i64)> = oldest.into_iter().collect();

    // A seen request's transaction is always in the eligible range (in the mempool, or mined
    // after the request was made), so the snapshot already includes it.
    let electrum_settings = settings.electrum.clone();
    let snapshot =
        tokio::task::spawn_blocking(move || electrum::fetch_snapshot(&electrum_settings, &watch))
            .await
            .map_err(|e| format!("Electrum task panicked: {e}"))??;

    let actions = plan(&requests, &snapshot, settings.required_confirmations);
    for action in &actions {
        if let Err(e) = apply(db, action).await {
            eprintln!("[onchain watcher] could not apply {action:?}: {e}");
        }
    }

    // Sweep F10: money to a watched address that matched no request is recorded for the lawyer.
    let found = unmatched_outputs(&requests, &snapshot, &actions);
    if !found.is_empty() {
        let owners = watched_addresses(db, settings.network()).await?;
        for u in found {
            let Some((lawyer_id, address)) = owners.get(&u.script) else {
                continue;
            };
            let recorded = record_unmatched(
                db,
                *lawyer_id,
                address,
                &u.txid.to_string(),
                u.vout as i32,
                u.amount_sats,
                u.height,
            )
            .await;
            match recorded {
                Ok(true) => eprintln!(
                    "[onchain watcher] {}:{} ({} sats) matched no request: recorded for lawyer {lawyer_id}",
                    u.txid, u.vout, u.amount_sats
                ),
                Ok(false) => {}
                Err(e) => eprintln!("[onchain watcher] could not record {}:{}: {e}", u.txid, u.vout),
            }
        }
    }
    Ok(())
}

/// Which lawyer each watched address belongs to, keyed by its script.
async fn watched_addresses(
    db: &Pool<Postgres>,
    network: Network,
) -> Result<HashMap<ScriptBuf, (i32, String)>, String> {
    let rows = sqlx::query(
        "SELECT DISTINCT lawyer_id, address FROM btcpay_onchain_payments
          WHERE watch_status IN ('awaiting', 'seen')",
    )
    .fetch_all(db)
    .await
    .map_err(|e| format!("could not load watched addresses: {e}"))?;
    let mut owners = HashMap::new();
    for row in rows {
        let address: String = row.get("address");
        if let Ok(a) = electrum::parse_address(&address, network) {
            owners.insert(a.script_pubkey(), (row.get::<i32, _>("lawyer_id"), address));
        }
    }
    Ok(owners)
}

async fn expire_stale(db: &Pool<Postgres>) -> Result<(), String> {
    sqlx::query(
        "UPDATE btcpay_onchain_payments
            SET watch_status = 'expired'
          WHERE watch_status = 'awaiting' AND expires_at < now()",
    )
    .execute(db)
    .await
    .map_err(|e| format!("could not expire stale requests: {e}"))?;
    // A booking cancelled while its payment was only seen keeps a refund waiting for that
    // payment to confirm. Once the request has expired instead, nothing was paid: no refund.
    // Not done on a revert (seen -> awaiting), since the transaction may yet be mined.
    sqlx::query(
        "UPDATE refund_requests
            SET status = 'cancelled', updated_at = now()
          WHERE status = 'awaiting_original_confirmation'
            AND source_onchain_payment_id IN
                (SELECT id FROM btcpay_onchain_payments WHERE watch_status = 'expired')",
    )
    .execute(db)
    .await
    .map_err(|e| format!("could not cancel refunds of expired requests: {e}"))?;
    Ok(())
}

/// Marks bookings paid with a confirmed static-address payment as confirmed. A booking made
/// while its payment was only seen lands attorney_confirmed = false; this upgrades it once the
/// payment confirms. Run every pass rather than once at confirmation, because the client may
/// only book after the payment has already confirmed, or while the two race. Only ever turns
/// confirmation on, and only for 'onchain_static' bookings that are still booked.
async fn confirm_bookings(db: &Pool<Postgres>) -> Result<(), String> {
    sqlx::query(
        "UPDATE lawyer_time_slots s
            SET attorney_confirmed = TRUE, updated_at = now()
           FROM slot_payments sp
           JOIN btcpay_onchain_payments p ON p.id = sp.onchain_payment_id
          WHERE sp.slot_id = s.id
            AND sp.payment_tier = 'onchain_static'
            AND p.watch_status = 'confirmed'
            AND s.status = 'booked'
            AND s.attorney_confirmed = FALSE",
    )
    .execute(db)
    .await
    .map_err(|e| format!("could not confirm paid bookings: {e}"))?;
    Ok(())
}

async fn load_open_requests(
    db: &Pool<Postgres>,
    network: Network,
) -> Result<Vec<OpenRequest>, String> {
    let rows = sqlx::query(
        "SELECT id, address, expected_amount_sats, created_height, watch_status,
                txid, confirmations
           FROM btcpay_onchain_payments
          WHERE watch_status IN ('awaiting', 'seen')",
    )
    .fetch_all(db)
    .await
    .map_err(|e| format!("could not load open requests: {e}"))?;

    let mut requests = Vec::with_capacity(rows.len());
    for row in rows {
        let id: i32 = row.get("id");
        let address: String = row.get("address");
        let script = match electrum::parse_address(&address, network) {
            Ok(a) => a.script_pubkey(),
            Err(e) => {
                eprintln!("[onchain watcher] request {id} skipped, its address {address}: {e}");
                continue;
            }
        };
        let txid = row
            .get::<Option<String>, _>("txid")
            .and_then(|t| Txid::from_str(&t).ok());
        let status = match row.get::<String, _>("watch_status").as_str() {
            "seen" => WatchStatus::Seen,
            _ => WatchStatus::Awaiting,
        };
        requests.push(OpenRequest {
            id,
            script,
            expected_amount_sats: row.get("expected_amount_sats"),
            created_height: i64::from(row.get::<i32, _>("created_height")),
            status,
            txid,
            confirmations: i64::from(row.get::<i32, _>("confirmations")),
        });
    }
    Ok(requests)
}

/// Each update is guarded by the status it expects, so a concurrent change (another paywall
/// instance, or a request expiring meanwhile) makes it a no-op rather than a wrong write.
async fn apply(db: &Pool<Postgres>, action: &Action) -> Result<(), sqlx::Error> {
    match action {
        Action::Seen {
            id,
            txid,
            vout,
            amount_sats,
            confirmations,
        } => {
            let result = sqlx::query(
                "UPDATE btcpay_onchain_payments
                    SET watch_status = 'seen', txid = $2, vout = $3,
                        amount_received_sats = $4, lawyer_amount_sats = $4,
                        platform_fee_sats = 0, confirmations = $5
                  WHERE id = $1 AND watch_status = 'awaiting'
              RETURNING slot_id, client_id",
            )
            .bind(id)
            .bind(txid.to_string())
            .bind(*vout as i32)
            .bind(amount_sats)
            .bind(*confirmations as i32)
            .fetch_optional(db)
            .await;
            match result {
                Ok(Some(row)) => {
                    extend_hold(db, row.get("slot_id"), row.get("client_id")).await;
                    Ok(())
                }
                Ok(None) => Ok(()),
                // Another request already holds this output: leave this one awaiting.
                Err(e) if is_unique_violation(&e) => {
                    eprintln!("[onchain watcher] {txid}:{vout} already funds another request");
                    Ok(())
                }
                Err(e) => Err(e),
            }
        }
        Action::Confirmations { id, confirmations } => {
            sqlx::query(
                "UPDATE btcpay_onchain_payments SET confirmations = $2
                  WHERE id = $1 AND watch_status = 'seen'",
            )
            .bind(id)
            .bind(*confirmations as i32)
            .execute(db)
            .await?;
            Ok(())
        }
        Action::Confirmed { id, confirmations } => {
            let row = sqlx::query(
                "UPDATE btcpay_onchain_payments
                    SET watch_status = 'confirmed', confirmations = $2, paid = TRUE,
                        paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP)
                  WHERE id = $1 AND watch_status = 'seen'
              RETURNING lawyer_id, client_id, txid, amount_received_sats",
            )
            .bind(id)
            .bind(*confirmations as i32)
            .fetch_optional(db)
            .await?;
            if let Some(row) = row {
                notify_confirmed(db, *id, &row).await;
                // The booking may have been cancelled while this payment was only seen; its
                // refund waited for the money to actually arrive. It can go ahead now, to the
                // destination the client may already have given.
                sqlx::query(
                    "UPDATE refund_requests
                        SET status = CASE WHEN refund_destination IS NULL
                                          THEN 'needs_client_destination' ELSE 'pending' END,
                            updated_at = now()
                      WHERE source_onchain_payment_id = $1
                        AND status = 'awaiting_original_confirmation'",
                )
                .bind(id)
                .execute(db)
                .await?;
            }
            Ok(())
        }
        Action::Reverted { id } => {
            sqlx::query(
                "UPDATE btcpay_onchain_payments
                    SET watch_status = 'awaiting', txid = NULL, vout = NULL,
                        amount_received_sats = NULL, lawyer_amount_sats = NULL,
                        confirmations = 0
                  WHERE id = $1 AND watch_status = 'seen'",
            )
            .bind(id)
            .execute(db)
            .await?;
            eprintln!("[onchain watcher] request {id}: its payment left the chain, awaiting again");
            Ok(())
        }
    }
}

/// Once a payment is seen, keep the client's slot held until the consultation itself, so it
/// can't lapse while the payment confirms or before the client gets back to the booking page.
/// Only touches the paying client's own pending hold; a hold already turned into a booking, or
/// released, is left alone. Log-and-continue: the payment is recorded either way.
pub(crate) async fn extend_hold(db: &Pool<Postgres>, slot_id: Option<i64>, client_id: Option<i64>) {
    let (Some(slot_id), Some(client_id)) = (slot_id, client_id) else {
        return;
    };
    if let Err(e) = sqlx::query(
        "UPDATE lawyer_time_slots
            SET reserved_until = GREATEST(COALESCE(reserved_until, now()), start_time),
                updated_at = now()
          WHERE id = $1 AND client_id = $2 AND status = 'pending'",
    )
    .bind(slot_id)
    .bind(client_id)
    .execute(db)
    .await
    {
        eprintln!("[onchain watcher] could not extend the hold on slot {slot_id}: {e}");
    }
}

/// Whether `address` belongs to this lawyer's static route: the saved static address, or one a
/// static request used (sweep F5). An XBTPay invoice on such an address is refused, so one
/// payment can never count for both routes when the two share a wallet.
pub async fn address_used_by_static_route(
    db: &Pool<Postgres>,
    lawyer_id: i32,
    address: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM lawyer_payment_methods
                         WHERE user_id = $1 AND onchain_address = $2)
             OR EXISTS (SELECT 1 FROM btcpay_onchain_payments
                         WHERE lawyer_id = $1 AND address = $2 AND watch_status IS NOT NULL)",
    )
    .bind(lawyer_id)
    .bind(address)
    .fetch_one(db)
    .await
}

/// Keeps the client's own hold for as long as the payment they just started can be paid.
/// reserve_slot holds only a short start window, so a start that fails or a tab that closes
/// frees the slot soon instead of a day later (F6). Only this client's pending hold, and
/// never shorter: `slot_id` comes from the client.
pub async fn hold_until(
    db: &Pool<Postgres>,
    slot_id: Option<i64>,
    client_id: i64,
    until: chrono::DateTime<chrono::Utc>,
) {
    let Some(slot_id) = slot_id else {
        return;
    };
    if let Err(e) = sqlx::query(
        "UPDATE lawyer_time_slots
            SET reserved_until = GREATEST(COALESCE(reserved_until, now()), $3),
                updated_at = now()
          WHERE id = $1 AND client_id = $2 AND status = 'pending'",
    )
    .bind(slot_id)
    .bind(client_id)
    .bind(until)
    .execute(db)
    .await
    {
        eprintln!("[slot hold] could not hold slot {slot_id} until the payment expires: {e}");
    }
}

/// A Lightning offer receipt still books after its invoice expires, so its hold outlasts it.
pub fn offer_hold_until(
    expires_at: chrono::DateTime<chrono::Utc>,
) -> chrono::DateTime<chrono::Utc> {
    expires_at + chrono::Duration::minutes(30)
}

/// The same two notifications the BTCPay path sends on settlement. Log-and-continue: the
/// payment is already confirmed on-chain, and a failed insert must not undo that.
/// create_notification_once keeps a retry from writing a second row.
async fn notify_confirmed(db: &Pool<Postgres>, payment_id: i32, row: &sqlx::postgres::PgRow) {
    let lawyer_id: i32 = row.get("lawyer_id");
    let client_id: Option<i64> = row.get("client_id");
    let txid: Option<String> = row.get("txid");
    let amount_sats: Option<i64> = row.get("amount_received_sats");

    let npub = |id: i64| async move {
        sqlx::query_scalar::<_, String>("SELECT npub FROM users WHERE id = $1")
            .bind(id)
            .fetch_optional(db)
            .await
            .ok()
            .flatten()
    };

    if let Some(client_id) = client_id {
        let body = json!({
            "lawyer_npub": npub(i64::from(lawyer_id)).await,
            "amount_sats": amount_sats,
            "txid": txid,
        })
        .to_string();
        if let Err(e) = crate::services::notifications::create_notification_once(
            db,
            client_id as i32,
            "onchain_success",
            "Onchain payment success",
            Some(&body),
            i64::from(payment_id),
        )
        .await
        {
            eprintln!("[onchain watcher] onchain_success notification failed: {e}");
        }

        let lawyer_body = json!({
            "client_npub": npub(client_id).await,
            "amount_sats": amount_sats,
            "txid": txid,
        })
        .to_string();
        if let Err(e) = crate::services::notifications::create_notification_once(
            db,
            lawyer_id,
            "payment_received",
            "Payment received",
            Some(&lawyer_body),
            i64::from(payment_id),
        )
        .await
        {
            eprintln!("[onchain watcher] payment_received notification failed: {e}");
        }
    }
}

fn is_unique_violation(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(db) if db.code().as_deref() == Some("23505"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::electrum::HistoryEntry;
    use electrum_client::bitcoin::absolute::LockTime;
    use electrum_client::bitcoin::transaction::Version;
    use electrum_client::bitcoin::{Amount, TxOut};

    // ---------- pick_amount ----------

    #[test]
    fn the_first_amount_is_one_sat_under_the_fee() {
        assert_eq!(pick_amount(50_000, 999, &HashSet::new()), Some(49_999));
    }

    #[test]
    fn taken_amounts_are_skipped() {
        let taken: HashSet<i64> = [49_999, 49_998].into();
        assert_eq!(pick_amount(50_000, 999, &taken), Some(49_997));
    }

    #[test]
    fn no_amount_when_every_offset_is_taken() {
        let taken: HashSet<i64> = (49_997..50_000).collect();
        assert_eq!(pick_amount(50_000, 3, &taken), None);
    }

    #[test]
    fn never_goes_down_to_the_dust_limit() {
        // A 1,000-sat fee leaves offsets 1..=453 (amounts 999 down to 547).
        let taken: HashSet<i64> = (548..1_000).collect();
        assert_eq!(pick_amount(1_000, 999, &taken), Some(547));
        let taken: HashSet<i64> = (547..1_000).collect();
        assert_eq!(pick_amount(1_000, 999, &taken), None);
        assert_eq!(pick_amount(DUST_LIMIT_SATS + 1, 999, &HashSet::new()), None);
    }

    // ---------- confirmations ----------

    #[test]
    fn confirmations_count_the_block_itself() {
        assert_eq!(confirmations(100, 100), 1);
        assert_eq!(confirmations(102, 100), 3);
        assert_eq!(confirmations(100, 0), 0);
        assert_eq!(confirmations(100, -1), 0);
    }

    // ---------- plan ----------

    fn script(byte: u8) -> ScriptBuf {
        // Any distinct scripts do: plan only compares them.
        ScriptBuf::from_bytes(vec![0x00, 0x14, byte, byte, byte])
    }

    fn tx_paying(outputs: &[(ScriptBuf, i64)], salt: u32) -> Transaction {
        Transaction {
            version: Version::TWO,
            lock_time: LockTime::from_consensus(salt), // makes each txid distinct
            input: vec![],
            output: outputs
                .iter()
                .map(|(s, sats)| TxOut {
                    value: Amount::from_sat(*sats as u64),
                    script_pubkey: s.clone(),
                })
                .collect(),
        }
    }

    fn awaiting(id: i32, s: &ScriptBuf, amount: i64, created_height: i64) -> OpenRequest {
        OpenRequest {
            id,
            script: s.clone(),
            expected_amount_sats: amount,
            created_height,
            status: WatchStatus::Awaiting,
            txid: None,
            confirmations: 0,
        }
    }

    fn snapshot(tip: i64, history: &[(&ScriptBuf, &Transaction, i32)]) -> ChainSnapshot {
        let mut snap = ChainSnapshot {
            tip_height: tip,
            ..Default::default()
        };
        for (s, tx, height) in history {
            let txid = tx.compute_txid();
            snap.histories
                .entry((*s).clone())
                .or_default()
                .push(HistoryEntry {
                    txid,
                    height: *height,
                });
            snap.transactions.insert(txid, (*tx).clone());
        }
        snap
    }

    #[test]
    fn an_exact_payment_in_the_mempool_is_seen() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let snap = snapshot(100, &[(&a, &tx, 0)]);
        let actions = plan(&[awaiting(7, &a, 49_999, 100)], &snap, 1);
        assert_eq!(
            actions,
            vec![Action::Seen {
                id: 7,
                txid: tx.compute_txid(),
                vout: 0,
                amount_sats: 49_999,
                confirmations: 0
            }]
        );
    }

    // ---------- unmatched (sweep F10) ----------

    #[test]
    fn a_confirmed_wrong_amount_is_unmatched() {
        // S3: 50,000 sent where 49,999 was asked.
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 50_000)], 1);
        let snap = snapshot(101, &[(&a, &tx, 101)]);
        let requests = [awaiting(7, &a, 49_999, 100)];
        let actions = plan(&requests, &snap, 1);
        assert_eq!(
            unmatched_outputs(&requests, &snap, &actions),
            vec![Unmatched {
                script: a.clone(),
                txid: tx.compute_txid(),
                vout: 0,
                amount_sats: 50_000,
                height: 101
            }]
        );
    }

    #[test]
    fn a_matched_payment_is_not_unmatched() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let snap = snapshot(101, &[(&a, &tx, 101)]);
        let requests = [awaiting(7, &a, 49_999, 100)];
        let actions = plan(&requests, &snap, 1);
        assert!(unmatched_outputs(&requests, &snap, &actions).is_empty());
    }

    #[test]
    fn a_seen_requests_own_output_is_not_unmatched() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let snap = snapshot(101, &[(&a, &tx, 101)]);
        let mut seen = awaiting(7, &a, 49_999, 100);
        seen.status = WatchStatus::Seen;
        seen.txid = Some(tx.compute_txid());
        let requests = [seen];
        let actions = plan(&requests, &snap, 1);
        assert!(unmatched_outputs(&requests, &snap, &actions).is_empty());
    }

    #[test]
    fn a_wrong_amount_still_in_the_mempool_waits() {
        // It could be replaced; only a payment in a block is recorded.
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 50_000)], 1);
        let snap = snapshot(100, &[(&a, &tx, 0)]);
        let requests = [awaiting(7, &a, 49_999, 100)];
        assert!(unmatched_outputs(&requests, &snap, &plan(&requests, &snap, 1)).is_empty());
    }

    #[test]
    fn history_from_before_the_oldest_request_is_not_listed() {
        let a = script(1);
        let old = tx_paying(&[(a.clone(), 12_345)], 1);
        let snap = snapshot(120, &[(&a, &old, 90)]);
        let requests = [awaiting(7, &a, 49_999, 100)];
        assert!(unmatched_outputs(&requests, &snap, &plan(&requests, &snap, 1)).is_empty());
    }

    #[test]
    fn a_wrong_amount_does_not_match() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 50_000)], 1);
        let snap = snapshot(100, &[(&a, &tx, 0)]);
        assert!(plan(&[awaiting(7, &a, 49_999, 100)], &snap, 1).is_empty());
    }

    #[test]
    fn a_payment_to_another_address_does_not_match() {
        let (a, b) = (script(1), script(2));
        let tx = tx_paying(&[(b.clone(), 49_999)], 1);
        let snap = snapshot(100, &[(&a, &tx, 0)]);
        assert!(plan(&[awaiting(7, &a, 49_999, 100)], &snap, 1).is_empty());
    }

    #[test]
    fn a_payment_mined_before_the_request_does_not_match() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let snap = snapshot(120, &[(&a, &tx, 90)]);
        assert!(plan(&[awaiting(7, &a, 49_999, 100)], &snap, 1).is_empty());
    }

    #[test]
    fn a_payment_mined_with_enough_confirmations_is_seen_and_confirmed_at_once() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let snap = snapshot(102, &[(&a, &tx, 101)]);
        let actions = plan(&[awaiting(7, &a, 49_999, 100)], &snap, 2);
        assert!(matches!(
            actions[0],
            Action::Seen {
                confirmations: 2,
                ..
            }
        ));
        assert_eq!(
            actions[1],
            Action::Confirmed {
                id: 7,
                confirmations: 2
            }
        );
    }

    #[test]
    fn two_requests_with_different_amounts_each_find_their_own_output() {
        let a = script(1);
        let tx1 = tx_paying(&[(a.clone(), 49_999)], 1);
        let tx2 = tx_paying(&[(a.clone(), 49_998)], 2);
        let snap = snapshot(100, &[(&a, &tx1, 0), (&a, &tx2, 0)]);
        let reqs = [awaiting(1, &a, 49_998, 100), awaiting(2, &a, 49_999, 100)];
        let actions = plan(&reqs, &snap, 1);
        assert!(actions.contains(&Action::Seen {
            id: 1,
            txid: tx2.compute_txid(),
            vout: 0,
            amount_sats: 49_998,
            confirmations: 0
        }));
        assert!(actions.contains(&Action::Seen {
            id: 2,
            txid: tx1.compute_txid(),
            vout: 0,
            amount_sats: 49_999,
            confirmations: 0
        }));
    }

    #[test]
    fn one_output_never_funds_two_requests() {
        // Shouldn't happen (open amounts are unique per address), but if it does, only the
        // first request gets the output.
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let snap = snapshot(100, &[(&a, &tx, 0)]);
        let reqs = [awaiting(1, &a, 49_999, 100), awaiting(2, &a, 49_999, 100)];
        let actions = plan(&reqs, &snap, 1);
        assert_eq!(actions.len(), 1);
        assert!(matches!(actions[0], Action::Seen { id: 1, .. }));
    }

    #[test]
    fn an_output_held_by_a_seen_request_is_not_matched_again() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let snap = snapshot(100, &[(&a, &tx, 0)]);
        let mut seen = awaiting(1, &a, 49_999, 100);
        seen.status = WatchStatus::Seen;
        seen.txid = Some(tx.compute_txid());
        let actions = plan(&[seen, awaiting(2, &a, 49_999, 100)], &snap, 1);
        assert!(actions.is_empty(), "{actions:?}");
    }

    #[test]
    fn a_seen_payment_gains_confirmations_then_confirms() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let mut seen = awaiting(1, &a, 49_999, 100);
        seen.status = WatchStatus::Seen;
        seen.txid = Some(tx.compute_txid());

        let snap = snapshot(101, &[(&a, &tx, 101)]);
        assert_eq!(
            plan(&[seen.clone()], &snap, 3),
            vec![Action::Confirmations {
                id: 1,
                confirmations: 1
            }]
        );

        let snap = snapshot(103, &[(&a, &tx, 101)]);
        assert_eq!(
            plan(&[seen], &snap, 3),
            vec![Action::Confirmed {
                id: 1,
                confirmations: 3
            }]
        );
    }

    #[test]
    fn unchanged_confirmations_produce_no_write() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let mut seen = awaiting(1, &a, 49_999, 100);
        seen.status = WatchStatus::Seen;
        seen.txid = Some(tx.compute_txid());
        seen.confirmations = 1;
        let snap = snapshot(101, &[(&a, &tx, 101)]);
        assert!(plan(&[seen], &snap, 3).is_empty());
    }

    #[test]
    fn a_seen_payment_that_disappears_is_reverted() {
        let a = script(1);
        let tx = tx_paying(&[(a.clone(), 49_999)], 1);
        let mut seen = awaiting(1, &a, 49_999, 100);
        seen.status = WatchStatus::Seen;
        seen.txid = Some(tx.compute_txid());
        let snap = snapshot(101, &[]);
        assert_eq!(plan(&[seen], &snap, 1), vec![Action::Reverted { id: 1 }]);
    }

    #[test]
    fn a_transaction_with_several_outputs_reports_the_right_vout() {
        let (a, b) = (script(1), script(2));
        let tx = tx_paying(&[(b.clone(), 10_000), (a.clone(), 49_999)], 1);
        let snap = snapshot(100, &[(&a, &tx, 0)]);
        let actions = plan(&[awaiting(7, &a, 49_999, 100)], &snap, 1);
        assert!(matches!(actions[0], Action::Seen { vout: 1, .. }));
    }
}
