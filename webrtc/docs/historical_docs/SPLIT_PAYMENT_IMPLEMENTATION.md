# Split Payment Implementation Plan

> **⚠️ SUPERSEDED / NEVER BUILT:** This design was never implemented — no `split_payment.rs` handler or `/generate-split-payment`/`/check-split-payment` routes exist in the codebase. It was superseded by the tiered LUD-21/NWC/NIP-57 direct-payment architecture (see `webrtc/docs/payments/WALLET_PAYMENT_SETUP.md` for the current, accurate design and `webrtc/docs/historical_docs/PAYMENT_FUND_FLOW.md` for the fund-flow model). Kept for historical design reference only.

## Context

The current Lightning payment flow routes all funds through the platform's BTCPay node before forwarding the attorney's share — giving the platform a ~60-second custody window over money it has no business holding. This plan replaces that with a **two-invoice split payment** where the client pays the attorney directly.

**What changes:** Instead of the client paying one invoice to the platform and the platform forwarding the attorney's share, the client pays two separate BOLT11 invoices:

- Invoice 1 → Attorney's wallet **directly** (consultation fee via LNURL — platform never holds these funds)
- Invoice 2 → Platform's BTCPay (10% platform fee only)

The key shift: the LNURL fetch moves from **payout time** to **invoice generation time**. The platform fetches a BOLT11 from the lawyer's wallet upfront and hands both QR codes to the client simultaneously.

**What stays the same:** On-chain Bitcoin flow is unchanged. The existing `btcpay_onchain_payments` table, `handlers/btcpay_onchain.rs`, and `services/forwarder.rs` (on-chain path) remain untouched. Pro bono flow untouched.

**Meeting link release:** When the platform fee invoice confirms via BTCPay. Attorney payment is confirmed via LNURL Verify (LUD-21) when the lawyer's wallet supports it; otherwise the platform trusts the attorney to verify their own payment before joining.

---

## Fee Calculation (Unchanged from Current Lightning Model)

```text
Attorney's consultation_fee_sats:   1,000 sats  → attorney invoice (client → lawyer directly)
Platform fee (10% surcharge):         100 sats  → platform invoice (client → BTCPay)
Total client pays:                  1,100 sats  (same as current)

Attorney receives: 1,000 sats — direct from client's wallet, platform never sees it
Platform receives:   100 sats — its own revenue only
```

---

## Phase 1: Database — New Table

**Files:** `webrtc/db/dump.sql`, `webrtc/src-rust/paywall/src/database.rs`

Add `split_payment_sessions` table. Keep the existing `invoices` table intact (legacy sessions, admin history).

Add to `dump.sql` after the `pro_bono_monthly_usage` table block:

```sql
--
-- Name: split_payment_sessions; Type: TABLE; Schema: public; Owner: auto_admin
--

CREATE TABLE public.split_payment_sessions (
    id SERIAL PRIMARY KEY,
    lawyer_id INTEGER NOT NULL,

    -- Attorney invoice (client pays directly to attorney's Lightning wallet)
    attorney_invoice         TEXT NOT NULL,
    attorney_payment_hash    TEXT NOT NULL,
    attorney_wallet          TEXT NOT NULL,
    attorney_fee_sats        INTEGER NOT NULL,
    attorney_verify_url      TEXT,

    -- Platform fee invoice (client pays to platform's BTCPay node)
    platform_invoice         TEXT NOT NULL,
    platform_payment_hash    TEXT NOT NULL,
    platform_fee_sats        INTEGER NOT NULL,

    -- Payment state
    attorney_paid            BOOLEAN DEFAULT FALSE,
    platform_paid            BOOLEAN DEFAULT FALSE,
    platform_paid_at         TIMESTAMP,
    meeting_link_released    BOOLEAN DEFAULT FALSE,

    created_at               TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at               TIMESTAMP NOT NULL
);

ALTER TABLE public.split_payment_sessions OWNER TO auto_admin;
```

Also add to the GRANT block near the bottom of `dump.sql`:
```sql
GRANT ALL ON TABLE public.split_payment_sessions TO postgres;
```

Add `create_split_payment_sessions_table()` to `database.rs` and call it from `create_tables()`:

```rust
async fn create_split_payment_sessions_table(pool: &Pool<Postgres>) -> Result<(), sqlx::Error> {
    sqlx::query(r#"
        CREATE TABLE IF NOT EXISTS split_payment_sessions (
            id SERIAL PRIMARY KEY,
            lawyer_id INTEGER NOT NULL,
            attorney_invoice TEXT NOT NULL,
            attorney_payment_hash TEXT NOT NULL,
            attorney_wallet TEXT NOT NULL,
            attorney_fee_sats INTEGER NOT NULL,
            attorney_verify_url TEXT,
            platform_invoice TEXT NOT NULL,
            platform_payment_hash TEXT NOT NULL,
            platform_fee_sats INTEGER NOT NULL,
            attorney_paid BOOLEAN DEFAULT FALSE,
            platform_paid BOOLEAN DEFAULT FALSE,
            platform_paid_at TIMESTAMP,
            meeting_link_released BOOLEAN DEFAULT FALSE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            expires_at TIMESTAMP NOT NULL
        )
    "#)
    .execute(pool)
    .await?;
    println!("🗃️  Verified: 'split_payment_sessions' table is ready.");
    Ok(())
}
```

---

## Phase 2: Models

**File:** `webrtc/src-rust/paywall/src/models.rs`

Append to the existing file:

```rust
// ==================== Split Payment Models ====================

#[derive(Deserialize)]
pub struct SplitPaymentQuery {
    pub lawyer_id: i32,
}

#[derive(Deserialize)]
pub struct CheckSplitPaymentQuery {
    pub session_id: i32,
}

#[derive(Serialize)]
pub struct SplitPaymentResponse {
    pub session_id:        i32,
    pub attorney_invoice:  String,   // BOLT11 — client pays directly to lawyer
    pub attorney_fee_sats: i32,
    pub attorney_qr:       String,   // SVG
    pub attorney_verify:   bool,     // true if LUD-21 verify URL is available
    pub platform_invoice:  String,   // BOLT11
    pub platform_fee_sats: i32,
    pub platform_qr:       String,   // SVG
    pub expires_at:        String,   // ISO 8601
}

#[derive(Serialize)]
pub struct CheckSplitPaymentResponse {
    pub platform_paid:   bool,
    pub attorney_paid:   Option<bool>, // None = verify not supported by lawyer's wallet
    pub expired:         bool,
    pub meeting_link:    Option<String>,
    pub expires_in_secs: Option<i64>,
}
```

---

## Phase 3: Extract LNURL Invoice Helper

**File:** `webrtc/src-rust/paywall/src/services/btcpay.rs`

The LNURL resolution + BOLT11 fetch logic currently lives inside `forward_lightning_to_lawyer()` (lines 783–864). Extract it into a reusable `fetch_lnurl_invoice()` that also captures the LUD-21 verify URL.

Add before `forward_lightning_to_lawyer()`:

```rust
pub struct LnurlInvoiceResult {
    pub bolt11:     String,
    pub verify_url: Option<String>,
}

pub async fn fetch_lnurl_invoice(
    http_client: &reqwest::Client,
    wallet: &str,
    amount_sats: i32,
) -> Result<LnurlInvoiceResult, String> {
    let endpoint = resolve_lnurl_endpoint(wallet)?;
    let msats = amount_sats as i64 * 1000;

    // Step 1: Fetch LNURL pay metadata
    let info_resp = http_client.get(&endpoint).send().await
        .map_err(|e| format!("Failed to reach LNURL endpoint '{}': {}", endpoint, e))?;
    let info_status = info_resp.status();
    let info_body = info_resp.text().await.unwrap_or_default();

    if !info_status.is_success() {
        return Err(format!("LNURL endpoint returned HTTP {}: {}", info_status,
            &info_body[..info_body.len().min(200)]));
    }

    let info: serde_json::Value = serde_json::from_str(&info_body).map_err(|_| {
        let preview = &info_body[..info_body.len().min(150)];
        if info_body.contains("</html>") || info_body.contains("<html") {
            format!("LNURL endpoint returned HTML — lawyer's Lightning server may be down.\nURL: {}\nPreview: {}", endpoint, preview)
        } else {
            format!("LNURL endpoint did not return JSON.\nURL: {}\nGot: {}", endpoint, preview)
        }
    })?;

    let callback = info.get("callback")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("LNURL response missing 'callback'. Got: {}", info))?;

    if let (Some(min), Some(max)) = (
        info.get("minSendable").and_then(|v| v.as_i64()),
        info.get("maxSendable").and_then(|v| v.as_i64()),
    ) {
        if msats < min || msats > max {
            return Err(format!("Amount {}msats outside LNURL limits: min={} max={}", msats, min, max));
        }
    }

    // Step 2: Request BOLT11 from callback
    let sep = if callback.contains('?') { "&" } else { "?" };
    let cb_url = format!("{}{}amount={}", callback, sep, msats);

    let inv_resp = http_client.get(&cb_url).send().await
        .map_err(|e| format!("LNURL callback request failed: {}", e))?;
    let inv_status = inv_resp.status();
    let inv_body = inv_resp.text().await.unwrap_or_default();

    if !inv_status.is_success() {
        return Err(format!("LNURL callback returned HTTP {}: {}", inv_status, inv_body));
    }

    let inv_json: serde_json::Value = serde_json::from_str(&inv_body).map_err(|_| {
        format!("LNURL callback did not return JSON: '{}'", &inv_body[..inv_body.len().min(120)])
    })?;

    let bolt11 = inv_json.get("pr")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("LNURL callback missing 'pr'. Got: {}", inv_json))?
        .to_string();

    // LUD-21: capture verify URL if present
    let verify_url = inv_json.get("verify")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Ok(LnurlInvoiceResult { bolt11, verify_url })
}
```

Then update `forward_lightning_to_lawyer()` to call this helper instead of duplicating the LNURL fetch logic. Replace lines 783–864 with:

```rust
let result = fetch_lnurl_invoice(http_client, lawyer_wallet, amount_sats).await?;
let lawyer_bolt11 = result.bolt11;
println!("📄 Got lawyer invoice: {}...", &lawyer_bolt11[..lawyer_bolt11.len().min(30)]);
```

---

## Phase 4: Handler — `split_payment.rs`

**New file:** `webrtc/src-rust/paywall/src/handlers/split_payment.rs`

