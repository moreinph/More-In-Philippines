# MoreInLaw - Online — Wallet & Payment Setup

**Purpose:** Describe the full wallet setup and payment flow of the app — how a lawyer configures their wallet, how a client pays, how payment is confirmed, and what happens after — and set the direction we are steering toward.

**Scope:** Lightning Network and on-chain Bitcoin payments for lawyer consultations.

---

## 🎯 Goal Payment Flow (target design)

The direction we are building toward, in priority order:

1. **Less expenses on the development side.** Lean on battle-tested, hosted/off-the-shelf payment infrastructure instead of building and maintaining our own custody, forwarding, and reconciliation logic. Every line of bespoke payment code we delete is money and risk we no longer own.
2. **Ensure a separate instance.** Payments run on their own isolated service/instance, decoupled from the core app. A payment outage must not take down collaboration, auth, or booking — and the app's blast radius must never include a custody breach.
3. **Usage of APIs for ease of implementation.** Compose the flow out of existing, documented APIs — **BTCPay Server**, **LNURL / Lightning Address (lud16)**, LUD-21 `verify` — rather than reinventing invoice generation, resolution, or confirmation.
4. **Give lawyers instructions to set up their own BTCPay Server.** Each lawyer runs (or is guided to run) **their own** BTCPay store/instance so the invoice is issued by *their* wallet and money settles **directly to them**. The platform consumes their `lightning_contact` / on-chain address and never holds their funds. See [Appendix A](#appendix-a--lawyer-btcpay-server-setup-instructions).
5. **A 24-hour access window.** A confirmed payment grants the client a **24-hour access window** to the consultation/session. Access is time-boxed and derived from the payment, not open-ended.

> **North star:** *The consultation fee goes directly from client → lawyer. MoreInLaw - Online must never hold the lawyer's money, and must never add a surcharge on top of the lawyer's fee.*

---

## 🚫 Deletion of the Surcharge — the headline change

**We are removing the platform surcharge entirely. The client pays the lawyer's consultation fee and nothing else.**

- **What the old design charged:** a **10% platform fee** (`PLATFORM_FEE_PERCENTAGE=10`) — a surcharge *added on top* of the lawyer's rate for Lightning, and *deducted from* the received amount for on-chain (see the now-superseded [PAYMENT_FUND_FLOW.md](../historical_docs/PAYMENT_FUND_FLOW.md)).
- **What we do now / going forward:** **no surcharge.** The fee is already hardcoded to **`0`** in the live code:
  - Lightning: [`invoice.rs:60`](../../src-rust/paywall/src/handlers/invoice.rs#L60) → `platform_fee_sats = 0`
  - On-chain: [`btcpay_onchain.rs:125`](../../src-rust/paywall/src/handlers/btcpay_onchain.rs#L125) → `platform_fee_sats = 0`
- **Consequence:** `lawyer_amount == full amount received`. The client is charged **exactly** the lawyer's `consultation_fee_sats` — not a satoshi more.
- **Why this matters:** removing the surcharge is what makes the "money never touches us" goal coherent. If we take a cut on the rail, we are in the payment path and back in custody/money-transmitter territory. **No surcharge = clean client → lawyer settlement.** Any monetization must happen *outside* the payment path.

> **Action item:** the 10% surcharge described across the older docs is **obsolete**. Treat any reference to `PLATFORM_FEE_PERCENTAGE`, "10% platform fee", "attorney's share", or fee "forwarding" as scheduled for removal. The target has **one** invoice for **one** amount that goes **straight to the lawyer**.

---

## ⚠️ Current state: two architectures, and they don't match

Before the step-by-step: this repo contains **two payment designs**, and only one is wired up. Read this so you know which code is real.

| | **LIVE (built & wired today)** | **~~Two-invoice "split payment"~~ (❌ obsolete — see below)** |
|---|---|---|
| Model | **Lightning: direct client → lawyer via LNURL (Path A), custodial BTCPay fallback.** On-chain: still BTCPay custodial | Non-custodial two-invoice split — **cancelled; existed only for the fee leg** |
| Lightning | **Client pays a BOLT11 minted by the lawyer's own wallet (LNURL), settles directly to them; platform BTCPay mint→forward only as a labeled fallback for wallets without LUD-21** | Attorney LNURL invoice **+ separate 10% platform-fee invoice** |
| Confirmation | **LUD-21 `verify` for direct Lightning; BTCPay polling for the custodial fallback + on-chain** | LUD-21 `verify` + `/ack-attorney-paid` |
| **Surcharge** | **Hardcoded `0` — none** ✅ | 10% — **the reason the split existed; now deleted** |
| Booking atomicity | **Idempotent** (`add_booked_slot`, tx-scoped `ON CONFLICT (lawyer_id, start_time, end_time)`) | Idempotent, refundable, reload-safe — **the idempotency half is achieved, via a different mechanism than planned here (see [Known gaps #3](#known-gaps--action-items))** |
| Where it lives | `webrtc/src-rust/paywall/` + `db/dump.sql` | 3 docs + one **un-applied** migration `003` |

> **Update — Path A shipped (Lightning).** The "Client pays lawyer's own LNURL invoice directly (LUD-21 `verify`)" design in the right column is **now built for Lightning** (see [Step 3](#step-3--how-the-client-actually-pays) / [Step 4](#step-4--how-payment-is-confirmed)). Each Lightning invoice is one of two kinds, keyed on the new `invoices.verify_url` column: **direct/non-custodial** (`verify_url` set) or **custodial fallback** (`verify_url` NULL — the old BTCPay mint+forward, unchanged). On-chain remains fully custodial.

The "Alby Hub / LDK Node" descriptions in [PAYMENT-SYSTEM.md](PAYMENT-SYSTEM.md) describe **planned/unmerged** work. `grep split_payment src-rust/` returns 0 hits; a `split_payment_sessions` table is still present in `webrtc/db/dump.sql` as an unused leftover from an earlier shared-DB snapshot, but no code path reads or writes it — the feature it was built for was never shipped.

> The paywall service lives at [`webrtc/src-rust/paywall/`](../../src-rust/paywall/) (port 8084) — **not** the top-level `paywall-server/`.

Everything below describes the **code that actually runs today**, with the target/goal called out where it differs.

---

## ❌ The two-invoice "split payment" is obsolete

**The split-payment design is no longer a goal — it only ever existed to carry the platform-fee leg, and we are deleting the surcharge.**

The [SPLIT_PAYMENT_FLOW.md](../historical_docs/SPLIT_PAYMENT_FLOW.md) / [SPLIT_PAYMENT_IMPLEMENTATION.md](../historical_docs/SPLIT_PAYMENT_IMPLEMENTATION.md) design splits the client's payment into **two** BOLT11s for exactly one reason:

1. **Attorney invoice** — the lawyer's own LNURL invoice (direct to lawyer), and
2. **Platform-fee invoice** — a BTCPay invoice for the **10% surcharge** (to us).

The second leg — and therefore the entire notion of "splitting" — exists *only* to collect the platform fee non-custodially. Follow the logic:

> **No surcharge → no platform-fee leg → nothing to split → a single direct-to-lawyer LNURL invoice is the whole flow.**

That single direct invoice is precisely **Path A**, which is already shipped (see [Step 3](#step-3--how-the-client-actually-pays) / [Step 4](#step-4--how-payment-is-confirmed)). So split payment isn't superseded by a better version of itself — it **dies with the surcharge it was built to carry.** All split-specific machinery (`split_payment_sessions`, the two-QR UI, `release_ok = platform_paid && (!has_verify_url || attorney_paid)`, the platform-fee gate) is obsolete.

**What survives from those docs — still the ideal outcome:**
- ✅ **Direct client → lawyer settlement via the lawyer's own LNURL invoice** — kept, and *simplified* to one invoice.
- ✅ **LUD-21 `verify`** confirmation — kept (now live for direct Lightning).
- ✅ **Payment atomicity — the booking-idempotency half is done.** `add_booked_slot` (`database_query.rs`) resolves `payment_tier`/`lightning_payment_hash` authoritatively from the paid `invoices` row (never client-supplied), then in one transaction: promotes the client's own `pending` hold to `booked`, else treats an already-`booked` row for this client/slot as a no-op, else `INSERT ... ON CONFLICT (lawyer_id, start_time, end_time) WHERE status IN ('booked','pending') DO NOTHING`. A reload or duplicate POST can no longer drop or duplicate a booking. **Not** via the `payment_session_id` mechanism migration `003` originally proposed — see [Known gaps #3](#known-gaps--action-items) for why that's fine. The *auto-refund of an abandoned custodial fee* half of this goal is a separate, narrower concern (only applies to the custodial fallback leg) and wasn't re-verified as part of this pass — treat it as still open unless separately confirmed.

**Bottom line:** treat "split payment" (two invoices, fee gate, `split_payment_sessions`) as **cancelled**. Treat the direct-LNURL + LUD-21 + atomic-booking pieces it was bundled with as **the ideal we're still building toward.**

---

## Current implementation vs. ideal implementation — who hosts BTCPay?

The single biggest gap between what runs today and the target (goal #4) is **who owns the BTCPay store that issues the invoice**. Today it's us; the ideal is the lawyer. That one decision drives custody, legal exposure, ops cost, and UX. This section makes the trade-off explicit so the pros/cons of each are on one page.

### The target topology: two independent BTCPay tiers (both exist)

The goal is **not** "the platform's BTCPay *or* the lawyer's BTCPay." In the target design **both run, independently and permanently:**

| Tier | Who owns & operates it | What it's for | Whose money it receives |
|------|------------------------|---------------|--------------------------|
| **Platform BTCPay Server** | **Super Admin** (the org hosting MoreInLaw - Online) | The platform's own Bitcoin operations, and a **labeled custodial fallback** for lawyers who have no wallet/server of their own | The platform's (never a surcharge on consultations — that's deleted) |
| **Lawyer BTCPay Server** | **Each lawyer**, one per lawyer | Issuing that lawyer's consultation invoices so the client pays **them directly** | That lawyer's — settles straight to their node/wallet, non-custodial |

So the Super Admin's BTCPay Server does **not** disappear when lawyers get their own — it stays for platform-side needs and as the fallback. What changes is that a **consultation payment is issued by the lawyer's own server by default**, and only falls back to the platform server when a given lawyer hasn't set one up. Each lawyer's server is fully independent: its own instance/store, its own keys, its own uptime, its own `checkout_url` domain.

```
                          ┌─────────────────────────────┐
   Super Admin  ───owns──►│  Platform BTCPay Server     │  platform ops + custodial fallback
   (hosts the app)        └─────────────────────────────┘

   Lawyer A     ───owns──►┌─────────────────────────────┐┐
   Lawyer B     ───owns──►│  Lawyer's own BTCPay Server │ │  one per lawyer — issues THEIR
   Lawyer C     ───owns──►│  (independent instance)     │ │  consultation invoices, funds
                          └─────────────────────────────┘┘  settle directly to that lawyer
```

The sub-sections below compare the two tiers as the migration trade-off (today's reliance on the platform tier vs. the target reliance on the lawyer tier).

### What we hosted until December 2026 — one global platform store (custodial)

The old system used **a single, global, platform-owned BTCPay store** for every lawyer:

- One set of credentials — `BTCPAY_URL` / `BTCPAY_API_KEY` / `BTCPAY_STORE_ID` (env, required) — built one client for all lawyers. **Removed in December 2026**, with the forwarders and `PLATFORM_FEE_PERCENTAGE`: the platform now holds no store.
- What's per-lawyer is only the *payout destination*: `users.lightning_contact`, `users.onchain_address`, `users.consultation_fee_sats` (Step 1).
- Money lands in **our** store first, then a background task forwarded the lawyer's share to their wallet (`forwarder.rs`, up to 5 retries, since deleted). That forwarding hop is the custody window.
- The surcharge is already **`0`** ([`invoice.rs:60`](../../src-rust/paywall/src/handlers/invoice.rs#L60), [`btcpay_onchain.rs:125`](../../src-rust/paywall/src/handlers/btcpay_onchain.rs#L125)) — so the client is charged exactly the lawyer's fee, but the funds still transit our node.

**Pros:** most robust and battle-tested; strong, self-owned confirmation (we poll our own store); works even for a lawyer with no wallet (we mint the invoice); one consistent checkout domain and branding; the redirect-to-checkout UX already exists (on-chain, Step 3).

**Cons:** ❌ **custodial** — the lawyer's funds transit our node (money-transmitter / trust-account exposure), which is exactly what the north star forbids; we are a single point of failure for every lawyer's income; forwarding can get stuck and strand funds (the `forward_error` / `forward_attempts` machinery exists precisely because this fails); we must run, secure, and back up the node and hold the platform hot-wallet keys — the opposite of goal #1 (less dev expense).

### The ideal — each lawyer hosts their own store (non-custodial, goal #4)

Per [Appendix A](#appendix-a--lawyer-btcpay-server-setup-instructions), each lawyer runs their own BTCPay store so the invoice is **theirs** and money settles directly to them. Redirecting the client to *that lawyer's* checkout is **technically feasible and the codebase is already ~80% shaped for it** — the redirect-to-checkout UX exists, and the payout-destination-per-lawyer pattern exists. What's missing is making the *issuing store* per-lawyer instead of global:

1. **New per-lawyer columns** on `users` (e.g. `btcpay_url`, `btcpay_store_id`, `btcpay_api_key_encrypted`, `btcpay_webhook_secret`), set through the same `PATCH /db_api/user/payment_settings` endpoint used in Step 1.
2. **A per-lawyer client factory** — the invoice handlers already load the lawyer row; they'd build the BTCPay client from that lawyer's stored credentials, create the invoice on *their* store, and return *their* `checkout_url`.
3. **Delete the forwarding subsystem** for these lawyers — money is already the lawyer's the moment it settles, so the forwarder tasks and `forwarded_*` columns become dead weight (this is the deletion already flagged in Step 5 and Known gaps #1–#2).
4. **Confirm via their instance** — poll their store (their token) or receive their webhook to gate booking; ideally with LUD-21 `verify` (goal #3).

**Pros:** ✅ **non-custodial** — funds land directly in the lawyer's node/store, clean "we're a broker, not a bank" story; no forwarding code to maintain (goal #1); no platform hot wallet to secure; the lawyer's financial data stays on their box (privacy from the platform).

**Cons:** requires each lawyer to run infra (a real barrier for non-technical lawyers — mitigated by Appendix A + a managed-host option); each lawyer's instance is its own uptime dependency (**if their server is down at booking time, the client can't pay**); client is redirected to a *different domain per lawyer* → larger phishing surface and variable branding; and it trades **fund custody for credential custody** — we'd store each lawyer's BTCPay token. Mitigate with an **invoice-only / restricted-scope** token (never an admin macaroon), encrypted at rest (reuse the chat AES-256-GCM pattern in `message_crypto.rs`), never exposed to the frontend.

### Side-by-side

| Dimension | **We host (today)** | **Lawyer hosts (goal #4)** |
|-----------|---------------------|----------------------------|
| **Custody** | ❌ Custodial — funds transit our node | ✅ Non-custodial — settles straight to the lawyer |
| **Keys/credentials we hold** | Platform hot wallet + node keys | Lawyer's scoped BTCPay token (credential custody) |
| **Confirmation** | ✅ Strong — our own store, we control it | ◑ Depends on reaching their instance (their token / webhook) |
| **Uptime / failure mode** | One system we operate; single point of failure for all | N instances, N postures; their downtime blocks their bookings |
| **In-app UX** | Consistent — one trusted checkout domain | Redirect to a different domain per lawyer; bigger phishing surface |
| **Works if lawyer has no wallet/node** | ✅ Yes — we mint the invoice | ❌ No — lawyer must run infra |
| **Privacy from platform** | ❌ None — we see all amounts/addresses/timing | ✅ Data stays on the lawyer's box |
| **Forwarding-stuck risk** | ❌ Real — funds stranded, max 5 retries | ✅ Eliminated — no forwarding step |
| **Dev/ops cost (goal #1)** | High — node, backups, uptime, forwarding logic | Low on funds; higher on support + credential handling |

> **Verdict:** The platform-hosted store wins on UX consistency, confirmation, and works-for-everyone — but it is **custodial**, which the north star forbids. The lawyer-hosted store reaches non-custody, privacy, and less bespoke code (goals #1, #2, #4), at the cost of per-lawyer infra, uptime dependence, redirect UX, and a shift to credential custody. **Target:** make lawyer-hosted (or the equally non-custodial lightningURL/LNURL path) the default, and keep the platform-hosted BTCPay strictly as a **labeled custodial fallback** for lawyers with no wallet at all. See [Appendix A](#appendix-a--lawyer-btcpay-server-setup-instructions) and Known gaps #1–#2.

---

## Step 1 — Lawyer sets up their wallet in Profile

**UI:** [`ProfileSettings/components/Wallet.tsx`](../../src/components/ProfileSettings/components/Wallet.tsx) (recently renamed from `Lightning.tsx`), wired via [`Profile.tsx`](../../src/components/ProfileSettings/Profile.tsx). Three fields:

- **Lightning address (lud16)** — everyone — e.g. `you@walletofsatoshi.com` (`Wallet.tsx:109-125`)
- **On-chain Bitcoin address** — lawyers only — `bc1q…`/`1…`/`3…` (`Wallet.tsx:127-146`)
- **Consultation fee (sats)** — lawyers only (`Wallet.tsx:158-170`)

**Where the data goes — split by field:**

- The **Lightning address** is published to **Nostr as kind-0 metadata** (`lud16`), re-fetching current metadata first so name/bio/picture aren't wiped (`Wallet.tsx:42-58`). For **lawyers**, it is *also* persisted to Postgres.
- The **on-chain address and consultation fee** are **Postgres only** (no Nostr equivalent).

**Persistence path:** `PATCH /db_api/user/payment_settings` → [`database_admin.rs:45-102`](../../src-rust/src/components/database/database_admin.rs#L45-L102) `update_payment_settings`. Server-side validation: fee `1..=100_000_000` sats (`INVALID_FEE`), on-chain address 26–90 chars (`INVALID_ONCHAIN_ADDRESS`). Stored in `users.lightning_contact`, `users.onchain_address`, `users.consultation_fee_sats`. Only lawyers call this endpoint; clients just publish their lud16 to Nostr.

This matches the "lawyers own their profile data" Nostr philosophy — but the fields the platform must transact against (fee, on-chain address) live in the DB.

**Save-time LNURL/LUD-21 probe (non-blocking).** When a lawyer saves, the form additionally probes their lud16 against the paywall (`GET /probe-lnurl?address=…&amount_sats=…` → [invoice.rs `probe_lnurl`](../../src-rust/paywall/src/handlers/invoice.rs)), which resolves the address and mints a throwaway invoice to check for a LUD-21 `verify` URL. If the address won't resolve or lacks `verify`, the lawyer sees a **non-blocking warning** ("…client payments will use a slower custodial fallback"). The save always succeeds regardless — this only informs the lawyer whether their Lightning payments will settle **directly** (Path A) or via the custodial fallback.

> **Goal-state note:** this field set is exactly what point 4 (lawyer-owned BTCPay) needs. The lawyer's `lightning_contact` / `onchain_address` should point at **their own** BTCPay store so the invoice is theirs — see [Appendix A](#appendix-a--lawyer-btcpay-server-setup-instructions).

---

## Step 2 — Client selects a payment method (booking)

**Entry:** [`Client/Calendar/calendar.tsx`](../../src/components/Client/Calendar/calendar.tsx) — client picks a slot, clicks "Book Appointment" (`:380`), which requires a Nostr login and the lawyer's npub, then opens [`PaymentModal.tsx`](../../src/components/Client/Calendar/PaymentModal.tsx).

The modal is a **step machine** with a two-tier choice:

1. `payment-choice`: **"Pro Bono Code"** vs **"Pay in Bitcoin"** (`PaymentModal.tsx:421-448`)
2. `btcpay-method`: **"Off-Chain (Lightning)"** vs **"On-Chain"** (`:471-490`)
3. `terms`: agreement checkbox → proceed

**Three real paths:** Lightning, On-chain, Pro Bono (free). There is no separate "Method 4" — the Method 1/2/3/4 taxonomy is analysis in [LIGHTNING_PAYMENT_METHODS_COMPARISON.md](LIGHTNING_PAYMENT_METHODS_COMPARISON.md), not code. (A *legacy* [`OnchainPaymentModal.tsx`](../../src/components/Client/Calendar/OnchainPaymentModal.tsx) is reachable only from a separate "Hire this Lawyer" button — see [Known gaps](#known-gaps--action-items).)

---

## Step 3 — How the client actually pays

All payment logic is owned by the **paywall server on :8084**; the frontend calls it directly via `fetch` (config [`api.ts:69`](../../src/config/api.ts#L69)). Bookings/chat go to the main backend on :6969. **This separation is exactly goal #2 (separate instance) — keep it.**

### Lightning (inline QR, no redirect) — direct by default (Path A), custodial fallback
[`LightningPaymentModal.tsx`](../../src/components/Client/Calendar/LightningPaymentModal.tsx):
1. `GET /generate-invoice?lawyer_id=…` → [`invoice.rs generate_invoice`](../../src-rust/paywall/src/handlers/invoice.rs#L14). The paywall reads the lawyer's `lightning_contact` + `consultation_fee_sats`, inserts an `invoices` row, then **tries the direct path first**:
   - **Direct (non-custodial):** `lnurl_request_invoice` ([btcpay.rs](../../src-rust/paywall/src/services/btcpay.rs)) resolves the lawyer's lud16/LNURL, mints a BOLT11 **on the lawyer's own wallet**, and reads the LUD-21 `verify` URL from the callback response. If `verify` is present, the row is stored with `verify_url` set + `forwarded_to_lawyer = TRUE` (nothing to forward), `user_payment_hash` left empty, and the **lawyer's `pr`** is returned as `bolt11`. The client pays it and the money settles **directly to the lawyer — no platform hop**.
   - **Custodial fallback:** if the wallet is unreachable or the callback has no `verify`, it falls back to `create_lightning_invoice` on the **platform** BTCPay store (BTCPay invoice id in `user_payment_hash`, `verify_url` NULL) — the pre-existing mint→forward behavior, unchanged.
   - Either way it renders the QR SVG (`qrcode` crate) from the returned BOLT11. **`platform_fee_sats = 0` — no surcharge.** A 30s per-wallet cooldown guards against spam.
2. The modal shows the **QR inline**, a copyable BOLT11, an "Open in wallet" `lightning:` deep-link, and an "I've paid — check now" button (contract unchanged: it reads `id`, `bolt11`, `qr_svg`).
3. **For direct invoices there is no platform custody window** — the invoice is the lawyer's and settles to them. The custodial fallback still transits the platform BTCPay node (~60s, surcharge 0) exactly as before. This realizes goals #1 and #4 for Lightning; on-chain still uses the custodial path below.

### On-chain (redirect to BTCPay checkout in a new tab)
[`PaymentModal.tsx startOnchainNewTab:336`](../../src/components/Client/Calendar/PaymentModal.tsx#L336):
1. `POST /generate-onchain-payment {lawyer_id}` → [`btcpay_onchain.rs:16`](../../src-rust/paywall/src/handlers/btcpay_onchain.rs#L16). Requires the lawyer's `onchain_address`, creates a BTCPay on-chain invoice with a **24h expiry**, returns `{id, address, checkout_url, …}`.
2. Client opens `checkout_url` in a **new tab** (deliberately no `return_url`, so the original tab is the single source of truth and can't double-book).

### Pro Bono (free)
`POST /validate-monthly-probono-code` then `/use-monthly-probono-code` (`PaymentModal.tsx:188-225`). No invoice, no Bitcoin, no fee.

---

## Step 4 — How payment is confirmed

**Polling. Lightning now confirms via LUD-21 `verify` for direct invoices; BTCPay polling for the fallback + on-chain.**

- **Lightning:** the modal polls `GET /check-payment?invoice_id=…` every **4s** (`LightningPaymentModal.tsx:43`); it reads only the booleans `paid` / `expired`. The server branches on `invoices.verify_url` ([invoice.rs `check_payment`](../../src-rust/paywall/src/handlers/invoice.rs)):
  - **Direct (`verify_url` set):** GET the lawyer's LUD-21 `verify` URL via `check_lnurl_verify` ([btcpay.rs](../../src-rust/paywall/src/services/btcpay.rs)); when the response reports `settled` it sets `invoices.paid = TRUE, paid_at = now`. **No forwarding** — the money is already the lawyer's.
  - **Custodial fallback (`verify_url` NULL):** calls BTCPay `check_lightning_invoice`; status `== "Paid"` sets paid and spawns the background forward (unchanged).
- **On-chain:** the original tab polls `GET /check-onchain-payment?payment_id=…` every **5s**. Server hits BTCPay `/invoices/{id}`; `is_settled` when status `== "Settled"` (`btcpay.rs:401`). Interim state reports `"confirming"`; the UI fires a **0-conf booking** on first tx detection.

> LUD-21 `verify` is now the **live** confirmation mechanism for direct Lightning invoices (goal #3), no custom node required. The `/verify-payment` preimage step from older docs remains removed. `/ack-attorney-paid` belonged to the now-**obsolete** two-invoice split (it acknowledged the attorney leg while the fee leg gated release) and is not a goal; refund/pull-payment logic, if kept at all, applies only to the custodial fallback.

**Fuller direct-tier picture — `generate_invoice` actually probes three direct confirmation methods, in this fixed order** ([`invoice.rs:247-496`](../../src-rust/paywall/src/handlers/invoice.rs#L247-L496)), before falling back to the custodial path described above:

1. **`lud21_direct`** — lawyer's LNURL wallet advertises LUD-21 `verify` (the "Direct" path documented above).
2. **`nwc_verify`** — only reached if (1) doesn't match; requires the lawyer has a Nostr Wallet Connect (NIP-47) connection configured. Preferred over (3) because NIP-47 is end-to-end encrypted.
3. **`nip57_zap_verify`** — only reached if (1) and (2) both fail/aren't configured; confirms via a NIP-57 Lightning zap.

### Privacy note — NIP-57 zap fallback tier only

The zap **request** (kind 9734) is NIP-04 encrypted (`private_zap_request`, [`nip57.rs:138-166`](../../src-rust/paywall/src/services/nip57.rs#L138-L166)) — its message content is a static, generic string ("MIL - Online consultation payment") with no booking ID, room ID, client npub, or case detail ever attached, and no `e` (event) tag is added. However, this tier has a residual, currently-accepted gap:

- The request's `relays` tag ([`nip57.rs:22-28`](../../src-rust/paywall/src/services/nip57.rs#L22-L28), `resolve_relays`) still points at public well-known relays (damus, nos.lol, snort, primal, nostr.band) — there is no private/auth-gated relay infra set up yet.
- That tag tells the **lawyer's own LNURL/wallet server** (not MoreInLaw - Online) where to publish the zap **receipt** (kind 9735) once payment settles. MoreInLaw - Online only reads the receipt back (`find_zap_receipt`) — it doesn't control the receipt's content or where it's published.
- The receipt is a plaintext event containing the `bolt11` invoice (which reveals the **payment amount**) and the lawyer's pubkey (already public). **No client identity, booking ID, or case data is exposed** — only amount + lawyer pubkey.

**Accepted as good enough for now** because: (a) this tier is strictly last-resort — a lawyer only reaches it if their wallet supports neither LUD-21 verify nor NWC; (b) no sensitive client/booking data leaks, only the amount; (c) lawyers who configure NWC or an LUD-21-capable wallet avoid public relays entirely. If private relay infrastructure is stood up later, point `resolve_relays()` at it instead of `DEFAULT_RELAYS` to close this gap for the remaining fallback tier.

---

## Step 5 — What happens after confirmation

Two things happen; note the booking is driven by the **client's browser**, not a backend post-payment hook.

**(a) Nothing to forward.** The custodial fallback and its two forwarders were removed in December 2026: every payment settles straight to the lawyer's own wallet or store, and an old custodial invoice is refused (`410 LEGACY_INVOICE_UNSUPPORTED`).

**(b) Frontend books the slot + notifies the lawyer.** Once it observes `paid: true`, [`PaymentReturnView.tsx:27-50`](../../src/components/Client/Calendar/PaymentReturnView.tsx#L27-L50):
- `POST /db_api/add_booked_slot` → inserts/promotes a `lawyer_time_slots` row to `status='booked'` (`database_query.rs`). ✅ **Idempotent in live code** — see [Known gaps #3](#known-gaps--action-items) for the mechanism.
- Sends a **Nostr DM** to the lawyer ([`notifyLawyer.ts`](../../src/components/Client/Calendar/notifyLawyer.ts)).
- A `pendingPayment` localStorage record lets a reload/redirect resume via `/payment/return`.

**What does NOT happen at payment time:** no video room / collaborative document session is created. The `meeting_link: https://meet.jit.si/session-{id}` in the check-payment response is **vestigial — the frontend never reads it**. `attorney_confirmed` is set true at booking when the server has seen the payment (a paid invoice, or an XBTPay payment it has seen); since 2026-11-19 there is no lawyer confirm step. Only a static on-chain payment that is seen but not yet confirmed, or a pro bono booking, starts false.

> **Goal state (goal #5 — 24-hour access):** a confirmed payment should mint a **time-boxed 24-hour access grant** to the session, tied to the payment/booking. On-chain invoices already use a 24h validity window; the access grant should mirror that so the client's paid access is explicit and expires cleanly.

---

## Known gaps / action items

1. **Delete the surcharge properly.** ✅ `PLATFORM_FEE_PERCENTAGE`, the platform BTCPay settings and both forwarders were removed in December 2026. Was: fee is already `0` in code — finish the job: remove `PLATFORM_FEE_PERCENTAGE` and the "attorney's share" math. The Lightning forwarding path still serves non-LUD-21 wallets, so it can't be deleted yet; the on-chain forwarder (`onchain_payment_forwarder`), however, may now be dead code — see item 2. Purge surcharge language from the docs.
2. **Lawyer-owned issuing (goal #4) — ✅ done for both Lightning and on-chain, and on-chain went further than planned.** Lightning settles client → lawyer directly via the lawyer's own LNURL invoice + LUD-21 `verify` (`invoices.verify_url`), with the platform BTCPay path kept as a labeled custodial fallback. **On-chain shipped with no fallback at all**: `generate_onchain_payment` requires the lawyer's own configured BTCPay store and hard-errors if it's absent — there is no platform-mint-and-forward path left in the code, and no `is_direct` column exists (the dual-path design was simplified away during implementation). This means `onchain_payment_forwarder` may now be unreachable dead code — worth confirming and removing in a follow-up pass. See [Appendix A](#appendix-a--lawyer-btcpay-server-setup-instructions) and the dedicated analysis in [ONCHAIN_PAYMENT_METHODS_COMPARISON.md](ONCHAIN_PAYMENT_METHODS_COMPARISON.md), whose §11 implementation plan documents the original (not fully realized) design.
3. ~~Booking isn't atomic.~~ **Resolved — via a different mechanism than originally planned here.** Idempotency is achieved through a unique constraint on `(lawyer_id, start_time, end_time)` scoped to `status IN ('booked','pending')` (see Step 5 above), not `payment_session_id`. Migration `003_split_payment_atomicity.sql` — which adds `uq_lawyer_time_slots_payment_session`, a unique index on `payment_session_id` — **is** present in `dump.sql` today (contradicting this doc's earlier claim it was missing), but current code never reads or writes `payment_session_id` in the booking path — the index exists in schema but is unused, not a dangling reference to missing code. No further action required for atomicity itself; the unused index could be dropped in a future schema-hygiene pass, but that's a nice-to-have, not a blocker.
4. **24-hour access grant not implemented (goal #5).** Payment does not yet create an explicit time-boxed access token/session.
5. **Latent bug:** the legacy `OnchainPaymentModal` (Hire flow) still expects a `qr_svg` field that `/generate-onchain-payment` no longer returns — its inline QR renders blank (copyable address still works).
6. **NIP-57 zap fallback tier — accepted, not fully private.** See [Privacy note](#privacy-note--nip-57-zap-fallback-tier-only) under Step 4. The zap request is encrypted and carries no client/booking data, but its `relays` tag still points at public relays, so the lawyer's wallet publishes the settlement receipt (amount + lawyer pubkey) there in the clear. Accepted for now since this tier is last-resort only (LUD-21/NWC both preferred and tried first) and leaks no client-identifying data. Revisit if/when private relay infrastructure exists.

---

## Appendix A — Lawyer BTCPay Server setup instructions

Goal #4: each lawyer issues invoices from **their own** BTCPay store so funds settle directly to them and the platform never holds money. This is the **lawyer tier** of the [two-tier topology](#the-target-topology-two-independent-btcpay-tiers-both-exist) — the Super Admin's platform BTCPay Server still exists alongside it (for platform ops and as the custodial fallback); these instructions set up the lawyer's *own*, independent server.

1. **Get a BTCPay Server.** Either self-host (Docker deployment on a VPS / mini-PC) or use a managed BTCPay host. This is the lawyer's instance — the platform does not operate it.
2. **Create a store** inside the instance for consultation payments.
3. **Wire the on-chain wallet non-custodially:** import the lawyer's **xpub (extended _public_ key)** as a **watch-only** wallet. BTCPay derives receive addresses but **holds no private key and cannot spend**.
   - ❌ Do **not** use "let BTCPay generate a wallet" — that stores the seed on the server (custodial).
4. **Wire Lightning:** connect the lawyer's **own Lightning node** (or an Alby Hub / self-custodial backend) with an **invoice-only (restricted) macaroon** — never an admin macaroon.
5. **Expose a Lightning Address / LNURL (lud16)** from the store, and note the on-chain receive address / xpub.
6. **Enter these in MoreInLaw - Online → Profile → Wallet** (Step 1): put the lud16 in the Lightning address field and the on-chain address in the Bitcoin address field, then set the consultation fee.
7. **(Recommended) Enable LUD-21 `verify`** on the Lightning endpoint so MoreInLaw - Online can confirm payment cryptographically without holding funds.

Result: when a client pays, the invoice is **the lawyer's**, the money lands in **the lawyer's** wallet, and MoreInLaw - Online simply reads the lawyer's address and confirms settlement — **no surcharge, no custody, minimal platform code.**

---

*Reflects the repository state at the time of writing. Trust the code over prose; file:line references point at the live implementation.*
