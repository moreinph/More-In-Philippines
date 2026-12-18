//! Lets a client pay a lawyer in Bitcoin over Lightning through the lawyer's own bridge.
//! If it fails, the bridge option is missing or greyed out, or no invoice appears to pay.
//! This runs when a client opens the payment screen, picks the bridge option, and polls for
//! the result; the screen then shows waiting, held, paid, expired or refunded.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use actix_web::http::StatusCode;
use actix_web::{get, post, web, HttpRequest, HttpResponse, ResponseError};
use serde_json::{json, Value};
use sqlx::Row;

use crate::config::Config;
use crate::database::Database;
use crate::handlers::btcpay_onchain::qr_svg;
use crate::handlers::xbtpay_account::is_approved_lawyer;
use crate::services::bridge::{
    decode_bridge_code, is_onion, open_lawyer_bridge, parse_cert_fingerprint, BridgeClient,
    BridgeCode, BridgeError, BridgeInfo, LawyerBridge, RecvNodeClient,
};
use crate::services::btcpay::{
    get_btcpay_onchain_payment, validate_public_http_url, BtcPayOnchainPayment,
};

/// The options call runs on every payment-screen open; an offline bridge must not make each
/// one wait out the 5 s timeout, so failures are cached as well.
const INFO_TTL: Duration = Duration::from_secs(60);
/// The lawyer's XBT invoice must outlive the bridge's quote plus its ~10-min grace for held
/// payments (refund run: aborted 11 min after the quote), or a late settle would fail.
const XBT_INVOICE_EXPIRY_S: i64 = 1800;
/// A stored quote closer than this to expiry isn't handed out again. Quotes live only ~60 s
/// (L2 laptop bridge), so this must stay well under a minute or nothing is ever reused.
const REUSE_MIN_LEFT_S: i64 = 20;
/// A quote past its expiry still reads "waiting" this long, so a payment sent in its last
/// seconds is seen by the watcher (every few s) before the screen gives up.
const EXPIRED_GRACE_S: i64 = 10;

const OFFLINE_MSG: &str = "Lawyer's bridge is offline right now";
const RECV_OFFLINE_MSG: &str = "Lawyer's node is offline right now";
const RECV_DOWN_MSG: &str =
    "The lawyer's node didn't answer. Try another way to pay, or try again later.";

type CachedInfo = (Instant, Result<BridgeInfo, BridgeError>);

#[derive(Default)]
pub struct BridgeInfoCache(Mutex<HashMap<i64, CachedInfo>>);

impl BridgeInfoCache {
    fn get(&self, lawyer_id: i64) -> Option<Result<BridgeInfo, BridgeError>> {
        let map = self.0.lock().ok()?;
        map.get(&lawyer_id)
            .filter(|(at, _)| at.elapsed() < INFO_TTL)
            .map(|(_, info)| info.clone())
    }

    pub fn forget(&self, lawyer_id: i64) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(&lawyer_id);
        }
    }

    fn put(&self, lawyer_id: i64, info: Result<BridgeInfo, BridgeError>) {
        if let Ok(mut map) = self.0.lock() {
            map.insert(lawyer_id, (Instant::now(), info));
        }
    }
}

fn error(status: StatusCode, code: &str, msg: &str, details: Value) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error": msg, "code": code, "details": details}))
}

/// Whether the screen may offer the bridge for this fee, and if not, why (code, text).
pub(crate) fn bridge_option(
    fee_sats: i64,
    info: &Result<BridgeInfo, BridgeError>,
) -> (bool, Option<(&'static str, String)>) {
    let info = match info {
        Ok(i) => i,
        Err(e) if e.code.starts_with("RECV_") => {
            return (false, Some(("RECV_OFFLINE", RECV_OFFLINE_MSG.to_string())))
        }
        Err(_) => return (false, Some(("BRIDGE_OFFLINE", OFFLINE_MSG.to_string()))),
    };
    if !info.open {
        let text = if info.refusal.trim().is_empty() {
            "Lawyer's bridge isn't taking payments right now".to_string()
        } else {
            info.refusal.clone()
        };
        return (false, Some(("BRIDGE_CLOSED", text)));
    }
    let fee_msat = (fee_sats.max(0) as u64).saturating_mul(1_000);
    if fee_msat < info.min_msat {
        return (
            false,
            Some((
                "FEE_TOO_LOW",
                "The consultation fee is below what the lawyer's bridge accepts".to_string(),
            )),
        );
    }
    if info.max_msat > 0 && fee_msat > info.max_msat {
        return (
            false,
            Some((
                "FEE_TOO_HIGH",
                "The consultation fee is above what the lawyer's bridge accepts".to_string(),
            )),
        );
    }
    (true, None)
}

struct Settings {
    enabled: bool,
    code_enc: Vec<u8>,
    recv_url: String,
    recv_fp: Option<String>,
    recv_mac_enc: Vec<u8>,
}

impl Settings {
    fn open(&self) -> Result<LawyerBridge, BridgeError> {
        let key = crate::encrypt::load_key().map_err(|_| BridgeError {
            code: "CRYPTO_DECRYPT_FAILED",
            message: "Could not read the lawyer's stored bridge settings.".into(),
            refusal: None,
        })?;
        open_lawyer_bridge(
            &key,
            &self.code_enc,
            &self.recv_url,
            self.recv_fp.as_deref(),
            &self.recv_mac_enc,
        )
    }
}

async fn load_settings(db: &Database, lawyer_id: i64) -> Result<Option<Settings>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT enabled, bridge_code_enc, recv_node_url, recv_tls_cert_sha256, \
                recv_invoice_macaroon_enc \
         FROM lawyer_bridge_settings WHERE lawyer_id = $1",
    )
    .bind(lawyer_id as i32)
    .fetch_optional(&db.pool)
    .await?;
    Ok(row.map(|r| Settings {
        enabled: r.get("enabled"),
        code_enc: r.get("bridge_code_enc"),
        recv_url: r.get("recv_node_url"),
        recv_fp: r.get("recv_tls_cert_sha256"),
        recv_mac_enc: r.get("recv_invoice_macaroon_enc"),
    }))
}

async fn fee_sats(db: &Database, lawyer_id: i64) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(lp.consultation_fee_sats, 1000)::bigint FROM users u \
         LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id \
         WHERE u.id = $1 AND u.role = 'lawyer'",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await
}

/// Why the bridge is crossed out when this server has it switched off (sweep X9): the same
/// words the payment endpoint refuses with, so the client isn't told the lawyer skipped it.
pub(crate) const BRIDGE_HELD_MSG: &str =
    "Paying through a lawyer's bridge isn't available on this server.";

