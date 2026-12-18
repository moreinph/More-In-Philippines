# On-Chain Payment Methods — Comparison & Custody Analysis

**Purpose:** Compare the ways MoreInLaw - Online can collect a client's **on-chain Bitcoin** payment for a lawyer consultation, decide which keep us (the super admin) **out of custody** of the lawyer's money, and record the implementation plan for the chosen one.

**North-star goal:** *The consultation fee must go directly from client → lawyer. MoreInLaw - Online (super admin) must never hold the lawyer's funds.*

> This is the on-chain sibling of [LIGHTNING_PAYMENT_METHODS_COMPARISON.md](LIGHTNING_PAYMENT_METHODS_COMPARISON.md). Lightning already shipped its non-custodial path (direct client → lawyer via LNURL + LUD-21 `verify`; see [WALLET_PAYMENT_SETUP.md](WALLET_PAYMENT_SETUP.md) Steps 3–4).
>
> **✅ Shipped, and gone further than planned:** Method 2 (below) is now the **only** on-chain path in the code — `generate_onchain_payment` (`btcpay_onchain.rs`) requires the lawyer's own BTCPay client and returns a hard `BTCPAY_NOT_CONFIGURED`-style error if it's absent. Method 1 (the platform custodial mint-and-forward path this doc originally analyzed as "current live behavior") was **removed outright**, not kept as a labeled fallback the way §7/§10/§11 below originally planned — there is no `is_direct` column, no dual-path branch, and no custodial-fallback code left in `btcpay_onchain.rs`. The comparison/rationale sections below (§1–§10) are still accurate as *why* Method 2 was chosen; treat the "keep Method 1 as fallback" framing and §11's implementation plan as describing what was proposed, not what was ultimately built.

> **Scope note:** No platform fee is taken on the rail — the client pays the lawyer's consultation fee and nothing else flows through us. (Monetization is handled outside the payment path, out of scope here.) That keeps the custody question clean.

> **The one question that decides everything (on-chain version):** *"Whose keys control the address the client pays to?"*
> - **An address from the platform's wallet** → funds are ours first → **custodial** → avoid.
> - **An address derived from the lawyer's own keys** (xpub / their store) → funds are the lawyer's from the first confirmation → **non-custodial** → what we want.

---

## 0. Vocabulary (read this first)