```rust
use actix_web::{get, web, HttpResponse, Responder};
use qrcode::{render::svg, QrCode};
use serde_json::json;
use sqlx::Row;

use crate::config::Config;
use crate::database::Database;
use crate::models::{CheckSplitPaymentQuery, SplitPaymentQuery, SplitPaymentResponse};
use crate::services::btcpay as btcpay_service;

#[get("/generate-split-payment")]
pub async fn generate_split_payment(
    config: web::Data<Config>,
    db: web::Data<Database>,
    query: web::Query<SplitPaymentQuery>,
) -> impl Responder {
    let lawyer_id = query.lawyer_id;

    // 1. Fetch lawyer details
    let lawyer_row = sqlx::query(
        "SELECT lightning_contact, consultation_fee_sats FROM users WHERE id = $1"
    )
    .bind(lawyer_id)
    .fetch_optional(&db.pool)
    .await;

    let (lawyer_wallet, consultation_fee_sats) = match lawyer_row {
        Ok(Some(row)) => {
            let wallet: String = row.get::<String, _>("lightning_contact").trim().to_string();
            let fee: i32 = row.try_get("consultation_fee_sats").unwrap_or(1000);
            (wallet, fee)
        }
        _ => return HttpResponse::NotFound().json(json!({"error": "Lawyer not found"})),
    };

    if lawyer_wallet.is_empty() {
        return HttpResponse::BadRequest().json(json!({
            "error": "Lawyer has no Lightning wallet configured"
        }));
    }

    // 2. Calculate fees
    let platform_fee_sats =
        ((consultation_fee_sats as f64) * (config.platform_fee_percentage / 100.0)).ceil() as i32;

    // 3. Fetch attorney BOLT11 directly from lawyer's LNURL
    let lnurl_result = match btcpay_service::fetch_lnurl_invoice(
        &config.http_client,
        &lawyer_wallet,
        consultation_fee_sats,
    ).await {
        Ok(r) => r,
        Err(e) => return HttpResponse::BadGateway().json(json!({
            "error": format!("Could not reach lawyer's Lightning wallet: {}", e)
        })),
    };

    let attorney_bolt11 = lnurl_result.bolt11;
    let attorney_verify_url = lnurl_result.verify_url;

    // Extract payment hash from attorney BOLT11
    let attorney_payment_hash = match extract_payment_hash(&attorney_bolt11) {
        Ok(h) => h,
        Err(e) => return HttpResponse::InternalServerError().json(json!({
            "error": format!("Failed to parse attorney invoice: {}", e)
        })),
    };

    // 4. Create platform fee invoice via BTCPay
    let btcpay = config.btcpay_client();
    let (platform_bolt11, platform_payment_hash) = match btcpay.create_lightning_invoice(
        platform_fee_sats,
        &format!("MIL - Online platform fee ({}% of {} sats)", config.platform_fee_percentage, consultation_fee_sats),
        300,
    ).await {
        Ok(r) => r,
        Err(e) => return HttpResponse::InternalServerError().json(json!({
            "error": format!("Failed to create platform invoice: {}", e)
        })),
    };

    // 5. Store session
    let row = sqlx::query(
        r#"
        INSERT INTO split_payment_sessions (
            lawyer_id, attorney_invoice, attorney_payment_hash, attorney_wallet,
            attorney_fee_sats, attorney_verify_url,
            platform_invoice, platform_payment_hash, platform_fee_sats,
            expires_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                CURRENT_TIMESTAMP + INTERVAL '5 minutes')
        RETURNING id, expires_at
        "#
    )
    .bind(lawyer_id)
    .bind(&attorney_bolt11)
    .bind(&attorney_payment_hash)
    .bind(&lawyer_wallet)
    .bind(consultation_fee_sats)
    .bind(&attorney_verify_url)
    .bind(&platform_bolt11)
    .bind(&platform_payment_hash)
    .bind(platform_fee_sats)
    .fetch_one(&db.pool)
    .await;

    let row = match row {
        Ok(r) => r,
        Err(e) => {
            eprintln!("Failed to store split payment session: {:?}", e);
            return HttpResponse::InternalServerError().json(json!({"error": "Failed to store session"}));
        }
    };

    let session_id: i32 = row.get("id");
    let expires_at: chrono::NaiveDateTime = row.get("expires_at");

    // 6. Generate QR SVGs
    let attorney_qr = QrCode::new(attorney_bolt11.as_bytes())
        .map(|c| c.render::<svg::Color>().min_dimensions(240, 240).build())
        .unwrap_or_default();

    let platform_qr = QrCode::new(platform_bolt11.as_bytes())
        .map(|c| c.render::<svg::Color>().min_dimensions(240, 240).build())
        .unwrap_or_default();

    HttpResponse::Ok().json(SplitPaymentResponse {
        session_id,
        attorney_invoice: attorney_bolt11,
        attorney_fee_sats: consultation_fee_sats,
        attorney_qr,
        attorney_verify: attorney_verify_url.is_some(),
        platform_invoice: platform_bolt11,
        platform_fee_sats,
        platform_qr,
        expires_at: expires_at.format("%Y-%m-%dT%H:%M:%S").to_string(),
    })
}

#[get("/check-split-payment")]
pub async fn check_split_payment(
    config: web::Data<Config>,
    db: web::Data<Database>,
    query: web::Query<CheckSplitPaymentQuery>,
) -> impl Responder {
    let session_id = query.session_id;

    // 1. Fetch session
    let row = sqlx::query(
        r#"
        SELECT attorney_verify_url, attorney_paid, platform_paid,
               meeting_link_released, platform_payment_hash,
               EXTRACT(EPOCH FROM (expires_at - CURRENT_TIMESTAMP))::BIGINT AS expires_in_secs
        FROM split_payment_sessions
        WHERE id = $1
        "#
    )
    .bind(session_id)
    .fetch_optional(&db.pool)
    .await;

    let row = match row {
        Ok(Some(r)) => r,
        Ok(None) => return HttpResponse::NotFound().json(json!({"error": "Session not found"})),
        Err(e) => {
            eprintln!("DB error in check-split-payment: {:?}", e);
            return HttpResponse::InternalServerError().json(json!({"error": "Database error"}));
        }
    };

    let expires_in_secs: i64 = row.try_get("expires_in_secs").unwrap_or(0);
    let already_paid: bool = row.get("platform_paid");
    let meeting_released: bool = row.get("meeting_link_released");
    let attorney_paid_db: bool = row.get("attorney_paid");
    let verify_url: Option<String> = row.get("attorney_verify_url");

    // 2. Already expired and unpaid
    if expires_in_secs <= 0 && !already_paid {
        return HttpResponse::Ok().json(json!({
            "platform_paid": false,
            "attorney_paid": null,
            "expired": true,
            "meeting_link": null,
            "expires_in_secs": 0
        }));
    }

    // 3. Already done
    if already_paid && meeting_released {
        return HttpResponse::Ok().json(json!({
            "platform_paid": true,
            "attorney_paid": attorney_paid_db,
            "expired": false,
            "meeting_link": format!("https://meet.jit.si/session-{}", session_id),
            "expires_in_secs": expires_in_secs
        }));
    }

    // 4. Check attorney payment via LUD-21 verify URL (if supported)
    let mut attorney_paid_now = attorney_paid_db;
    if !attorney_paid_db {
        if let Some(ref url) = verify_url {
            if let Ok(resp) = config.http_client.get(url).send().await {
                if let Ok(body) = resp.json::<serde_json::Value>().await {
                    if body.get("settled").and_then(|v| v.as_bool()).unwrap_or(false) {
                        attorney_paid_now = true;
                        sqlx::query(
                            "UPDATE split_payment_sessions SET attorney_paid = TRUE WHERE id = $1"
                        )
                        .bind(session_id)
                        .execute(&db.pool)
                        .await
                        .ok();
                    }
                }
            }
        }
    }

    // 5. Check platform invoice via BTCPay
    let platform_payment_hash: String = row.get("platform_payment_hash");
    let btcpay = config.btcpay_client();

    match btcpay.check_lightning_invoice(&platform_payment_hash).await {
        Ok(status) if status.status == "Paid" => {
            sqlx::query(
                r#"UPDATE split_payment_sessions
                   SET platform_paid = TRUE, platform_paid_at = CURRENT_TIMESTAMP,
                       meeting_link_released = TRUE
                   WHERE id = $1 AND platform_paid = FALSE"#
            )
            .bind(session_id)
            .execute(&db.pool)
            .await
            .ok();

            HttpResponse::Ok().json(json!({
                "platform_paid": true,
                "attorney_paid": if verify_url.is_some() { json!(attorney_paid_now) } else { json!(null) },
                "expired": false,
                "meeting_link": format!("https://meet.jit.si/session-{}", session_id),
                "expires_in_secs": expires_in_secs
            }))
        }
        Ok(status) if status.status == "Expired" => {
            HttpResponse::Ok().json(json!({
                "platform_paid": false,
                "attorney_paid": null,
                "expired": true,
                "meeting_link": null,
                "expires_in_secs": 0
            }))
        }
        _ => {
            HttpResponse::Ok().json(json!({
                "platform_paid": false,
                "attorney_paid": if verify_url.is_some() { json!(attorney_paid_now) } else { json!(null) },
                "expired": false,
                "meeting_link": null,
                "expires_in_secs": expires_in_secs
            }))
        }
    }
}

fn extract_payment_hash(bolt11: &str) -> Result<String, String> {
    use lightning_invoice::Bolt11Invoice;
    let invoice: Bolt11Invoice = bolt11.parse()
        .map_err(|e| format!("Invalid BOLT11: {:?}", e))?;
    Ok(hex::encode(invoice.payment_hash().as_ref()))
}
```