pub(crate) fn bridge_held_json() -> Value {
    json!({"bridge": false, "bridge_reason": "BRIDGE_OFF", "bridge_reason_text": BRIDGE_HELD_MSG})
}

/// The `bridge` / `bridge_reason` part of `/onchain-options`. Switched off on this server: the
/// held reason. Not set up by the lawyer: no reason, so the screen shows "not set up" like the
/// other options.
pub async fn bridge_options_json(
    db: &Database,
    cache: &BridgeInfoCache,
    config: &Config,
    lawyer_id: i64,
) -> Value {
    let off = json!({"bridge": false, "bridge_reason": null, "bridge_reason_text": null});
    if !config.bridge_enabled {
        return bridge_held_json();
    }
    let (settings, fee) = match (
        load_settings(db, lawyer_id).await,
        fee_sats(db, lawyer_id).await,
    ) {
        (Ok(Some(s)), Ok(Some(fee))) if s.enabled => (s, fee),
        (Err(e), _) | (_, Err(e)) => {
            tracing::error!(error = %e, lawyer_id, "loading bridge settings failed");
            return off;
        }
        _ => return off,
    };
    let info = match cache.get(lawyer_id) {
        Some(info) => info,
        None => {
            let info = match settings.open() {
                Ok(b) => match check_public_hosts(b.bridge.url(), b.recv.url()).await {
                    // The receiving node is asked too, so a client isn't offered a bridge whose
                    // payment can't land. Only when the bridge is open: otherwise the option is
                    // greyed already and a second 5 s timeout would only slow the screen.
                    Ok(()) => match b.bridge.info().await {
                        Ok(i) if i.open => b.recv.ping().await.map(|()| i),
                        other => other,
                    },
                    Err(e) => Err(e),
                },
                Err(e) => Err(e),
            };
            if let Err(e) = &info {
                tracing::warn!(
                    lawyer_id,
                    code = e.code,
                    "lawyer's bridge health check failed"
                );
            }
            if info.as_ref().is_ok_and(|i| i.open) {
                let _ = sqlx::query(
                    "UPDATE lawyer_bridge_settings SET last_health_check_at = now() \
                     WHERE lawyer_id = $1",
                )
                .bind(lawyer_id as i32)
                .execute(&db.pool)
                .await;
            }
            cache.put(lawyer_id, info.clone());
            info
        }
    };
    let (ok, reason) = bridge_option(fee, &info);
    json!({
        "bridge": ok,
        "bridge_reason": reason.as_ref().map(|(c, _)| *c),
        "bridge_reason_text": reason.map(|(_, t)| t),
    })
}

fn amounts(p: &BtcPayOnchainPayment) -> (i64, i64, i64) {
    let incoming = p.bridge_incoming_msat.unwrap_or(0);
    let outgoing = p.bridge_outgoing_msat.unwrap_or(0);
    let pay_sats = (incoming + 999) / 1000;
    let lawyer_sats = p.expected_amount_sats.unwrap_or(outgoing / 1000);
    (pay_sats, lawyer_sats, pay_sats - lawyer_sats)
}

fn generate_json(p: &BtcPayOnchainPayment) -> Value {
    let invoice = p.bridge_hold_invoice.as_deref().unwrap_or("");
    let (pay_sats, lawyer_sats, fee) = amounts(p);
    json!({
        "id": p.id,
        "mode": "bridge",
        "invoice": invoice,
        "qr_svg": qr_svg(&invoice.to_uppercase()),
        "amount_sats": pay_sats,
        "lawyer_receives_sats": lawyer_sats,
        "bridge_fee_sats": fee,
        "spread": p.bridge_spread,
        "cltv_delta": p.bridge_cltv_delta,
        "payment_hash": p.payment_hash,
        "expires_at": p.expires_at,
    })
}

/// Whether this client already holds an open quote with this lawyer for another slot. Each
/// bridge code allows only two unpaid quotes across all clients, so one client switching slots
/// could otherwise fill the lawyer's bridge on their own.
pub async fn other_open_quote(
    pool: &sqlx::PgPool,
    client_id: i64,
    lawyer_id: i64,
    slot_id: Option<i64>,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM btcpay_onchain_payments \
         WHERE client_id = $1 AND lawyer_id = $2 AND slot_id IS DISTINCT FROM $3 \
           AND bridge_status IN ('quoted', 'funded') AND paid IS NOT TRUE \
           AND expires_at + make_interval(secs => $4) > now())",
    )
    .bind(client_id)
    .bind(lawyer_id as i32)
    .bind(slot_id)
    .bind(EXPIRED_GRACE_S as f64)
    .fetch_one(pool)
    .await
}

/// The bridge's JSON states the hash and amount separately from the invoice the client pays;
/// decoding the invoice itself is what makes "the client's BTC is locked to the lawyer's XBT
/// invoice" true rather than taken on the bridge's word.
fn hold_invoice_matches(hold_invoice: &str, hash_hex: &str, incoming_msat: u64) -> bool {
    use std::str::FromStr;
    match lightning_invoice::Invoice::from_str(hold_invoice) {
        Ok(inv) => {
            inv.payment_hash().to_string() == hash_hex
                && inv.amount_milli_satoshis() == Some(incoming_msat)
        }
        Err(_) => false,
    }
}

