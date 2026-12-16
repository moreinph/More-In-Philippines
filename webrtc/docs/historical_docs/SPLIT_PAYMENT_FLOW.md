# Split Payment (Two-Invoice Lightning) Implementation

> **⚠️ SUPERSEDED / NEVER BUILT:** This design was never implemented — no `split_payment.rs` handler or `/generate-split-payment`/`/check-split-payment` routes exist in the codebase. It was superseded by the tiered LUD-21/NWC/NIP-57 direct-payment architecture (see `webrtc/docs/payments/WALLET_PAYMENT_SETUP.md` for the current, accurate design and `webrtc/docs/historical_docs/PAYMENT_FUND_FLOW.md` for the fund-flow model). Kept for historical design reference only.

## Overview

The **split payment** system enables non-custodial Lightning payments for legal consultations. Instead of routing all funds through the platform's BTCPay node, clients pay two separate BOLT11 invoices simultaneously:

1. **Attorney Invoice** — A BOLT11 issued by the **lawyer's own Lightning wallet**. The client pays this directly to the lawyer; the platform never touches these funds.
2. **Platform Fee Invoice** — A BTCPay invoice for the platform's service fee (typically 10% of the consultation fee). The client pays this to the platform via BTCPay.

This design eliminates the ~60-second custody window and ensures the platform only ever receives the fee it's entitled to.

---

## Architecture

### Key Components

| Component | Purpose | Location |
|-----------|---------|----------|
| `split_payment_sessions` table | Track attorney + platform invoice state | `webrtc/db/dump.sql` |
| `fetch_lnurl_invoice()` | Resolve LNURL and fetch BOLT11 + LUD-21 verify URL | `paywall/src/services/btcpay.rs` |
| `split_payment.rs` handler | Generate split payment & check payment status | `paywall/src/handlers/split_payment.rs` |
| `SplitPaymentModal` | Two-QR UI in the client booking flow | React component (modifies existing `LightningPaymentModal.tsx`) |

---

## Payment Flow

### 1. Client Initiates Booking

```
Client → [Select Lawyer + Date/Time] → [Choose Lightning Payment]
```

The client selects a lawyer and time slot, then chooses the Lightning payment method from the booking modal.

---

### 2. Generate Split Payment Session

**Request:**
```
GET /generate-split-payment?lawyer_id={id}
```