> **Note on `extract_payment_hash`:** Requires `lightning-invoice` and `hex` crates in `paywall/Cargo.toml`. If those aren't already present, check `webrtc/src-rust/Cargo.toml` for existing dependencies — the main backend may already use them. Alternatively, extract the hash via the BTCPay invoice creation response (BTCPay returns the payment hash when creating an invoice) — use that for the attorney invoice by creating it through BTCPay as a "held" invoice, or simply store the full BOLT11 and skip hash-based lookup (the verify URL makes the hash unnecessary for the attorney side).

---

## Phase 5: Wire Routes

**File:** `webrtc/src-rust/paywall/src/handlers/mod.rs` — add:
```rust
pub mod split_payment;
```

**File:** `webrtc/src-rust/paywall/src/main.rs` — add to `configure_routes()`:
```rust
use crate::handlers::split_payment;

// in configure_routes():
.service(split_payment::generate_split_payment)
.service(split_payment::check_split_payment)
```

---

## Phase 6: Frontend — `SplitPayment.tsx`

**New file:** `webrtc/src/components/Client/Payment/SplitPayment.tsx`

```tsx
import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { PAYWALL_URL } from '../../../config/api';

interface SplitPaymentSession {
  session_id: number;
  attorney_invoice: string;
  attorney_fee_sats: number;
  attorney_qr: string;
  attorney_verify: boolean;
  platform_invoice: string;
  platform_fee_sats: number;
  platform_qr: string;
  expires_at: string;
}

interface SplitPaymentProps {
  lawyerId: number;
  onSuccess: (meetingLink: string) => void;
}

export default function SplitPayment({ lawyerId, onSuccess }: SplitPaymentProps) {
  const [session, setSession] = useState<SplitPaymentSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [platformPaid, setPlatformPaid] = useState(false);
  const [attorneyPaid, setAttorneyPaid] = useState<boolean | null>(null);
  const [expiresInSecs, setExpiresInSecs] = useState<number>(300);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    generateSession();
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [lawyerId]);

  async function generateSession() {
    setLoading(true);
    setError(null);
    try {
      const { data } = await axios.get<SplitPaymentSession>(
        `${PAYWALL_URL}/generate-split-payment?lawyer_id=${lawyerId}`
      );
      setSession(data);
      setExpiresInSecs(300);
      startPolling(data.session_id);
    } catch (e: any) {
      setError(e.response?.data?.error ?? 'Failed to generate payment session');
    } finally {
      setLoading(false);
    }
  }

  function startPolling(sessionId: number) {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(async () => {
      try {
        const { data } = await axios.get(
          `${PAYWALL_URL}/check-split-payment?session_id=${sessionId}`
        );
        if (data.expires_in_secs !== undefined) setExpiresInSecs(data.expires_in_secs);
        if (data.attorney_paid !== null) setAttorneyPaid(data.attorney_paid);
        if (data.expired) {
          setExpired(true);
          clearInterval(pollRef.current!);
        } else if (data.platform_paid && data.meeting_link) {
          setPlatformPaid(true);
          clearInterval(pollRef.current!);
          onSuccess(data.meeting_link);
        }
      } catch {}
    }, 3000);
  }

  function formatTime(secs: number) {
    const m = Math.max(0, Math.floor(secs / 60));
    const s = Math.max(0, secs % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  function copyToClipboard(text: string) {
    navigator.clipboard.writeText(text).catch(() => {});
  }

  if (loading) return <div className="text-center p-4">Generating payment invoices...</div>;
  if (error) return <div className="alert alert-danger">{error}</div>;
  if (expired) return (
    <div className="text-center p-4">
      <p className="text-danger">Session expired.</p>
      <button className="btn btn-primary" onClick={generateSession}>Generate New Invoices</button>
    </div>
  );
  if (!session) return null;

  return (
    <div className="split-payment">
      <div className="d-flex justify-content-between align-items-center mb-3">
        <h5 className="mb-0">Complete Payment</h5>
        <span className="text-muted small">Expires in {formatTime(expiresInSecs)}</span>
      </div>

      {/* Attorney invoice panel */}
      <div className={`card mb-3 ${attorneyPaid ? 'border-success' : ''}`}>
        <div className="card-body">
          <div className="d-flex justify-content-between align-items-start mb-2">
            <div>
              <h6 className="mb-0">Step 1 — Pay Attorney</h6>
              <small className="text-muted">{session.attorney_fee_sats.toLocaleString()} sats → directly to lawyer's wallet</small>
            </div>
            {session.attorney_verify
              ? <span className={`badge ${attorneyPaid ? 'bg-success' : 'bg-secondary'}`}>
                  {attorneyPaid ? 'Confirmed ✓' : 'Waiting...'}
                </span>
              : <span className="badge bg-secondary">Pay in your wallet</span>
            }
          </div>
          <div className="text-center mb-2"
            dangerouslySetInnerHTML={{ __html: session.attorney_qr }} />
          <div className="input-group input-group-sm">
            <input type="text" className="form-control font-monospace"
              value={session.attorney_invoice} readOnly />
            <button className="btn btn-outline-secondary"
              onClick={() => copyToClipboard(session.attorney_invoice)}>Copy</button>
          </div>
        </div>
      </div>

      {/* Platform fee panel */}
      <div className={`card mb-3 ${platformPaid ? 'border-success' : ''}`}>
        <div className="card-body">
          <div className="d-flex justify-content-between align-items-start mb-2">
            <div>
              <h6 className="mb-0">Step 2 — Pay Platform Fee</h6>
              <small className="text-muted">{session.platform_fee_sats.toLocaleString()} sats → MIL - Online</small>
            </div>
            <span className={`badge ${platformPaid ? 'bg-success' : 'bg-secondary'}`}>
              {platformPaid ? 'Confirmed ✓' : 'Waiting...'}
            </span>
          </div>
          <div className="text-center mb-2"
            dangerouslySetInnerHTML={{ __html: session.platform_qr }} />
          <div className="input-group input-group-sm">
            <input type="text" className="form-control font-monospace"
              value={session.platform_invoice} readOnly />
            <button className="btn btn-outline-secondary"
              onClick={() => copyToClipboard(session.platform_invoice)}>Copy</button>
          </div>
        </div>
      </div>

      <p className="text-muted small text-center">
        You may pay in any order. Meeting link is released once the platform fee confirms.
      </p>
    </div>
  );
}
```