/// Makes the lawyer's XBT invoice for one booking, gets a BTC hold invoice for it from the
/// lawyer's bridge and stores the row. A double-click or retry for the same slot gets the
/// same open quote back: each bridge code allows only two unpaid quotes.
pub async fn generate_bridge_payment(
    db: &Database,
    client_id: i64,
    lawyer_id: i64,
    slot_id: Option<i64>,
) -> HttpResponse {
    let db_error = |e: sqlx::Error| {
        tracing::error!(error = %e, lawyer_id, client_id, "bridge payment DB error");
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "DB_ERROR",
            "Database error",
            Value::Null,
        )
    };
    let fee = match fee_sats(db, lawyer_id).await {
        Ok(Some(f)) if f > 0 => f,
        Ok(Some(_)) => {
            return error(
                StatusCode::CONFLICT,
                "INVALID_FEE",
                "Lawyer consultation fee must be positive.",
                Value::Null,
            )
        }
        Ok(None) => {
            return error(
                StatusCode::NOT_FOUND,
                "NOT_FOUND",
                "Lawyer not found",
                Value::Null,
            )
        }
        Err(e) => return db_error(e),
    };
    let settings = match load_settings(db, lawyer_id).await {
        Ok(Some(s)) if s.enabled => s,
        Ok(_) => {
            return error(
                StatusCode::CONFLICT,
                "BRIDGE_NOT_CONFIGURED",
                "This lawyer hasn't set up a Bitcoin Lightning bridge.",
                Value::Null,
            )
        }
        Err(e) => return db_error(e),
    };

    let reusable = sqlx::query_scalar::<_, i32>(
        "SELECT id FROM btcpay_onchain_payments \
         WHERE client_id = $1 AND lawyer_id = $2 AND slot_id IS NOT DISTINCT FROM $3 \
           AND bridge_status = 'quoted' AND paid IS NOT TRUE \
           AND expires_at > now() + make_interval(secs => $4) \
         ORDER BY id DESC LIMIT 1",
    )
    .bind(client_id)
    .bind(lawyer_id as i32)
    .bind(slot_id)
    .bind(REUSE_MIN_LEFT_S as f64)
    .fetch_optional(&db.pool)
    .await;
    match reusable {
        Ok(Some(id)) => {
            if let Ok(Some(p)) = get_btcpay_onchain_payment(&db.pool, id).await {
                return HttpResponse::Ok().json(generate_json(&p));
            }
        }
        Ok(None) => {}
        Err(e) => return db_error(e),
    }
    match other_open_quote(&db.pool, client_id, lawyer_id, slot_id).await {
        Ok(true) => {
            return error(
                StatusCode::CONFLICT,
                "BRIDGE_QUOTE_OPEN",
                "Finish or wait for your other payment to this lawyer (about a minute).",
                Value::Null,
            )
        }
        Ok(false) => {}
        Err(e) => return db_error(e),
    }

    let lb = match settings.open() {
        Ok(lb) => lb,
        Err(e) => {
            tracing::warn!(lawyer_id, code = e.code, "opening lawyer's bridge failed");
            let status = if e.code == "CRYPTO_DECRYPT_FAILED" {
                StatusCode::INTERNAL_SERVER_ERROR
            } else {
                StatusCode::CONFLICT
            };
            return error(status, e.code, &e.message, Value::Null);
        }
    };
    if let Err(e) = check_public_hosts(lb.bridge.url(), lb.recv.url()).await {
        tracing::warn!(
            lawyer_id,
            code = e.code,
            "lawyer's bridge address is private"
        );
        return error(StatusCode::CONFLICT, e.code, OFFLINE_MSG, Value::Null);
    }

    let memo = match slot_id {
        Some(id) => format!("MoreInLaw booking {id}"),
        None => "MoreInLaw booking".to_string(),
    };
    let (xbt_invoice, hash) = match lb.recv.add_invoice(fee, &memo, XBT_INVOICE_EXPIRY_S).await {
        Ok(x) => x,
        Err(e) => {
            tracing::warn!(
                lawyer_id,
                code = e.code,
                "lawyer's receiving node refused an invoice"
            );
            return error(StatusCode::CONFLICT, e.code, RECV_DOWN_MSG, Value::Null);
        }
    };

    let cancel = || async {
        if let Err(e) = lb.recv.cancel(&hash).await {
            tracing::warn!(
                lawyer_id,
                code = e.code,
                "could not cancel an unused XBT invoice"
            );
        }
    };

    let quote = match lb.bridge.quote(&xbt_invoice).await {
        Ok(q) => q,
        Err(e) => {
            cancel().await;
            let msg = if e.code == "BRIDGE_UNREACHABLE" {
                OFFLINE_MSG.to_string()
            } else {
                format!("The lawyer's bridge declined this payment: {}", e.message)
            };
            return error(
                StatusCode::CONFLICT,
                e.code,
                &msg,
                json!({"refusal_code": e.refusal}),
            );
        }
    };
    if quote.hash_hex != hash
        || quote.outgoing_msat != (fee as u64) * 1000
        || !hold_invoice_matches(&quote.hold_invoice, &hash, quote.incoming_msat)
    {
        tracing::error!(lawyer_id, "bridge quote doesn't match the lawyer's invoice");
        cancel().await;
        return error(
            StatusCode::CONFLICT,
            "BRIDGE_QUOTE_MISMATCH",
            "The lawyer's bridge offered a payment that doesn't match the booking.",
            Value::Null,
        );
    }
    let expires_at = chrono::DateTime::from_timestamp(quote.expires_at, 0)
        .unwrap_or_else(|| chrono::Utc::now() + chrono::Duration::minutes(10));

    // forwarded = TRUE: the client pays the lawyer's own bridge; the custodial forwarder must
    // never touch the row (the 145 CHECK enforces it too).
    let inserted = sqlx::query_scalar::<_, i32>(
        r#"
        INSERT INTO btcpay_onchain_payments
        (lawyer_id, client_id, btcpay_invoice_id, address, expected_amount_sats, slot_id,
         payment_hash, bridge_hold_invoice, bridge_xbt_invoice, bridge_incoming_msat,
         bridge_outgoing_msat, bridge_spread, bridge_cltv_delta, bridge_status,
         paid, forwarded, created_at, expires_at)
        VALUES ($1, $2, NULL, '', $3, $4, $5, $6, $7, $8, $9, $10::numeric, $11, 'quoted',
                FALSE, TRUE, CURRENT_TIMESTAMP, $12)
        RETURNING id
        "#,
    )
    .bind(lawyer_id as i32)
    .bind(client_id)
    .bind(fee)
    .bind(slot_id)
    .bind(&hash)
    .bind(&quote.hold_invoice)
    .bind(&xbt_invoice)
    .bind(quote.incoming_msat as i64)
    .bind(quote.outgoing_msat as i64)
    .bind(quote.spread)
    .bind(quote.cltv_delta as i32)
    .bind(expires_at)
    .fetch_one(&db.pool)
    .await;
    let id = match inserted {
        Ok(id) => id,
        Err(e) => {
            cancel().await;
            return db_error(e);
        }
    };
    let hold = expires_at + chrono::Duration::seconds(EXPIRED_GRACE_S);
    crate::services::onchain_watcher::hold_until(&db.pool, slot_id, client_id, hold).await;
    match get_btcpay_onchain_payment(&db.pool, id).await {
        Ok(Some(p)) => HttpResponse::Ok().json(generate_json(&p)),
        Ok(None) => db_error(sqlx::Error::RowNotFound),
        Err(e) => db_error(e),
    }
}

