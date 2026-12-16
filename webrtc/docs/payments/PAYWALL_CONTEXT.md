# Paywall Service — Current Setup & Next Steps

Context/handoff doc for the MoreInLaw - Online **paywall** microservice (Bitcoin Lightning + on-chain consultation payments). Trust the code over this doc if they diverge.

---

## 1. Where the paywall sits in the repo

MoreInLaw - Online is a monorepo, but **`webrtc/` is the only actively developed app**. The paywall is a standalone Rust (Actix Web) microservice:

```
webrtc/src-rust/paywall/          # this service
webrtc/src-rust/                   # main backend (auth, lawyers, bookings) — separate binary
webrtc/src/                        # React frontend
webrtc/db/dump.sql                 # full Postgres schema (shared DB)
webrtc/docker-compose.yaml         # test-db (postgres:16) + backend + newman
```

- Runs on **port 8084**; the frontend reaches it via `VITE_PAYWALL_SERVER_URL` (default `http://localhost:8084`).
- Shares the **same PostgreSQL** as the main backend.
- It is a **library + binary** crate (`src/lib.rs` exposes `config`, `database`, `handlers`, `models`, `services`, `utils`) so integration tests can call internals.

---

## 2. Service structure

```
src/
├── main.rs            # HTTP server, route registration, spawns background loops
├── config.rs          # env loading, http_client
├── database.rs        # PG pool init + CREATE TABLE (invoices, pro_bono_*)
├── models.rs          # request/response DTOs
├── utils.rs           # pro-bono code gen, validation
├── handlers/
│   ├── invoice.rs         # Lightning: /generate-invoice, /check-payment
│   ├── btcpay_onchain.rs  # On-chain: generate/check/list
│   └── probono.rs         # Monthly pro-bono codes
└── services/
    ├── btcpay.rs      # BTCPay Greenfield API wrapper + LNURL
    ├── invoice.rs     # expiry cleanup loop, check_expiration
    └── probono.rs     # monthly usage tracking
tests/                 # DB-backed integration tests (btcpay_db_e2e, invoice_service_e2e,
                       #   probono_service_e2e)
```

### Config / env vars (`src/config.rs`)
| Var | Purpose |
|-----|---------|
| `DATABASE_URL` | Postgres connection |

**The platform holds no store.** Every payment goes to the lawyer's own store or wallet; the old platform-custodial path was removed in December 2026.

---

## 3. Payment flows

### Lightning (custodial forward model)

> **Removed December 2026.** Nothing below in this subsection, nor the on-chain forwarder, exists any more: every payment settles to the lawyer's own wallet or store, and `/check-payment` answers `410 LEGACY_INVOICE_UNSUPPORTED` for an old custodial invoice.

1. `GET /generate-invoice?lawyer_id=` — reads the lawyer's `lightning_contact` + `consultation_fee_sats`, computes `platform_fee = ceil(fee * pct/100)`, and creates **one** BOLT11 for `consultation_fee + platform_fee` on the **platform's** BTCPay store. Returns the invoice + server-rendered QR.
2. Frontend polls `GET /check-payment?invoice_id=` every ~3s.
3. When BTCPay reports **Paid**, the invoice is marked `paid=TRUE` and the lawyer's `consultation_fee` is **forwarded** to their LNURL/Lightning Address via BTCPay `/lightning/BTC/pay` (`forward_lightning_to_lawyer`, `services/btcpay.rs`).
4. `meeting_link` is returned to the client.

> This is "brief custody": the full amount lands in the platform store, then the lawyer's cut is forwarded out. (A **non-custodial split redesign is being explored on a separate branch** — out of scope for this service as it stands.)

### On-chain
`POST /generate-onchain-payment` → BTCPay address + QR; `GET /check-onchain-payment` polls; a background forwarder (`onchain_payment_forwarder`) sends the lawyer's share to their `onchain_address` with retries.

### Pro-bono
Monthly codes (`/generate-monthly-probono-code`, `/validate-…`, `/use-…`) enforcing one free consult per user per month.

### Background loops (spawned in `main.rs`, each in a restart-wrapper)
- `cleanup_expired_invoices` — deletes **unpaid** invoices older than 5 min (every 30s).
- `onchain_payment_forwarder` — retries on-chain forwards (every 60s, cap 5).
- `lightning_payment_forwarder` — **new** (see §5): retries Lightning forwards (every 60s, cap 5).

---

## 4. Relevant DB tables (in `webrtc/db/dump.sql`)

- **`users`** — `lightning_contact`, `consultation_fee_sats` (default 1000), `onchain_address`, `is_lawyer`, `approval_status`. *Note: no endpoint currently writes the payment fields — they're set manually in the DB.*
- **`invoices`** — Lightning payments: `paid`, `forwarded_to_lawyer`, `forward_error`, `verification_attempts`, and now **`forward_attempts` + `last_forward_attempt`**.
- **`btcpay_onchain_payments`** — on-chain payments with `forward_attempts`/`last_forward_attempt`/`forward_error` (the retry pattern the Lightning path now mirrors).
- **`pro_bono_codes`**, **`pro_bono_monthly_usage`**.

---

## 5. Lightning forwarding retry (removed)

Removed in December 2026 with the forwarders and the custodial path it retried.

---

## 6. Testing

The e2e files (`btcpay_db_e2e`, `invoice_service_e2e`, `probono_service_e2e`, `bolt12_db_e2e`, `bridge_db_e2e`) are DB-backed and connect via `DATABASE_URL`.

```bash
export DATABASE_URL=postgres://user:pass@host:5432/dbname
cargo test -- --nocapture                                    # all tests, show output
```

- **No `cargo sqlx prepare` needed** — the paywall uses runtime `sqlx::query` (no compile-time macros / no `.sqlx`).
- **Clippy currently fails in this environment** due to a toolchain/dependency-cache issue (rebuilds all deps and dies on `icu_properties`/`parking_lot_core`) — unrelated to the code; `cargo build` is the reliable check here.

---

## 7. Known gaps / next steps

From the payment-system gap scan (severity in parens). Fixed by the retry work: G1 (no retry), G3 (non-idempotent forward), G4 (attempts not incremented on pre-send failures), G6 (stale error on success).

**Still open:** (G2, G5 and G8–G10 concerned the custodial forward and lapsed with its removal in December 2026.)
- **G2 (High) — paid client blocked from service.** `meeting_link` is only returned once `forwarded_to_lawyer=TRUE` (`handlers/invoice.rs`). A client who already paid is denied their meeting if the lawyer-side forward is stuck. Fix: return `meeting_link` on `paid=TRUE`. *(Deferred to keep this change scoped to the retry work.)*
- **G5 (Med) — pay result not inspected.** `pay_lightning_invoice` checks only the HTTP status, not the BTCPay payment result body (`Complete`/`Pending`/`Failed`). Verify the response shape before implementing.
- **G8 (Info)** — `maxFeePercent` hardcoded `1.0` for the Lightning forward; higher-fee routes fail. Consider making it configurable.
- **G9 (Info)** — orphan `paid AND NOT forwarded` invoices linger after the retry cap with no alerting; add visibility/admin surfacing.
- **G10 (Info)** — the platform node needs outbound liquidity ≥ `consultation_fee`; liquidity failures won't self-heal via retry.

**Prerequisite gap (separate from retry):**
- No endpoint writes `users.lightning_contact` / `onchain_address` / `consultation_fee_sats` — lawyers can't set payout details via the app (manual DB updates only). A lawyer payout-settings endpoint + UI is needed for any self-serve flow.