**Backend logic:**
1. Fetch lawyer's `lightning_contact` and `consultation_fee_sats` from the database.
2. Calculate platform fee: `platform_fee_sats = ceil(consultation_fee_sats * PLATFORM_FEE_PERCENTAGE / 100)`.
3. Call `fetch_lnurl_invoice()` with the lawyer's Lightning wallet address and consultation fee.
   - Resolves the LNURL endpoint (supports Lightning Address, bech32 LNURL, or HTTPS URL).
   - Fetches metadata from the endpoint.
   - Requests a BOLT11 invoice for the consultation fee.
   - Captures the optional LUD-21 `verify` URL (if the lawyer's wallet supports it).
4. Create a BTCPay invoice for the **platform fee only** via `create_lightning_invoice()`.
5. Store the session in `split_payment_sessions` with both invoices and metadata.
6. Render both invoices as QR codes and return to client.

**Response:**
```json
{
  "session_id": 123,
  "attorney_invoice": "lnbc1000u...",
  "attorney_fee_sats": 1000,
  "attorney_qr": "<svg>...</svg>",
  "attorney_verify": true,
  "platform_invoice": "lnbc100u...",
  "platform_fee_sats": 100,
  "platform_qr": "<svg>...</svg>",
  "expires_at": "2026-06-30T10:05:00"
}
```

---

### 3. Client Scans & Pays Both QRs

The frontend displays **two QR codes side-by-side**:

- **Attorney** (Step 1) — pays the lawyer's consultation fee directly.
- **Platform Fee** (Step 2) — pays the platform's 10% fee.

The client can pay in any order. Both invoices must be paid for the meeting link to be released (see step 4).

---

### 4. Check Payment Status (Polling)

**Request (polled every 3 seconds):**
```
GET /check-split-payment?session_id=123
```

**Backend logic:**

1. **Fetch session state** — retrieve both invoices and payment flags.

2. **Check expiration** — if `expires_at` has passed and platform not paid → return `expired: true`.

3. **Check attorney payment (if LUD-21 supported)** — if the lawyer's wallet exposes a `verify` URL:
   - GET the verify URL and parse the JSON response.
   - If `settled == true` → update `attorney_paid = TRUE` in the database.

4. **Check platform payment** — call `check_lightning_invoice()` on the platform invoice:
   - If `status == "Paid"` → update `platform_paid = TRUE, platform_paid_at = now` in the database.
   - If `status == "Expired"` → return `expired: true`.

5. **Apply release rule** — the meeting link is released when:
   ```
   release_ok = platform_paid && (!has_verify_url || attorney_paid)
   ```
   - **If the lawyer's wallet supports LUD-21:** both the platform fee AND attorney payment must be confirmed.
   - **If the lawyer's wallet does NOT support LUD-21:** only the platform fee needs to confirm.
   
   If `release_ok` and meeting link not yet released, update `meeting_link_released = TRUE`.

**Response:**
```json
{
  "platform_paid": true,
  "attorney_paid": true,
  "expired": false,
  "meeting_link": "https://meet.jit.si/session-123",
  "expires_in_secs": 145
}
```

---

### 5. Meeting Link Released & Booking Confirmed

Once the meeting link arrives in the response, the client:
1. Automatically books the slot in the database (via `/add_booked_slot`).
2. Sends a Nostr DM to the lawyer notifying them of the session.
3. Displays a success screen and redirects to the session page.

---

## Data Model

### `split_payment_sessions` Table

| Column | Type | Notes |
|--------|------|-------|
| `id` | SERIAL PRIMARY KEY | Session identifier |
| `lawyer_id` | INTEGER NOT NULL | Foreign key to `users` |
| `attorney_invoice` | TEXT NOT NULL | BOLT11 from lawyer's wallet |
| `attorney_payment_hash` | TEXT (nullable) | Not used (attorney tracked via LUD-21 verify URL) |
| `attorney_wallet` | TEXT NOT NULL | Lawyer's Lightning address |
| `attorney_fee_sats` | INTEGER NOT NULL | Consultation fee (paid directly to lawyer) |
| `attorney_verify_url` | TEXT (nullable) | LUD-21 verify URL (if supported by lawyer's wallet) |
| `platform_invoice` | TEXT NOT NULL | BOLT11 from platform's BTCPay |
| `platform_payment_hash` | TEXT NOT NULL | Payment hash for platform invoice |
| `platform_fee_sats` | INTEGER NOT NULL | 10% platform fee |
| `attorney_paid` | BOOLEAN | Whether attorney payment verified via LUD-21 |
| `platform_paid` | BOOLEAN | Whether platform invoice confirmed via BTCPay |
| `platform_paid_at` | TIMESTAMP | Timestamp of platform payment confirmation |
| `meeting_link_released` | BOOLEAN | Whether the meeting link has been released |
| `created_at` | TIMESTAMP | Session creation time |
| `expires_at` | TIMESTAMP | Session expiry (typically +5 minutes) |

---

## Key Design Decisions

### 1. Non-Custodial Lawyer Payment

The attorney invoice is **fetched at generation time** from the lawyer's own LNURL endpoint, not created by the platform. This ensures:
- The platform never holds the lawyer's funds.
- Settlement is direct: client → lawyer's wallet.
- The lawyer retains control and visibility.

### 2. LUD-21 Verify for Attorney Confirmation

When the lawyer's wallet supports LUD-21, we use the optional `verify` URL returned by the LNURL callback to confirm payment was received. This avoids a second LNURL round-trip and provides cryptographic proof.

For wallets without LUD-21 support, we fall back to releasing the link on the platform fee alone, trusting the lawyer to verify externally.

### 3. 5-Minute Session Expiry

Both invoices expire in 5 minutes. This balances:
- User experience (enough time to scan and pay).
- Stale session cleanup (expired sessions are not polled further).

### 4. Platform Fee Gate

The meeting link is always gated on **the platform fee confirmation**. This ensures:
- The platform always receives revenue for brokering the session.
- Session integrity is maintained.

---

## Endpoints

### `GET /generate-split-payment?lawyer_id={id}`

**Returns:**
- Two BOLT11 invoices (attorney + platform) as QR codes.
- Session ID for polling.
- Expiry time.

**Errors:**
- `400 Bad Request` — Lawyer has no Lightning wallet configured.
- `502 Bad Gateway` — Cannot reach lawyer's LNURL endpoint.
- `500 Internal Server Error` — BTCPay or database error.

---

### `GET /check-split-payment?session_id={id}`

**Returns:**
- Payment status for both invoices.
- Meeting link (if release rule satisfied).
- Time remaining until expiry.

**Errors:**
- `404 Not Found` — Session doesn't exist.
- `500 Internal Server Error` — Database error.

---

## Frontend Integration

### Modified Component: `LightningPaymentModal.tsx`

The existing modal's Lightning branch now:

1. **Calls** `/generate-split-payment` instead of `/generate-invoice`.
2. **Renders two QR panels** (attorney + platform fee) with per-leg status badges.
3. **Polls** `/check-split-payment` every 3 seconds.
4. **Triggers success** when `meeting_link` arrives in the response.

All booking logic (terms agreement, slot booking, lawyer Nostr DM) remains unchanged and executes on success.

---

## Security & Trust Model

| Scenario | Handling |
|----------|----------|
| Lawyer's LNURL endpoint down | Return 502 error; client can retry. |
| Lawyer's wallet lacks LUD-21 | Fall back to platform-fee-only gate (client can skip attorney payment). |
| Client pays only attorney, skips platform fee | Session expires unpaid; no meeting link issued. |
| BTCPay down | Polling returns error; client retries; session still valid until expiry. |
| Session expires | Both invoices become invalid; client must regenerate session. |

---

## Testing Checklist

- [ ] `cargo build` in `paywall/` compiles cleanly.
- [ ] Database schema updated (run migrations on test DB).
- [ ] `/generate-split-payment?lawyer_id=1` returns two valid BOLT11s.
- [ ] Decode attorney invoice and confirm destination is lawyer's node, not platform's.
- [ ] `/check-split-payment?session_id=1` returns correct initial state.
- [ ] Paying only platform fee on a lawyer **without** LUD-21 → meeting link releases.
- [ ] Paying only platform fee on a lawyer **with** LUD-21 → meeting link stays null.
- [ ] Paying both invoices on a lawyer **with** LUD-21 → meeting link releases.
- [ ] Letting session expire → `expired: true` returned.
- [ ] Frontend modal displays two QRs and books slot on success.
- [ ] Existing `/generate-invoice` (legacy path) still works unaffected.
- [ ] On-chain booking path still works unaffected.
- [ ] Pro-bono path still works unaffected.

---

## Troubleshooting

### Lawyer's LNURL Not Reachable
- **Symptom:** `/generate-split-payment` returns 502.
- **Check:** Lawyer's Lightning address/LNURL endpoint is correct and the wallet is online.
- **Fix:** Update lawyer's `lightning_contact` in the database or restart their wallet.

### Attorney Invoice Never Confirms
- **Symptom:** `attorney_paid` stays false even after paying.
- **Likely cause:** Lawyer's wallet doesn't support LUD-21 verify (or doesn't expose it).
- **Expected:** On wallets without LUD-21, `attorney_paid` remains `null` in the response; meeting link releases on platform fee alone.

### Platform Fee Invoice Stuck "Unpaid"
- **Symptom:** `/check-split-payment` never returns `platform_paid: true`.
- **Check:** Confirm payment reached the platform's BTCPay node.
- **Debug:** Verify `BTCPAY_URL`, `BTCPAY_API_KEY`, `BTCPAY_STORE_ID` are correct.

### Session Expires Too Fast
- **Symptom:** Clients report 5-minute window is too short.
- **Fix:** Increase `expires_at` calculation (currently `CURRENT_TIMESTAMP + INTERVAL '5 minutes'`).

---

## Future Enhancements

1. **Multiple invoices per session** — allow clients to pay for multiple consultations in one session.
2. **Overpayment handling** — automatically refund if client pays more than `platform_fee + attorney_fee`.
3. **Attorney-side confirmation webhook** — push notifications to the lawyer when attorney payment is confirmed.
4. **Settlement report** — generate monthly reports of platform fees collected.