/// `/check-onchain-payment` for a bridge row, from the database only (the watcher keeps it
/// current).
pub fn bridge_status_json(p: &BtcPayOnchainPayment, now: chrono::DateTime<chrono::Utc>) -> Value {
    let status = match p.bridge_status.as_deref().unwrap_or("quoted") {
        _ if p.paid => "settled",
        "quoted" if now > p.expires_at + chrono::Duration::seconds(EXPIRED_GRACE_S) => "expired",
        "quoted" => "waiting",
        "funded" => "funded",
        "paid" => "settled",
        "expired" => "expired",
        "refunded" => "refunded",
        _ => "failed",
    };
    let mut v = generate_json(p);
    let obj = v.as_object_mut().expect("generate_json returns an object");
    obj.remove("id");
    obj.insert("payment_id".into(), json!(p.id));
    obj.insert("paid".into(), json!(p.paid));
    obj.insert("status".into(), json!(status));
    obj.insert("expired".into(), json!(status == "expired"));
    obj.insert(
        "txid".into(),
        json!(if p.paid { p.payment_hash.clone() } else { None }),
    );
    obj.insert(
        "paid_via".into(),
        json!(if p.paid { Some("bridge") } else { None }),
    );
    obj.insert("amount_received_sats".into(), json!(p.amount_received_sats));
    v
}

/// What the Wallet tab sends. A blank code or macaroon on a later save keeps the stored one.
#[derive(serde::Deserialize, Default)]
pub struct SettingsInput {
    #[serde(default)]
    bridge_code: String,
    #[serde(default)]
    recv_node_url: String,
    #[serde(default)]
    recv_tls_cert_sha256: String,
    #[serde(default)]
    recv_invoice_macaroon: String,
    #[serde(default)]
    enabled: bool,
}

#[derive(Debug)]
struct CheckedSettings {
    /// `None` = keep the stored code.
    code: Option<String>,
    recv_url: String,
    recv_pin: [u8; 32],
    /// Upper-case colon hex: the 145 CHECK refuses lower case.
    recv_fp: String,
    /// `None` = keep the stored macaroon.
    recv_mac: Option<String>,
    enabled: bool,
}

fn refuse(code: &'static str, message: &str) -> BridgeError {
    BridgeError {
        code,
        message: message.to_string(),
        refusal: None,
    }
}

fn canonical_fp(pin: &[u8; 32]) -> String {
    pin.iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

/// Both addresses are lawyer-set and MoreInLaw's server connects to them. The certificate pin
/// stops any request reaching a wrong host, but the connection attempt alone could still probe
/// the server's private network. Checked again on each quote, since DNS can change after saving;
/// best effort only, as the HTTP client resolves the name again when it connects.
async fn check_public_hosts(bridge_url: &str, recv_url: &str) -> Result<(), BridgeError> {
    // A name that doesn't resolve fails the same check, so the text must cover both cases.
    const PRIVATE: &str = "This address can't be found or points inside a private network. \
         Use your node's public address.";
    if validate_public_http_url(bridge_url).await.is_err() {
        return Err(refuse("BRIDGE_URL_PRIVATE", PRIVATE));
    }
    if validate_public_http_url(recv_url).await.is_err() {
        return Err(refuse("RECV_URL_PRIVATE", PRIVATE));
    }
    Ok(())
}

/// Save's address check. Turning the bridge off must always work, even when its node is gone
/// and its address no longer resolves, or the lawyer couldn't switch off a broken bridge.
async fn check_saved_hosts(checked: &CheckedSettings, code: &str) -> Result<(), BridgeError> {
    if !checked.enabled {
        return Ok(());
    }
    match decode_bridge_code(code) {
        Ok(c) => check_public_hosts(&c.url, &checked.recv_url).await,
        Err(_) => Ok(()),
    }
}

/// Every check that needs neither the database nor the network.
fn check_settings(input: &SettingsInput, has_row: bool) -> Result<CheckedSettings, BridgeError> {
    let code = input.bridge_code.trim();
    let code = if code.is_empty() {
        if !has_row {
            return Err(refuse(
                "BRIDGE_CODE_REQUIRED",
                "Paste the bridge code from your bridge node.",
            ));
        }
        None
    } else {
        BridgeClient::new(&decode_bridge_code(code)?)?;
        Some(code.to_string())
    };

    let recv_url = input.recv_node_url.trim().trim_end_matches('/').to_string();
    let parsed = url::Url::parse(&recv_url).map_err(|_| {
        refuse(
            "RECV_URL_INVALID",
            "Enter your receiving node's address, like https://203.0.113.5:8080.",
        )
    })?;
    if is_onion(&recv_url) {
        return Err(refuse(
            "BRIDGE_ONION_UNSUPPORTED",
            "Onion (Tor) addresses aren't supported yet. Use the node's https address and certificate.",
        ));
    }
    if parsed.scheme() != "https" {
        return Err(refuse(
            "RECV_URL_INVALID",
            "Your receiving node's address must start with https://.",
        ));
    }

    let recv_pin = parse_cert_fingerprint(&input.recv_tls_cert_sha256).ok_or_else(|| {
        refuse(
            "RECV_PIN_INVALID",
            "The certificate fingerprint must be 32 pairs like AB:CD:… (64 characters 0-9, A-F).",
        )
    })?;

    let mac = input.recv_invoice_macaroon.trim();
    let recv_mac = if mac.is_empty() {
        if !has_row {
            return Err(refuse(
                "RECV_MACAROON_REQUIRED",
                "Paste your receiving node's invoice-only key (macaroon, in hex).",
            ));
        }
        None
    } else {
        RecvNodeClient::new(&recv_url, Some(recv_pin), mac)?;
        Some(mac.to_ascii_lowercase())
    };

    Ok(CheckedSettings {
        code,
        recv_fp: canonical_fp(&recv_pin),
        recv_url,
        recv_pin,
        recv_mac,
        enabled: input.enabled,
    })
}

struct StoredView {
    enabled: bool,
    code_enc: Vec<u8>,
    recv_url: String,
    recv_fp: Option<String>,
    last_health_check_at: Option<chrono::DateTime<chrono::Utc>>,
    updated_at: chrono::DateTime<chrono::Utc>,
}

/// The only shape the Wallet tab ever gets back. It must never carry the code or macaroon:
/// the code's macaroon can quote on the lawyer's bridge, the other can make invoices.
fn settings_view(row: &StoredView, code: Option<&BridgeCode>) -> Value {
    json!({
        "configured": true,
        "enabled": row.enabled,
        "label": code.map(|c| c.label.clone()),
        "bridge_url": code.map(|c| c.url.clone()),
        "recv_node_url": row.recv_url,
        "recv_tls_cert_sha256": row.recv_fp,
        "last_health_check_at": row.last_health_check_at,
        "updated_at": row.updated_at,
    })
}

async fn load_view(db: &Database, lawyer_id: i32) -> Result<Option<Value>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT enabled, bridge_code_enc, recv_node_url, recv_tls_cert_sha256, \
                last_health_check_at, updated_at \
         FROM lawyer_bridge_settings WHERE lawyer_id = $1",
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await?;
    Ok(row.map(|r| {
        let stored = StoredView {
            enabled: r.get("enabled"),
            code_enc: r.get("bridge_code_enc"),
            recv_url: r.get("recv_node_url"),
            recv_fp: r.get("recv_tls_cert_sha256"),
            last_health_check_at: r.get("last_health_check_at"),
            updated_at: r.get("updated_at"),
        };
        // Label and address are only shown to the lawyer; an unreadable code just hides them.
        let code = crate::encrypt::load_key()
            .ok()
            .and_then(|k| crate::encrypt::decrypt_api_key(&k, &stored.code_enc).ok())
            .and_then(|c| decode_bridge_code(&c).ok());
        settings_view(&stored, code.as_ref())
    }))
}