| Term | What it means here |
|------|--------------------|
| **On-chain payment** | A normal Bitcoin transaction to a receive address, confirmed by the blockchain (vs. Lightning's off-chain BOLT11). |
| **xpub (extended public key)** | A *public* key from which many receive addresses can be derived, but which **cannot spend**. Importing it gives a watch-only wallet. |
| **Watch-only wallet** | Derives/monitors receive addresses but holds **no private key** → can receive and watch, never spend. Non-custodial by construction. |
| **Hot wallet** | A wallet whose **private keys** live on the server → it *can* spend. Required to forward/sweep funds. This is what makes the current on-chain path custodial. |
| **Address reuse / gap limit** | Reusing one address harms privacy and makes payment-matching ambiguous; HD wallets derive a fresh address per payment and track a "gap limit" of unused ones. BTCPay handles this for you. |
| **BTCPay instance vs store** | An *instance* is one server deployment (many stores). A *store* is one logical account with its own wallet + Lightning config. Custody is a property of how a **store's wallet** is wired, not of "having a store." |
| **Forwarding hop** | The current custodial design's second transaction: funds land in our wallet, then we send the lawyer's share to their `onchain_address`. Extra fee, extra delay, can get stuck. |
| **Confirmation depth** | 0-conf = tx seen in mempool (fast, tiny double-spend risk); N-conf = buried under N blocks (slower, safer). Today the app books on **0-conf**. |

**Critical distinction:** an address minted by **our store's wallet** = we receive the money = custodial. An address derived from the **lawyer's xpub / own store** = the lawyer receives the money = non-custodial. This holds regardless of which software renders the checkout.

---

## 1. The Methods at a Glance

| # | Method | Who controls the pay-to address | Money lands first with | Custodial? | Bespoke code we own |
|---|--------|--------------------------------|------------------------|-----------|---------------------|
| **1** | **Platform BTCPay mint + forward** *(REMOVED — see status update above)* | **Our store's wallet** | **Us**, then forwarded | ❌ **YES — avoid** | Forwarder + hot-wallet spend |
| **2** | **Per-lawyer BTCPay store (xpub watch-only)** ⭐ | **Lawyer's xpub** (their store) | Lawyer | ✅ No | Minimal — BTCPay does derivation/confirmation |
| **3** | Direct address + block-explorer watching | **Lawyer's xpub** (we derive) | Lawyer | ✅ No | High — BIP32 + explorer polling |
| **4** | Manual (show lawyer's address + amount) | **Lawyer's address** | Lawyer | ✅ No | None |

**Bottom line:** Method 1 was the only custodial option and has since been removed from the code entirely — Method 2 is now the only on-chain path that ships. Methods 3/4 remain non-custodial alternatives that were never built. **Method 2 is the shipped approach** — it reaches non-custody while letting BTCPay do the HD derivation, confirmation, and checkout (goal #1: lean on APIs, minimal bespoke code).

---

## 2. Method 1 — Platform BTCPay Mint + Forward (Custodial, *REMOVED — historical only*)

We create an invoice on **our** BTCPay store; its wallet mints the receive address. The client pays us; a background forwarder later sends the lawyer's share to their `users.onchain_address`. **This method no longer exists in the code** — `generate_onchain_payment` has no branch that does this anymore; see the status update at the top of this doc.

```
   CLIENT            OUR BTCPAY STORE (super admin hot wallet)        LAWYER
     |                        |                                         |
     |  request payment ----->| mints receive address (OUR wallet)      |
     |  pay address =========> [ FUNDS LAND HERE ] <=== custody!         |
     |                        | forwarder: send_onchain(lawyer_addr) -->| 2nd tx (fee+delay)
     |                        |    up to 5 retries, can strand          |
```

**Where it lived (no longer does):** `generate_onchain_payment` → `create_onchain_invoice` on the platform store; `onchain_payment_forwarder` → `forward_onchain_to_lawyer` → `send_onchain` (spends the platform hot wallet). The forwarder function still exists and is still spawned in `main.rs` — worth a follow-up check on whether it's now fully dead code or still serving some other payment type. See [WALLET_PAYMENT_SETUP.md](WALLET_PAYMENT_SETUP.md) Step 5.

### Pros
- **Most robust & battle-tested** — BTCPay handles derivation, expiry, over/underpayment, confirmation.
- **Works even if the lawyer has only a plain address** — we mint and forward.
- **Consistent checkout domain** and the redirect-to-checkout UX already exists.

### Cons
- **❌ Custodial — the disqualifier.** The lawyer's funds land in our hot wallet first → money-transmitter / trust-account exposure.
- **Second transaction** — forwarding costs an extra on-chain fee and delay.
- **Forwarding can get stuck** → funds stranded pending manual review (`forward_error` / `forward_attempts`, retry cap 5).
- **We run + secure a hot wallet** with real spending keys — the opposite of goal #1.

> **Verdict:** Custodial by construction (our wallet mints the address, our hot wallet forwards). The original plan was to keep this as a **labeled fallback** for lawyers without their own store — instead, it was removed outright, and a lawyer without a configured BTCPay store simply cannot accept on-chain payments today (Lightning still works for them via its own fallback tiers).

---

## 3. Method 2 — Per-Lawyer BTCPay Store, xpub Watch-Only (Non-Custodial) ⭐ SHIPPED — the only on-chain path in current code

The lawyer runs their own BTCPay store with **their xpub imported watch-only**. We call *their* store's API to create the invoice, so the receive address is derived from **their** keys. The client pays an address that is already the lawyer's — no platform wallet, no forwarding.

```
   CLIENT          OUR PAYWALL                 LAWYER's BTCPAY STORE (xpub watch-only)
     |                 |                                  |
     |  book on-chain->| build lawyer's client (their     |
     |                 |  url/store_id/decrypted key) --->| create invoice
     |                 |<--------------------------------- | returns checkout_url + address
     |  pay address (derived from LAWYER's xpub) =========================>[ LANDS WITH LAWYER ]
     |                 | poll THEIR store: check_onchain_invoice -------->| settled?
     |  confirmed <----|                                  |
```

### Pros
- **✅ Non-custodial** — the address is the lawyer's; funds never touch our wallet, no forwarding hop, no stranded-funds failure mode.
- **Minimal bespoke code** — BTCPay does HD derivation, gap-limit, address rotation, confirmation. We just call its API (goal #1).
- **Simpler than Lightning's tiered design** — Lightning kept a labeled custodial fallback tier; on-chain shipped with no fallback at all, so there's no flag column or dual-path branch to maintain.
- **Reuses the existing redirect-to-checkout UX** — the frontend already opens `checkout_url` in a new tab and polls by `id`; nothing changes there.

### Cons
- **Credential custody** — we store the lawyer's BTCPay **API key**. Mitigated: **restricted invoice-only** key (never admin; cannot spend), **encrypted at rest** (AES-256-GCM, reusing `message_crypto.rs`), **write-only** (never returned to the frontend), per-lawyer isolation.
- **Lawyer must run infra** — a BTCPay store with their xpub watch-only. Barrier for non-technical lawyers (mitigated by [Appendix A](WALLET_PAYMENT_SETUP.md#appendix-a--lawyer-btcpay-server-setup-instructions) + managed-host options).
- **Their store is an uptime dependency** — if it's down at booking time, that lawyer's on-chain payment can't be created (Lightning still works for them).
- **Redirect to their domain** — a per-lawyer checkout domain is a marginally larger phishing surface (show lawyer name + amount; same trade-off noted for goal #4).

> **Verdict:** ⭐ **Chosen.** Reaches non-custody with the least bespoke code, mirrors the shipped Lightning design, and keeps the frontend contract intact. The only real cost is credential custody, contained by scoping + encryption.

---

## 4. Method 3 — Direct Address + Block-Explorer Watching (Non-Custodial, bespoke) — REJECTED

The lawyer gives us an **xpub**; *we* derive a fresh address per booking (BIP32) and confirm by polling a block explorer (mempool.space / Esplora) for a transaction paying that address.

```
   CLIENT            OUR PAYWALL (we become a mini watch-only wallet)         BLOCKCHAIN
     |                 | derive addr[index++] from lawyer's xpub                  |
     |  pay addr =============================================================>[ LANDS WITH LAWYER ]
     |                 | poll mempool.space: any tx >= amount to addr? --------->|
     |  confirmed <----|                                  (handle reorgs, gap limit)
```

### Pros
- **✅ Non-custodial** and **stores no API secret** — an xpub is a public key.
- **No lawyer BTCPay infra** — the lawyer only needs a wallet that exports an xpub.

### Cons
- **High bespoke-code burden — against goal #1.** We'd add the `bitcoin`/BIP32 crate, own HD derivation, address indexing, gap-limit management, an explorer client, and confirmation/reorg handling — exactly the payment code the north star says to delete, not write.
- **xpub privacy leak** — storing an xpub lets anyone who reads it enumerate the lawyer's entire address history and balances.
- **We own correctness** of a mini wallet-watcher (testnet/mainnet, reorgs, matching by amount) — more ways to be wrong than calling BTCPay.

> **Verdict:** ❌ Rejected. Trades credential custody for a pile of bespoke wallet code + an xpub privacy leak. Method 2 gets the same non-custody with BTCPay doing the hard parts.

---

## 5. Method 4 — Manual (Show Lawyer's Address + Amount)

We display the lawyer's **on-chain address and the amount**; the client pays from their own wallet. We render no invoice.

```
   CLIENT (own wallet)                 AUTODRAFTER                    LAWYER
     |  sees "Send 50,000 sats to bc1q..." <---|                        |
     |  pay from wallet =================================================>[ LANDS WITH LAWYER ]
     |                        | (we only know if we watch the chain)
```

### Pros
- **✅ Maximally non-custodial**, zero infrastructure, most transparent (client sees exactly who they pay).

### Cons
- **Worst UX / highest error rate** — client types the amount → underpayment/typos.
- **Address reuse** — a single static address across bookings harms privacy and makes matching payments ambiguous.
- **No reliable confirmation** without still building explorer-watching (→ collapses toward Method 3's cost) — otherwise booking-release is manual/trust-based.

> **Verdict:** Keep only as an "advanced / pay manually" escape hatch, never the default.

---

## 6. On-chain-specific analysis

**Address reuse & privacy.** On-chain, reusing one address is a real privacy and accounting problem (unlike Lightning invoices, which are single-use by nature). Method 2 avoids this for free — BTCPay derives a fresh address per invoice from the xpub. Method 4 (static address) is the worst here; Method 3 requires us to manage derivation + gap limit ourselves.

**Confirmation depth.** Today the app books on **0-conf** (first mempool detection) and marks "settled" on confirmation — see the `PaymentModal` staged UI. Method 2 preserves this exactly (we poll the lawyer's store, which reports the same states). Any move to require N confirmations is an independent product decision, orthogonal to custody.

**The extra-transaction / stranded-funds failure mode is unique to Method 1.** Because only the custodial path forwards, only it pays a second on-chain fee and only it can strand funds (`forward_error`). Methods 2/3/4 have **no forwarding step** — the first confirmation already credits the lawyer.

**Fallback matters more on-chain.** On-chain has no equivalent of "every lawyer has a lud16 in minutes." A lawyer without a BTCPay store still needs *some* way to accept on-chain — hence keeping Method 1 as a **labeled custodial fallback**.

---

## 7. Comparison Matrix

| Dimension | 1. Platform BTCPay | 2. Per-lawyer BTCPay ⭐ | 3. xpub + explorer | 4. Manual |
|-----------|:---:|:---:|:---:|:---:|
| **Funds route through us** | ❌ Yes | ✅ No | ✅ No | ✅ No |
| **Meets non-custody goal** | ❌ | ✅ | ✅ | ✅ |
| **Secret we store** | platform hot-wallet keys | ◑ lawyer's scoped API key (encrypted) | ✅ none (xpub only) | ✅ none |
| **Bespoke wallet code we own** | forwarder + spend | ✅ minimal | ❌ high (BIP32 + explorer) | ✅ none |
| **Fresh address per booking** | ✅ | ✅ | ◑ we manage | ❌ reuse |
| **Auto confirmation** | ✅ our store | ✅ their store | ◑ explorer | ✗ weak |
| **Extra tx / forward-stuck risk** | ❌ yes | ✅ none | ✅ none | ✅ none |
| **Works if lawyer has no store/xpub** | ✅ yes | ❌ no | ❌ no | ❌ no |
| **Privacy from platform** | ❌ none | ✅ (their box) | ❌ xpub leak | ◑ |
| **Infra the lawyer must run** | ✅ none | ❌ BTCPay store | ◑ xpub-capable wallet | ◑ any wallet |

Legend: ✅ good / ◑ conditional / ❌ bad or disqualifying.

---

## 8. Scenarios

**A — "Regulator asks: are you a money transmitter?"**
- Method 1: hard conversation — funds passed through, and were spendable by, our hot wallet.
- Methods 2/3/4: clean — the client pays an address the lawyer controls; we never hold or forward.

**B — "Lawyer's setup is offline at booking time."**
- Method 1: still works (we mint + hold). Method 2: that lawyer's on-chain is blocked until their store is reachable (Lightning still works). Methods 3/4: depend on our explorer / the client's wallet.

**C — "Client underpays / sends the wrong amount."**
- Methods 1/2: BTCPay flags under/overpayment. Method 3: we must detect it. Method 4: very possible (user-typed).

**D — "Prove the booking was paid before releasing access."**
- Methods 1/2: definitive from the issuing store. Method 3: explorer-based. Method 4: weakest.

---

## 9. Decision Tree — which on-chain setup for which lawyer

```
START: how does the lawyer want to receive on-chain?
│
├─ Runs (or will run) their own BTCPay store with xpub watch-only?
│     └─► Method 2 ⭐  ✅ non-custodial · minimal platform code · their money from conf #0
│
├─ Has an xpub but won't run BTCPay, and we accept building wallet-watching?
│     └─► Method 3   ✅ non-custodial · ❌ high bespoke code + xpub privacy leak  (REJECTED default)
│
├─ Just wants to paste a single address, accepts poor UX?
│     └─► Method 4   ✅ non-custodial · ⚠️ reuse + weak confirmation  (manual escape hatch)
│
└─ Has no store / no xpub and won't set one up?
      └─► No on-chain option today — Method 1 (the planned custodial fallback) was never kept;
          the lawyer can still accept Lightning via its own fallback tiers.
```

**Reading the tree:** prefer the topmost branch a lawyer can commit to. Unlike the original plan, there is no custodial fallback to drop to — a lawyer with no non-custodial setup simply has no on-chain option in the shipped code.

---

## 10. Recommendation (original — see status update at top for what actually shipped)

1. **Default: Method 2** — per-lawyer BTCPay store (xpub watch-only). Non-custodial, minimal bespoke code, mirrors the shipped Lightning path. **This is what shipped, and it's the only path — not just the default.**
2. ~~**Custodial fallback only: Method 1** — the current platform mint+forward, kept for lawyers without a store and **clearly labeled custodial**.~~ **Not built this way** — Method 1 was removed rather than kept as a labeled fallback.
3. **Reject Method 3** as the default (bespoke wallet code + xpub privacy leak); revisit only if avoiding all credential storage becomes a hard requirement. Still true — never built.
4. **Method 4** — optional "pay manually" escape hatch, never the default. Still true — never built.

**Guiding rule to encode in product & code:** *We never mint the lawyer's on-chain receive address from our own wallet — it comes from the lawyer's xpub (their store). We run no hot wallet that holds the lawyer's funds.*

---

## 11. Implementation Plan (as originally proposed — NOT how it shipped, kept for historical context)

> **This section describes the original plan, not the shipped code.** No `is_direct` column exists anywhere in the schema (confirmed against `webrtc/db/dump.sql`), and `generate_onchain_payment` has no fallback branch — see the status update at the top of this doc. The plan below is preserved as a record of the design that was considered and then simplified further during implementation, not as a guide to current behavior.

Each on-chain payment becomes **direct** (issued on the lawyer's store) or **custodial fallback** (platform store), distinguished by a new `btcpay_onchain_payments.is_direct` column — the exact mirror of Lightning's `invoices.verify_url`.

### Size estimate
**MEDIUM** — comparable to the Lightning Path A effort, plus one new credential-encryption surface. No heavyweight crates beyond `aes-gcm` (already used in the main backend); **no `bitcoin`/BIP32/explorer code** — BTCPay does the derivation and confirmation.

### 11.1 DB — migration `db/migrations/archive/016_lawyer_btcpay_credentials.sql` (+ mirror into `webrtc/db/dump.sql`)
```sql
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS btcpay_url TEXT,
  ADD COLUMN IF NOT EXISTS btcpay_store_id TEXT,
  ADD COLUMN IF NOT EXISTS btcpay_api_key_encrypted BYTEA,   -- AES-256-GCM ciphertext
  ADD COLUMN IF NOT EXISTS btcpay_api_key_nonce BYTEA;        -- per-value nonce

ALTER TABLE public.btcpay_onchain_payments
  ADD COLUMN IF NOT EXISTS is_direct BOOLEAN NOT NULL DEFAULT FALSE;
```
`is_direct` freezes each payment's routing even if the lawyer later edits/removes credentials. Idempotent style, matching migration `015`.

### 11.2 Credential encryption (the one new security surface)
URL + store_id are low-sensitivity identifiers; the **API key is the only secret**.
- **Write / encrypt (main backend — already has `aes-gcm`):** extend `UpdatePaymentSettingsRequest` + `update_payment_settings` in [database_admin.rs](../../src-rust/src/components/database/database_admin.rs) to accept `btcpay_url`, `btcpay_store_id`, `btcpay_api_key`; encrypt the key via `encrypt_message` in [message_crypto.rs](../../src-rust/src/components/services/message_crypto.rs) and store ciphertext + nonce. **Write-only** — never returned by any endpoint.
- **Read / decrypt (paywall — add `aes-gcm = "0.10"`):** a small decrypt helper mirroring `decrypt_message`, used at invoice/poll time.
- **Key:** a dedicated `BTCPAY_CRED_ENCRYPTION_KEY` (32-byte hex) in both services (they share the DB); fail-loud on missing/short key, like `CHAT_ENCRYPTION_KEY`.
- **Scope:** the API key must be a **restricted, invoice-only** BTCPay key — never admin (documented in Appendix A).

### 11.3 Per-lawyer client factory (paywall)
Add `load_lawyer_btcpay(db, lawyer_id) -> Option<BtcPayClient>` near [config.rs `btcpay_client`](../../src-rust/paywall/src/config.rs): SELECT the lawyer's BTCPay columns, decrypt the key, build `BtcPayClient::new(url, key, store_id)`; `None` when unset → caller uses the global client (fallback). Mirrors the Lightning direct-vs-fallback choice.

### 11.4 `generate_onchain_payment` — [btcpay_onchain.rs](../../src-rust/paywall/src/handlers/btcpay_onchain.rs)
Fetch the lawyer's BTCPay creds alongside `onchain_address` + fee, then branch:
- **Direct:** creds present → build the lawyer's client, `create_onchain_invoice(fee, return_url)` on **their** store (address from their xpub), store row `is_direct = TRUE` + `forwarded = TRUE`, return **their** `checkout_url`.
- **Custodial fallback:** else if `onchain_address` present → existing platform path, `is_direct = FALSE`.
- **Neither:** existing "no on-chain address configured" error.

### 11.5 `check_onchain_payment` — [btcpay_onchain.rs](../../src-rust/paywall/src/handlers/btcpay_onchain.rs)
Load the row (+`is_direct`). **Direct:** rebuild the lawyer's client via `load_lawyer_btcpay(db, payment.lawyer_id)`, poll **their** store; mark paid/settled; **no forwarding** (`forward_error` always null); creds gone/unreachable → transient "waiting". **Fallback:** existing platform poll + forwarder, unchanged. Response fields identical → **frontend untouched**.

### 11.6 Keep the forwarder off direct invoices — `forwarder.rs` (deleted December 2026)
Add `AND is_direct = FALSE` to the `onchain_payment_forwarder` select (direct rows are already `forwarded = TRUE`; explicit belt-and-suspenders). `send_onchain`, the platform hot wallet, and the forwarder all **stay** — serving fallback invoices only.

### 11.7 Frontend — [Wallet.tsx](../../src/components/ProfileSettings/components/Wallet.tsx)
Three lawyer-only fields under the on-chain section: **BTCPay URL**, **Store ID**, **API key** (write-only — render "••• set", never echo back), sent in the existing `PATCH /db_api/user/payment_settings`. Keep the `onchain_address` field (drives the fallback). Helper copy: fill in BTCPay → payments settle directly to you; leave blank → custodial fallback. Optional: a paywall `GET /probe-btcpay` that pings the lawyer's `/stores/{id}` and returns a non-blocking reachability warning on save (mirrors the LNURL probe). The `PaymentModal` on-chain flow needs **no change**.

### 11.8 Files to modify
- `db/migrations/archive/016_lawyer_btcpay_credentials.sql` (new) + `webrtc/db/dump.sql` (mirror both column sets)
- `webrtc/src-rust/paywall/Cargo.toml` (add `aes-gcm`)
- `webrtc/src-rust/paywall/src/config.rs` (`load_lawyer_btcpay` + decrypt helper)
- `webrtc/src-rust/paywall/src/handlers/btcpay_onchain.rs` (direct/fallback branch in generate + check)
- `webrtc/src-rust/paywall/src/services/btcpay.rs` (`create_btcpay_onchain_payment` gains `is_direct`; struct + selects add the column)
- `webrtc/src-rust/paywall/src/services/forwarder.rs` (`AND is_direct = FALSE`)
- `webrtc/src-rust/src/components/database/database_admin.rs` + request struct (accept + encrypt the 3 fields)
- `webrtc/src/components/ProfileSettings/components/Wallet.tsx` (3 write-only fields)
- (optional) paywall `/probe-btcpay` route + `main.rs`

### 11.9 Reuse, do not rebuild
- `encrypt_message` / `decrypt_message` + key-loading in [message_crypto.rs](../../src-rust/src/components/services/message_crypto.rs).
- `BtcPayClient` on-chain methods (`create_onchain_invoice`, `check_onchain_invoice`) — called on the *lawyer's* client.
- The existing custodial handlers / forwarder / `send_onchain` — kept verbatim as the fallback.
- The Lightning `invoices.verify_url` direct/fallback pattern — copy its shape for `is_direct`.

### 11.10 Verification (end-to-end)
1. **Build:** apply `016`; `cargo build` (paywall with `aes-gcm` + main backend), `cargo clippy`, `npx tsc --noEmit`.
2. **Direct:** lawyer with a BTCPay store (xpub watch-only + restricted invoice-only key). Book on-chain → checkout opens on the **lawyer's** domain, address derived from **their** xpub, pay on testnet, `/check-onchain-payment` flips `paid`, row is `is_direct = TRUE` + `forwarded = TRUE`, **no forwarder / no `send_onchain`** runs.
3. **Fallback:** lawyer with only `onchain_address` → existing platform mint + forward unchanged.
4. **Security:** API key stored as `BYTEA` ciphertext, never returned by any endpoint, decrypts in paywall; missing/short `BTCPAY_CRED_ENCRYPTION_KEY` fails loud.
5. **Regression:** Lightning (direct + fallback) and on-chain fallback still work.

---

*Cross-references: [WALLET_PAYMENT_SETUP.md](WALLET_PAYMENT_SETUP.md) (full flow + Appendix A lawyer BTCPay setup), [LIGHTNING_PAYMENT_METHODS_COMPARISON.md](LIGHTNING_PAYMENT_METHODS_COMPARISON.md) (the Lightning sibling of this analysis), [PAYMENT_FUND_FLOW.md](../historical_docs/PAYMENT_FUND_FLOW.md) (custody analysis). Trust the code over prose; Method 2 has shipped as the only on-chain path — §11's implementation plan describes the original proposal, not the final shipped shape (see the status update at the top of this doc).*