Wire it into the existing booking flow by replacing the single-invoice component with `<SplitPayment lawyerId={...} onSuccess={(link) => navigate(link)} />`.

---

## Phase 7: Legacy Path — No Changes

`webrtc/src-rust/paywall/src/services/forwarder.rs` — untouched.

The existing `/generate-invoice` + `/check-payment` flow (using the `invoices` table) remains intact for any legacy sessions still in flight. New sessions use `split_payment_sessions` exclusively via the new endpoints.

---

## File Touch Summary

| File | Change |
| --- | --- |
| `webrtc/db/dump.sql` | Add `split_payment_sessions` table + GRANT |
| `paywall/src/database.rs` | Add `create_split_payment_sessions_table()` |
| `paywall/src/models.rs` | Add `SplitPaymentQuery`, `CheckSplitPaymentQuery`, `SplitPaymentResponse`, `CheckSplitPaymentResponse` |
| `paywall/src/services/btcpay.rs` | Add `LnurlInvoiceResult` + `fetch_lnurl_invoice()`; refactor `forward_lightning_to_lawyer()` to call it |
| `paywall/src/handlers/split_payment.rs` | **New** — `generate_split_payment` and `check_split_payment` |
| `paywall/src/handlers/mod.rs` | Add `pub mod split_payment;` |
| `paywall/src/main.rs` | Import handler + register two routes |
| `webrtc/src/components/Client/Payment/SplitPayment.tsx` | **New** — two-QR payment UI |

---

## Cargo.toml Note

`extract_payment_hash` in the handler uses `lightning-invoice` and `hex` crates for BOLT11 parsing. Check `paywall/Cargo.toml` for existing deps. If not present, add:

```toml
lightning-invoice = "0.32"
hex = "0.4"
```

Alternatively, skip attorney-side hash extraction entirely — the attorney BOLT11 is stored in full, and attorney payment is tracked via the LUD-21 verify URL (not by hash). In that case, store a placeholder hash or derive it differently.

---

## Verification Checklist

1. `cargo build` in `paywall/` — no errors
2. `cargo sqlx prepare` if any new `sqlx::query!` macros are added
3. Call `GET /generate-split-payment?lawyer_id=1` → two BOLT11s returned, both stored in DB
4. Call `GET /check-split-payment?session_id=1` before payment → `expired: false, platform_paid: false`
5. Pay platform invoice via test BTCPay → next poll returns `platform_paid: true` + meeting link
6. If lawyer's wallet supports LUD-21: verify `attorney_paid` flips to `true` independently
7. Let session expire without paying → `expired: true` returned
8. Run existing Newman/Docker Compose tests — on-chain flow must be unaffected