fn db_failed(e: sqlx::Error) -> HttpResponse {
    tracing::error!(error = %e, "bridge settings database error");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "DB_ERROR",
        "Something went wrong. Try again.",
        Value::Null,
    )
}

/// Auth, then the live approval check (a token minted before approval would still say lawyer).
async fn approved_lawyer_id(req: &HttpRequest, db: &Database) -> Result<i32, HttpResponse> {
    let claims = crate::auth::check_auth_bearer(req).map_err(|e| e.error_response())?;
    match is_approved_lawyer(db, claims.user_id).await {
        Ok(true) => Ok(claims.user_id),
        Ok(false) => Err(error(
            StatusCode::FORBIDDEN,
            "NOT_LAWYER",
            "Only an approved lawyer can set up a bridge.",
            Value::Null,
        )),
        Err(e) => Err(db_failed(e)),
    }
}

fn bridge_off() -> HttpResponse {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "BRIDGE_OFF",
        "Bitcoin Lightning bridges are not enabled on this server.",
        Value::Null,
    )
}

/// Shows the lawyer's saved bridge setup in Profile Wallet, without any key.
/// If it fails, the bridge card looks empty or says it can't load. This runs when a lawyer
/// opens the Wallet tab.
#[get("/bridge-settings")]
pub async fn get_bridge_settings(
    req: HttpRequest,
    config: web::Data<Config>,
    db: web::Data<Database>,
) -> HttpResponse {
    let claims = match crate::auth::check_auth_bearer(&req) {
        Ok(c) => c,
        Err(e) => return e.error_response(),
    };
    let approved = match is_approved_lawyer(&db, claims.user_id).await {
        Ok(a) => a,
        Err(e) => return db_failed(e),
    };
    let settings = if approved {
        match load_view(&db, claims.user_id).await {
            Ok(v) => v,
            Err(e) => return db_failed(e),
        }
    } else {
        None
    };
    HttpResponse::Ok().json(json!({
        "available": config.bridge_enabled,
        "approved": approved,
        "settings": settings,
    }))
}

/// A new code or node address hasn't been checked yet, so its last good check is cleared.
const UPDATE_SETTINGS_SQL: &str = "UPDATE lawyer_bridge_settings SET \
       enabled = $2, \
       bridge_code_enc = COALESCE($3, bridge_code_enc), \
       last_health_check_at = CASE WHEN $3 IS NULL AND recv_node_url = $4 \
                                   THEN last_health_check_at END, \
       recv_node_url = $4, \
       recv_tls_cert_sha256 = $5, \
       recv_invoice_macaroon_enc = COALESCE($6, recv_invoice_macaroon_enc), \
       updated_at = now() \
     WHERE lawyer_id = $1";

const INSERT_SETTINGS_SQL: &str = "INSERT INTO lawyer_bridge_settings \
       (lawyer_id, enabled, bridge_code_enc, recv_node_url, recv_tls_cert_sha256, \
        recv_invoice_macaroon_enc, updated_at) \
     VALUES ($1, $2, $3, $4, $5, $6, now()) \
     ON CONFLICT (lawyer_id) DO UPDATE SET \
       enabled = EXCLUDED.enabled, bridge_code_enc = EXCLUDED.bridge_code_enc, \
       recv_node_url = EXCLUDED.recv_node_url, \
       recv_tls_cert_sha256 = EXCLUDED.recv_tls_cert_sha256, \
       recv_invoice_macaroon_enc = EXCLUDED.recv_invoice_macaroon_enc, \
       last_health_check_at = NULL, updated_at = now()";

/// One save from the Wallet tab, secrets already encrypted; `None` keeps the stored one.
pub struct SettingsRow<'a> {
    pub enabled: bool,
    pub code_enc: Option<Vec<u8>>,
    pub recv_url: &'a str,
    pub recv_fp: &'a str,
    pub mac_enc: Option<Vec<u8>>,
}

pub async fn store_settings(
    pool: &sqlx::PgPool,
    lawyer_id: i32,
    has_row: bool,
    row: &SettingsRow<'_>,
) -> Result<(), sqlx::Error> {
    // Postgres checks NOT NULL on the inserted row before ON CONFLICT, so a save that keeps the
    // stored keys (blank fields) can't be one upsert: it updates. A first save has both keys
    // (check_settings requires them); ON CONFLICT covers two tabs saving it at once.
    let sql = if has_row {
        UPDATE_SETTINGS_SQL
    } else {
        INSERT_SETTINGS_SQL
    };
    sqlx::query(sql)
        .bind(lawyer_id)
        .bind(row.enabled)
        .bind(&row.code_enc)
        .bind(row.recv_url)
        .bind(row.recv_fp)
        .bind(&row.mac_enc)
        .execute(pool)
        .await
        .map(|_| ())
}

/// Saves the lawyer's bridge code and receiving node from Profile Wallet, keys encrypted.
/// If it fails, the card says which field is wrong (code, address, fingerprint or key).
/// This runs when a lawyer presses Save on the bridge card or turns the bridge on or off.
#[post("/bridge-settings")]
pub async fn save_bridge_settings(
    req: HttpRequest,
    config: web::Data<Config>,
    db: web::Data<Database>,
    cache: web::Data<BridgeInfoCache>,
    body: web::Json<SettingsInput>,
) -> HttpResponse {
    let lawyer_id = match approved_lawyer_id(&req, &db).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !config.bridge_enabled {
        return bridge_off();
    }
    let has_row = match sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM lawyer_bridge_settings WHERE lawyer_id = $1)",
    )
    .bind(lawyer_id)
    .fetch_one(&db.pool)
    .await
    {
        Ok(b) => b,
        Err(e) => return db_failed(e),
    };
    let checked = match check_settings(&body, has_row) {
        Ok(c) => c,
        Err(e) => return error(StatusCode::BAD_REQUEST, e.code, &e.message, Value::Null),
    };
    // A blank code keeps the stored one, whose address must pass the same check.
    let stored = match load_settings(&db, lawyer_id as i64).await {
        Ok(s) => s,
        Err(e) => return db_failed(e),
    };
    let Some((code, _)) = probe_secrets(&checked, stored.as_ref()) else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "CRYPTO_DECRYPT_FAILED",
            "Could not read your stored bridge settings. Paste the code and key again.",
            Value::Null,
        );
    };
    if let Err(e) = check_saved_hosts(&checked, &code).await {
        return error(StatusCode::BAD_REQUEST, e.code, &e.message, Value::Null);
    }

    let encrypted = crate::encrypt::load_key().and_then(|key| {
        let enc = |s: &Option<String>| {
            s.as_deref()
                .map(|v| crate::encrypt::encrypt_api_key(&key, v))
                .transpose()
        };
        Ok((enc(&checked.code)?, enc(&checked.recv_mac)?))
    });
    let (code_enc, mac_enc) = match encrypted {
        Ok(pair) => pair,
        Err(e) => {
            tracing::error!(error = %e, "encrypting bridge settings failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "CRYPTO_ENCRYPT_FAILED",
                "Could not store the bridge settings. Try again.",
                Value::Null,
            );
        }
    };

    let row = SettingsRow {
        enabled: checked.enabled,
        code_enc,
        recv_url: &checked.recv_url,
        recv_fp: &checked.recv_fp,
        mac_enc,
    };
    let saved = store_settings(&db.pool, lawyer_id, has_row, &row).await;
    if let Err(e) = saved {
        return db_failed(e);
    }
    // Otherwise the Pay screen keeps the old bridge's answer for up to INFO_TTL.
    cache.forget(lawyer_id as i64);

    match load_view(&db, lawyer_id).await {
        Ok(settings) => HttpResponse::Ok().json(json!({
            "available": true,
            "approved": true,
            "settings": settings,
        })),
        Err(e) => db_failed(e),
    }
}

/// The Test button's answer: bridge open or why not, whether the lawyer's fee fits its limits,
/// and whether the receiving node took the key.
fn probe_answer(
    info: &Result<BridgeInfo, BridgeError>,
    node: &Result<(), BridgeError>,
    fee_sats: Option<i64>,
) -> Value {
    let bridge = match info {
        Ok(i) => json!({
            "ok": i.open,
            "code": if i.open { None } else { Some(i.refusal_code.clone()) },
            "reason": if i.open { None } else { Some(i.refusal.clone()) },
            "spread": i.spread,
            "min_sats": i.min_msat / 1000,
            "max_sats": i.max_msat / 1000,
        }),
        Err(e) => json!({"ok": false, "code": e.code, "reason": e.message}),
    };
    let fee = match (info, fee_sats) {
        (Ok(i), Some(f)) if i.open => {
            let (ok, why) = bridge_option(f, info);
            json!({"ok": ok, "fee_sats": f, "code": why.as_ref().map(|(c, _)| *c),
                   "reason": why.map(|(_, t)| t)})
        }
        _ => Value::Null,
    };
    let node = match node {
        Ok(()) => json!({"ok": true}),
        Err(e) => json!({"ok": false, "code": e.code, "reason": e.message}),
    };
    let ok = bridge["ok"] == json!(true)
        && node["ok"] == json!(true)
        && fee.get("ok").is_none_or(|v| v == &json!(true));
    json!({"ok": ok, "bridge": bridge, "node": node, "fee": fee})
}

/// Test on a blank code or key uses the stored one, so a saved setup can be tested without
/// pasting its secrets again. `None` when a stored secret is needed but can't be read.
fn probe_secrets(checked: &CheckedSettings, stored: Option<&Settings>) -> Option<(String, String)> {
    let stored_secret = |pick: fn(&Settings) -> &[u8]| {
        let key = crate::encrypt::load_key().ok()?;
        crate::encrypt::decrypt_api_key(&key, pick(stored?)).ok()
    };
    let code = checked
        .code
        .clone()
        .or_else(|| stored_secret(|s| s.code_enc.as_slice()))?;
    let mac = checked
        .recv_mac
        .clone()
        .or_else(|| stored_secret(|s| s.recv_mac_enc.as_slice()))?;
    Some((code, mac))
}

/// Tests the lawyer's bridge and receiving node from Profile Wallet without making an invoice.
/// If it fails, the card says the bridge is closed or offline, the fee is out of its limits,
/// or the node refused the key. This runs when a lawyer presses Test on the bridge card.
#[post("/probe-bridge")]
pub async fn probe_bridge(
    req: HttpRequest,
    config: web::Data<Config>,
    db: web::Data<Database>,
    body: web::Json<SettingsInput>,
) -> HttpResponse {
    let lawyer_id = match approved_lawyer_id(&req, &db).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !config.bridge_enabled {
        return bridge_off();
    }
    let stored = match load_settings(&db, lawyer_id as i64).await {
        Ok(s) => s,
        Err(e) => return db_failed(e),
    };
    let checked = match check_settings(&body, stored.is_some()) {
        Ok(c) => c,
        Err(e) => return error(StatusCode::BAD_REQUEST, e.code, &e.message, Value::Null),
    };
    let tests_stored = checked.code.is_none()
        && checked.recv_mac.is_none()
        && stored.as_ref().is_some_and(|s| {
            s.recv_url == checked.recv_url && s.recv_fp.as_deref() == Some(&checked.recv_fp)
        });
    let secrets = probe_secrets(&checked, stored.as_ref());
    let Some((code, mac)) = secrets else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "CRYPTO_DECRYPT_FAILED",
            "Could not read your stored bridge settings. Paste the code and key again.",
            Value::Null,
        );
    };

    let bridge_url = decode_bridge_code(&code).map(|c| c.url);
    if let Ok(url) = &bridge_url {
        if let Err(e) = check_public_hosts(url, &checked.recv_url).await {
            return error(StatusCode::BAD_REQUEST, e.code, &e.message, Value::Null);
        }
    }
    let info = match decode_bridge_code(&code).and_then(|c| BridgeClient::new(&c)) {
        Ok(b) => b.info().await,
        Err(e) => Err(e),
    };
    let node = match RecvNodeClient::new(&checked.recv_url, Some(checked.recv_pin), &mac) {
        Ok(r) => r.check_key().await,
        Err(e) => Err(e),
    };
    let fee = fee_sats(&db, lawyer_id as i64).await.ok().flatten();
    let answer = probe_answer(&info, &node, fee);

    if tests_stored && answer["bridge"]["ok"] == json!(true) {
        let _ = sqlx::query(
            "UPDATE lawyer_bridge_settings SET last_health_check_at = now() WHERE lawyer_id = $1",
        )
        .bind(lawyer_id)
        .execute(&db.pool)
        .await;
    }
    HttpResponse::Ok().json(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bridge_held_on_this_server_says_why() {
        let v = bridge_held_json();
        assert_eq!(v["bridge"], false);
        assert_eq!(v["bridge_reason"], "BRIDGE_OFF");
        assert_eq!(v["bridge_reason_text"], BRIDGE_HELD_MSG);
    }

    /// A real BTC hold invoice the regtest bridge gave for a 3,000 sat XBT booking.
    const HOLD: &str = "lnbcrt30450n1p433tqepp5wv43mnz3gxgnkgx5ag8k3c3g4xxfjaefclw55dtpcz6244gvl9xqdqjfsezqurpd9jzqun4dccqza2xqzjcsp5lqdt2fhys956mr4syzwuh6l8le9k98x9ddyt29ws5v0sgl4hlvcs9qxpqysgqpkeuvggvtnek64t4np36wucp7vru7q56z2dt32xwagle57snnq456cgfndsjqr9ksamyw6as4w240tj3g8f4a2gnvgtzh4sujzraeegq8dth80";
    const HOLD_HASH: &str = "732b1dcc5141913b20d4ea0f68e228a98c997729c7dd4a3561c0b4aad50cf94c";

    #[tokio::test]
    async fn private_hosts_are_refused() {
        let public = "https://203.0.113.5:8080";
        assert!(check_public_hosts(public, public).await.is_ok());
        for private in [
            "https://127.0.0.1:8080",
            "https://10.0.0.5:8080",
            "https://192.168.1.17:10009",
            "https://172.25.0.5:8080",
            "https://169.254.169.254",
        ] {
            let e = check_public_hosts(private, public).await.unwrap_err();
            assert_eq!(e.code, "BRIDGE_URL_PRIVATE", "{private}");
            let e = check_public_hosts(public, private).await.unwrap_err();
            assert_eq!(e.code, "RECV_URL_PRIVATE", "{private}");
        }
    }

    // The only test that sets BTCPAY_SSRF_ALLOW_HOSTS, with a host no other test checks, so
    // tests running in parallel can't see each other's answer change.
    #[tokio::test]
    async fn allow_listed_test_host_passes() {
        std::env::set_var("BTCPAY_SSRF_ALLOW_HOSTS", "10.9.8.7");
        let r = check_public_hosts("https://10.9.8.7:8080", "https://203.0.113.5:8080").await;
        std::env::remove_var("BTCPAY_SSRF_ALLOW_HOSTS");
        assert!(r.is_ok());
    }

    #[test]
    fn hold_invoice_must_match_hash_and_amount() {
        assert!(hold_invoice_matches(HOLD, HOLD_HASH, 3_045_000));
        let other_hash = HOLD_HASH.replace("732b", "0000");
        assert!(!hold_invoice_matches(HOLD, &other_hash, 3_045_000));
        assert!(!hold_invoice_matches(HOLD, HOLD_HASH, 3_044_000));
        assert!(!hold_invoice_matches(
            "lnbcrt1garbage",
            HOLD_HASH,
            3_045_000
        ));
        assert!(!hold_invoice_matches("", HOLD_HASH, 3_045_000));
    }

    fn info(open: bool) -> BridgeInfo {
        BridgeInfo {
            open,
            refusal_code: if open { "" } else { "price_unavailable" }.into(),
            refusal: if open { "" } else { "no fresh price" }.into(),
            spread: 0.015,
            min_msat: 1_000_000,
            max_msat: 150_000_000,
        }
    }

    #[test]
    fn bridge_option_reasons() {
        assert_eq!(bridge_option(3_000, &Ok(info(true))), (true, None));
        assert!(bridge_option(1_000, &Ok(info(true))).0, "min is inclusive");
        assert_eq!(
            bridge_option(999, &Ok(info(true))).1.unwrap().0,
            "FEE_TOO_LOW"
        );
        assert_eq!(
            bridge_option(150_001, &Ok(info(true))).1.unwrap().0,
            "FEE_TOO_HIGH"
        );
        let closed = bridge_option(3_000, &Ok(info(false)));
        assert_eq!(closed.1.as_ref().unwrap().0, "BRIDGE_CLOSED");
        assert_eq!(closed.1.unwrap().1, "no fresh price");
        let offline = Err(BridgeError {
            code: "BRIDGE_UNREACHABLE",
            message: "x".into(),
            refusal: None,
        });
        assert_eq!(
            bridge_option(3_000, &offline).1.unwrap().0,
            "BRIDGE_OFFLINE"
        );
        for code in ["RECV_UNREACHABLE", "RECV_ERROR"] {
            let recv_down = Err(BridgeError {
                code,
                message: "x".into(),
                refusal: None,
            });
            let (ok, why) = bridge_option(3_000, &recv_down);
            assert!(!ok);
            assert_eq!(why.as_ref().unwrap().0, "RECV_OFFLINE");
            assert_eq!(why.unwrap().1, "Lawyer's node is offline right now");
        }
    }

    fn row(status: &str, paid: bool, expires_in_min: i64) -> BtcPayOnchainPayment {
        let now = chrono::Utc::now();
        BtcPayOnchainPayment {
            id: 5,
            lawyer_id: 7,
            client_id: Some(9),
            btcpay_invoice_id: String::new(),
            address: String::new(),
            txid: None,
            amount_received_sats: if paid { Some(3_000) } else { None },
            platform_fee_sats: None,
            lawyer_amount_sats: None,
            paid,
            forwarded: true,
            created_at: now,
            paid_at: None,
            expires_at: now + chrono::Duration::minutes(expires_in_min),
            watch_status: None,
            expected_amount_sats: Some(3_000),
            bolt12_invoice: None,
            payment_hash: Some("aa".repeat(32)),
            receipt_preimage: None,
            slot_id: Some(11),
            paid_via: None,
            bridge_hold_invoice: Some("lnbcrt30450n1example".into()),
            bridge_incoming_msat: Some(3_045_000),
            bridge_outgoing_msat: Some(3_000_000),
            bridge_spread: Some(0.015),
            bridge_cltv_delta: Some(938),
            bridge_status: Some(status.into()),
            settled_at: None,
        }
    }

    #[test]
    fn bridge_status_json_maps_each_status() {
        let now = chrono::Utc::now();
        let cases = [
            ("quoted", false, 10, "waiting"),
            ("quoted", false, -1, "expired"),
            ("funded", false, -1, "funded"),
            ("paid", true, -1, "settled"),
            ("expired", false, -1, "expired"),
            ("refunded", false, -1, "refunded"),
            ("failed", false, 10, "failed"),
        ];
        for (stored, paid, mins, want) in cases {
            let v = bridge_status_json(&row(stored, paid, mins), now);
            assert_eq!(v["status"], want, "{stored}");
            assert_eq!(v["mode"], "bridge");
            assert_eq!(
                v["paid_via"],
                if paid { json!("bridge") } else { Value::Null }
            );
        }
    }

    #[test]
    fn just_expired_quote_still_waits_for_the_watcher() {
        let now = chrono::Utc::now();
        let mut p = row("quoted", false, 0);
        p.expires_at = now - chrono::Duration::seconds(5);
        assert_eq!(bridge_status_json(&p, now)["status"], "waiting");
        p.expires_at = now - chrono::Duration::seconds(EXPIRED_GRACE_S + 1);
        assert_eq!(bridge_status_json(&p, now)["status"], "expired");
    }

    #[test]
    fn amounts_show_what_client_pays_and_lawyer_gets() {
        let v = generate_json(&row("quoted", false, 10));
        assert_eq!(v["amount_sats"], 3_045);
        assert_eq!(v["lawyer_receives_sats"], 3_000);
        assert_eq!(v["bridge_fee_sats"], 45);
        assert_eq!(v["mode"], "bridge");
    }

    const PIN: &str = "CE:D3:3A:76:E0:90:E6:86:DE:09:EC:FD:21:EC:B3:93:14:66:C6:D3:E4:AF:51:64:EF:E2:95:39:8B:98:3C:4A";
    const MAC: &str = "0201036C6E6402F801030A10";

    fn code(url: &str, cert: Option<&str>) -> String {
        use base64::Engine;
        let v = json!({"cert": cert, "label": "Laptop bridge", "macaroon": "0201036c6e64",
                       "node": "03ab", "url": url, "v": 1});
        format!(
            "lfbridge:{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string())
        )
    }

    fn input() -> SettingsInput {
        SettingsInput {
            bridge_code: code("https://127.0.0.1:18280", Some(PIN)),
            recv_node_url: "https://127.0.0.1:18281/".into(),
            recv_tls_cert_sha256: PIN.to_lowercase(),
            recv_invoice_macaroon: MAC.into(),
            enabled: true,
        }
    }

    #[tokio::test]
    async fn turning_the_bridge_off_skips_the_address_check() {
        let mut off = input();
        off.enabled = false;
        let checked = check_settings(&off, false).unwrap();
        let code = checked.code.clone().unwrap();
        assert!(check_saved_hosts(&checked, &code).await.is_ok());

        let checked = check_settings(&input(), false).unwrap();
        let e = check_saved_hosts(&checked, &code).await.unwrap_err();
        assert_eq!(e.code, "BRIDGE_URL_PRIVATE");
    }

    fn refused(i: &SettingsInput, has_row: bool) -> &'static str {
        check_settings(i, has_row).unwrap_err().code
    }

    #[test]
    fn good_settings_are_normalised() {
        let c = check_settings(&input(), false).unwrap();
        assert_eq!(c.recv_url, "https://127.0.0.1:18281");
        assert_eq!(c.recv_fp, PIN, "the 145 CHECK only takes upper case");
        assert_eq!(c.recv_mac.as_deref(), Some("0201036c6e6402f801030a10"));
        assert!(c.code.is_some() && c.enabled);
    }

    #[test]
    fn bad_fields_are_refused_with_their_own_code() {
        let mut i = input();
        i.bridge_code = "lfbridgeXYZ".into();
        assert_eq!(refused(&i, false), "BRIDGE_CODE_INVALID");

        let mut i = input();
        let onion = format!("https://{}.onion", "a".repeat(56));
        i.bridge_code = code(&onion, None);
        assert_eq!(refused(&i, false), "BRIDGE_ONION_UNSUPPORTED");

        let mut i = input();
        i.recv_node_url = "http://127.0.0.1:18281".into();
        assert_eq!(refused(&i, false), "RECV_URL_INVALID");

        let mut i = input();
        i.recv_node_url = onion;
        assert_eq!(refused(&i, false), "BRIDGE_ONION_UNSUPPORTED");

        let mut i = input();
        i.recv_tls_cert_sha256 = "CE:D3".into();
        assert_eq!(refused(&i, false), "RECV_PIN_INVALID");

        let mut i = input();
        i.recv_invoice_macaroon = "not hex".into();
        assert_eq!(refused(&i, false), "RECV_MACAROON_INVALID");
    }

    #[test]
    fn blank_secrets_are_required_first_then_kept() {
        let mut i = input();
        i.bridge_code.clear();
        assert_eq!(refused(&i, false), "BRIDGE_CODE_REQUIRED");
        i.bridge_code = input().bridge_code;
        i.recv_invoice_macaroon = "  ".into();
        assert_eq!(refused(&i, false), "RECV_MACAROON_REQUIRED");

        i.bridge_code.clear();
        let kept = check_settings(&i, true).unwrap();
        assert!(kept.code.is_none() && kept.recv_mac.is_none());
    }

    #[test]
    fn settings_view_never_carries_a_secret() {
        let stored = StoredView {
            enabled: true,
            code_enc: vec![1, 2, 3],
            recv_url: "https://127.0.0.1:18281".into(),
            recv_fp: Some(PIN.into()),
            last_health_check_at: None,
            updated_at: chrono::Utc::now(),
        };
        let decoded = decode_bridge_code(&code("https://127.0.0.1:18280", Some(PIN))).unwrap();
        let text = settings_view(&stored, Some(&decoded)).to_string();
        assert!(text.contains("Laptop bridge") && text.contains("18280"));
        for secret in ["macaroon", "bridge_code", "0201036c6e64", "code_enc"] {
            assert!(!text.contains(secret), "{secret} leaked");
        }
    }

    #[test]
    fn probe_answer_needs_bridge_node_and_fee() {
        let node_ok: Result<(), BridgeError> = Ok(());
        let a = probe_answer(&Ok(info(true)), &node_ok, Some(3_000));
        assert_eq!(a["ok"], true);
        assert_eq!(
            (a["bridge"]["min_sats"].clone(), a["fee"]["ok"].clone()),
            (json!(1_000), json!(true))
        );

        let a = probe_answer(&Ok(info(true)), &node_ok, Some(500));
        assert_eq!(
            (a["ok"].clone(), a["fee"]["code"].clone()),
            (json!(false), json!("FEE_TOO_LOW"))
        );

        let a = probe_answer(&Ok(info(false)), &node_ok, Some(3_000));
        assert_eq!(a["bridge"]["code"], "price_unavailable");
        assert!(a["fee"].is_null() && a["ok"] == false);

        let key_refused = Err(refuse("RECV_KEY_REFUSED", "no"));
        let a = probe_answer(&Ok(info(true)), &key_refused, Some(3_000));
        assert_eq!(
            (a["ok"].clone(), a["node"]["code"].clone()),
            (json!(false), json!("RECV_KEY_REFUSED"))
        );
    }
}
