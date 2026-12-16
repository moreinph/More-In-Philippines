# Lightning Payment Methods — Comparison & Custody Analysis

**Purpose:** Compare the ways MoreInLaw - Online can collect a client's Lightning payment for a lawyer consultation, and decide which keep us (the super admin) **out of custody** of the lawyer's money.

**North-star goal:** *The consultation fee must go directly from client → lawyer. MoreInLaw - Online (super admin) must never hold the lawyer's funds.*

> **Scope note:** This document assumes **no platform fee is taken on the payment rail** — the client pays the lawyer's consultation fee and nothing else flows through us. (Any monetization is handled outside the payment path and is out of scope here.) That means the custody question is clean: *does the lawyer's money ever touch our node?*

> **The one question that decides everything:** *"When the client's payment settles, whose node did the money land in first?"*
> - **Our node first** → **custodial** → avoid.
> - **The lawyer's wallet directly** → **non-custodial** → this is what we want.

---

## ✅ Implementation status (current)

**As of 2026-07, the Lightning rail runs Method 2 (native inline QR from the lawyer's lightningURL) with LUD-21 `verify` confirmation, and keeps Method 1 (our BTCPay) as a labeled custodial fallback.**

- **Primary — Method 2 (§3), LIVE.** [`generate_invoice`](../../src-rust/paywall/src/handlers/invoice.rs) resolves the lawyer's `lightning_contact` via `lnurl_request_invoice()` ([btcpay.rs](../../src-rust/paywall/src/services/btcpay.rs)), mints a BOLT11 on the **lawyer's own wallet**, and — when the callback returns a LUD-21 `verify` URL — renders that QR **inline** in [`LightningPaymentModal.tsx`](../../src/components/Client/Calendar/LightningPaymentModal.tsx). Confirmation polls the lawyer's `verify` URL via `check_lnurl_verify()`. The invoice is tagged non-custodial by the `invoices.verify_url` column.
- **Fallback — Method 1 (§2).** If the lawyer's wallet is unreachable or lacks LUD-21 `verify`, the same handler falls back to minting on the platform BTCPay store and forwarding — the pre-existing custodial flow, now explicitly a fallback (`verify_url` NULL). A **save-time probe** (`GET /probe-lnurl`) warns the lawyer in Profile → Wallet when their address will land on this path.
- **Not used:** Method 3 (dedicated `/pay` tab), Method 4 (manual), and Family B under a *platform* account. Method 3 stays an easy future UI variant on the same backend.

> See [WALLET_PAYMENT_SETUP.md](WALLET_PAYMENT_SETUP.md) Steps 3–4 for the wired flow, and [ONCHAIN_PAYMENT_METHODS_COMPARISON.md](ONCHAIN_PAYMENT_METHODS_COMPARISON.md) for the on-chain sibling analysis.

---

## 0. Vocabulary (read this first)

| Term | What it means here |
|------|--------------------|
| **Lawyer's lightningURL** | The lawyer's own Lightning Address / LNURL (lud16), e.g. `atty.reyes@getalby.com`. Stored in the DB as `lightning_contact`. Resolves to **the lawyer's wallet**, not ours. |
| **BOLT11 invoice** | A one-time "check for X sats" string a wallet decodes and pays. Whoever *issued* it receives the money. Single-use, amount-locked, expires. |
| **BOLT12 offer** | The next-gen replacement for BOLT11 — a **reusable, static** `lno1…` offer that needs no web server (see §7). |
| **Custodial** | The lawyer's money passes through **our** node before reaching them. We could technically withhold it → money-transmitter exposure. |
| **Non-custodial** | The invoice/offer the client pays was **issued by the lawyer's wallet**. Money settles client → lawyer. We never touch it. |
| **LUD-21 `verify`** | Optional LNURL feature letting us confirm the lawyer's invoice was paid, without holding funds. |

**Critical distinction:** an invoice **issued by our node/account** = we receive the money = custodial. An invoice/offer **issued by the lawyer's wallet** = the lawyer receives the money = non-custodial. This is true no matter *which software* generates the QR (BTCPay, Alby, LNbits…). See §6.

---

## 1. The Methods at a Glance

| # | Method | Who issues the invoice | Money lands first in | Custodial? | In-app UX | Status |
|---|--------|------------------------|----------------------|-----------|-----------|--------|
| **1** | Our BTCPay Server hosted checkout (external link) | **Our BTCPay** | **Our node** | ❌ Custodial | Redirect out | ◑ **Fallback only** |
| **2** | Native QR from lightningURL (inline in modal) | **Lawyer's wallet** (LNURL) | Lawyer's wallet | ✅ No | QR inside our modal | ✅ **LIVE — default** ⭐ |
| **3** | Native QR from lightningURL (new tab/page) | **Lawyer's wallet** (LNURL) | Lawyer's wallet | ✅ No | QR on a dedicated page | ○ Future UI variant |
| **4** | Manual (show lightningURL + amount, user copies) | **Lawyer's wallet** (user's wallet resolves) | Lawyer's wallet | ✅ No | Copy/paste, no QR | ○ Not built |
| **B** | External hosted generator (Alby Hub, LNbits, Zaprite…) | **Depends on account owner** | Depends (see §6) | ↕ Conditional | Redirect / embed | n/a (lawyer's choice of backend) |

**Bottom line:** Method 1 is the only custodial option — and we now run it **only as a fallback**. **Method 2 is the live default** (non-custodial, inline). Methods 3/4 are non-custodial variants we haven't built. Family **B** (external generators) is custodial or not depending purely on *whose account backs it* (§6).

---

## 2. Method 1 — Our BTCPay Server Hosted Checkout (External Link, Custodial) — *now the labeled fallback*

> **Status:** LIVE, but **fallback only** — used when the lawyer's wallet is unreachable or lacks LUD-21 `verify`. Tagged by `invoices.verify_url IS NULL`. See §3 for the primary path.

We create a BTCPay invoice for the consultation fee and send the client to BTCPay's hosted checkout.

```
   CLIENT                OUR BTCPAY NODE (super admin)            LAWYER WALLET
     |                          |                                     |
     |  1. request invoice      |                                     |
     |------------------------->| creates BOLT11                      |
     |  2. redirect to          |                                     |
     |     btcpay.us/i/xxxx     |                                     |
     |<-------------------------|                                     |
     |  3. pays                 |                                     |
     |========================> [ AMOUNT LANDS HERE ] <=== custody!    |
     |                          | 4. our code forwards --------------->|
     |                          |    (later, discretionary)           |
```

The lawyer's money sits in our node until our forwarder pushes it out. That window — however short — *is* custody.

### Pros
- **Most robust & battle-tested.** BTCPay handles expiry, over/underpayment, QR, refunds, webhooks.
- **Reliable confirmation** via webhook ("Settled").
- **Works even if the lawyer has no LNURL** — we mint the invoice.

### Cons
- **❌ Custodial — the disqualifier.** Lawyer's money transits the super admin's node → money-transmitter / trust-account exposure.
- **Leaves the app** — redirect breaks the flow and adds a phishing-lookalike surface.
- **Forwarding can fail** → lawyer's money stranded pending manual intervention.
- **We become the single point of failure** for every lawyer's income.
- **We must run and secure the node** (BTCPay + LND + backups + uptime).

### Non-Custodial Variant — Per-Lawyer Stores

The checkout page above is custodial **only because the invoice is issued by *our* store**, backed by *our* wallet/node. That is not inherent to BTCPay checkout — it's a consequence of whose store issues the invoice.

**If instead each lawyer has their own store, the same BTCPay checkout becomes non-custodial.** A per-lawyer store is set up with:
- **On-chain:** the lawyer's **xpub** imported watch-only → BTCPay derives receive addresses but holds no keys and cannot spend.
- **Lightning:** the lawyer's **own node** connected via a **restricted (invoice-only) macaroon** → funds settle in the lawyer's node, not ours.

With this wiring, the client still gets a familiar BTCPay checkout page, but the money lands directly with the lawyer — no forwarding, no custody window.

**Two sub-cases, and the distinction matters:**

| Where the lawyer's store lives | Fund custody | Privacy from super admin | Notes |
|--------------------------------|:---:|:---:|-------|
| **On *our* instance** (per-lawyer store) | ✅ Non-custodial (xpub / own node) | ❌ None — we operate the instance and can read all store data | We still host and operate the rails; see §6.5 |
| **On the lawyer's *own* instance** | ✅ Non-custodial | ✅ Private | At this point it's effectively just the lawyer's own endpoint — equivalent to consuming their lightningURL / BOLT12 via Methods 2/3/4 |

**Requirement this imposes:** choosing the BTCPay-checkout route non-custodially means **every lawyer must have their own store** (and, for real privacy, their own instance). That is operational overhead per lawyer — store creation, xpub/node onboarding, credential handling — which the native methods (2/3/4) avoid by simply reading the lawyer's lightningURL.

> **Verdict:** BTCPay checkout is only custodial when *we* own the issuing store. Per-lawyer stores make it non-custodial, but a store **on our instance** removes fund custody **without** giving the lawyer privacy from us; only a store on the lawyer's **own instance** achieves both — at which point Methods 2/3/4 get you the same outcome with far less operational overhead. See §6.5 for the full per-lawyer-store analysis.

---

## 3. Method 2 — Native QR from lightningURL, Inline (Non-Custodial) ⭐ — *LIVE, this is what we run*

> **Status:** ✅ **Implemented and default.** Wired via `lnurl_request_invoice()` + `check_lnurl_verify()` in [btcpay.rs](../../src-rust/paywall/src/services/btcpay.rs), driven by [`generate_invoice`](../../src-rust/paywall/src/handlers/invoice.rs) and rendered inline in [`LightningPaymentModal.tsx`](../../src/components/Client/Calendar/LightningPaymentModal.tsx). Non-custodial invoices are marked by `invoices.verify_url`.

Our backend resolves the **lawyer's lightningURL**, asks *the lawyer's wallet* for a BOLT11, and renders that QR **inside our own modal**. (The implemented function is `lnurl_request_invoice()` in `btcpay.rs`; the older `../historical_docs/SPLIT_PAYMENT_FLOW.md` sketch called this `fetch_lnurl_invoice()`.)

```
   CLIENT          OUR PAYWALL (algorithm)      LAWYER's LNURL         LAWYER WALLET
     |                    |                          |                      |
     |  open modal ------>| resolve lightningURL --->| returns BOLT11       |
     |                    |<-------------------------| (issued by lawyer)   |
     |  QR shown IN modal  |                                                 |
     |<-------------------|                                                 |
     |  scan & pay ===================================================>[ LANDS HERE ]
     |                    | poll LUD-21 verify ----->| settled? true        |
     |  success <---------|                                                 |
```

### Pros
- **✅ Non-custodial.** Invoice issued by the lawyer's wallet; settlement is client → lawyer.
- **Stays in-app.** No redirect. Best conversion, consistent branding.
- **Amount is locked** (we fetched the invoice for the exact fee).
- **Verifiable** via LUD-21 `verify` when the wallet supports it.
- **No node for us to run** — we only make outbound HTTPS calls.

### Cons
- **We build & maintain the LNURL client** (resolve lud16 → callback → BOLT11), incl. HTTPS validation and **decoding the returned invoice to confirm amount/destination** (don't blindly trust the endpoint).
- **Depends on the lawyer's wallet/endpoint being online.** Down → `502`, client can't pay.
- **Confirmation is weaker without LUD-21** — fall back to trusting the lawyer.

> **Verdict:** ⭐ Recommended default — **and now the shipped implementation.** Best balance of non-custodial guarantee + UX + confirmation.

---

## 4. Method 3 — Native QR from lightningURL, New Tab/Page (Non-Custodial)

**Identical money mechanics to Method 2** — same LNURL resolution, same non-custodial guarantee — but the QR renders on a dedicated route/tab.

```
   [ Bookings page ] --(open)--> [ /pay/:sessionId  full page or new tab ]
                                   big QR, lightning: deep-link button,
                                   amount, countdown, live status
```

### Pros
- **✅ Non-custodial** — same as Method 2.
- **More screen real estate** — larger QR, clearer instructions; better on mobile.
- **`lightning:` deep-link / "Open in Wallet"** works great for same-device mobile payment.
- **Shareable / re-openable URL** — client can reload without losing state.

### Cons
- **More navigation friction** — must handle "return to booking" and refresh/back state.
- **Marginally larger phishing surface** — a standalone URL is easier to imitate (mitigate: own domain, show lawyer name + amount).
- **Same LNURL-client cost as Method 2**, plus cross-tab status plumbing (the booking tab must learn payment succeeded via shared poll / storage event / postMessage).

> **Verdict:** Same custody win as Method 2. Prefer it when mobile deep-linking or a shareable pay link matters. Ship as a thin UI variant of Method 2 (no backend change).

---

## 5. Method 4 — Manual (Show lightningURL + Amount, User Copies)

We display the **lawyer's raw lightningURL and the amount**. The client pastes it into their **own** wallet and pays. We render no QR and issue no invoice.

```
   CLIENT (own wallet)                   AUTODRAFTER                 LAWYER WALLET
     |  sees "Pay atty.reyes@getalby.com — 1,000 sats" <---|              |
     |  paste into wallet, confirm amount                  |              |
     |==================================================================>[ LANDS HERE ]
     |                                       | (we don't know unless we poll LUD-21)
```

### Pros
- **✅ Maximally non-custodial & trustless.** No invoice minted, no redirect, no funds touched.
- **Zero infrastructure.** Nothing to break server-side.
- **Most transparent** — the client sees exactly who they pay.
- **Resilient** — works even if our backend LNURL resolution is down.

### Cons
- **Worst UX, highest error rate** — client types the amount → typos, underpayment, wrong-address paste.
- **No reliable confirmation** — booking-release becomes manual/trust-based.
- **Not all wallets accept a pasted Lightning Address** the same way.
- **No expiry / amount-lock.**

> **Verdict:** Keep as an "advanced / pay manually" fallback, not the default. Strongest on custody, weakest on reliability.

---

## 6. Family B — External / Hosted Invoice Generators (Alby Hub, LNbits, Zaprite, processors)

**Key reframe: these are not a separate payment *method* — they are a choice of *who hosts the invoice generator*.** The custody outcome depends entirely on **whose account owns it**:

- **Lawyer owns the account/node** → their lightningURL simply resolves there → this collapses into **Methods 2/3/4** → **non-custodial for us**. The lawyer's choice of backend is theirs; we don't care whether their lightningURL points at Alby Hub, LNbits, or a Voltage node.
- **We (super admin) own the account/node** → we mint the invoice → **custodial**, same problem as Method 1, just a different brand of processor.

```
        WHOSE account backs the generator?
        ┌───────────────────────────┬───────────────────────────┐
        │  Lawyer-owned              │  Platform-owned            │
        │  → non-custodial (=2/3/4)  │  → custodial (=Method 1)   │
        └───────────────────────────┴───────────────────────────┘
```

### Provider comparison

| Provider | What it is | If **lawyer**-owned | If **platform**-owned | Notes |
|----------|-----------|---------------------|-----------------------|-------|
| **Alby Hub** | Self-sovereign Lightning node manager; gives the owner a Lightning Address + invoice API | ✅ Non-custodial; ideal backend for a lawyer's lightningURL | ❌ Custodial (we'd hold funds) | Alby has moved *away* from custodial hosted accounts toward Alby Hub self-custody — good direction for us. Lawyer runs it (or Alby-hosted Hub); we just consume their lightningURL. |
| **Alby (hosted getalby.com address)** | Hosted Lightning Address | ✅ Not *our* custody (it's the lawyer's account) — though Alby briefly custodies until swept | n/a (we wouldn't) | Simplest for a non-technical lawyer to get a lightningURL. Custody risk is the lawyer's, not ours. |
| **LNbits** | Self-hosted wallet/accounts system w/ LNURL-pay & paylink extensions | ✅ Non-custodial for us if lawyer-hosted | ❌ Custodial if we host & issue | Flexible; lawyer can generate a static LNURL-pay link/QR themselves. |
| **Zaprite** | Hosted checkout/invoicing that connects to the *merchant's own* wallet/BTCPay | ✅ If it points at the lawyer's own wallet | ❌ If it points at ours | Nice hosted UX without us running infra, but adds a third party in the path. |
| **OpenNode / IBEX / Bitnob / WoS / Strike** | Third-party custodial processors / wallets | ↕ The account owner custodies | ❌ Custodial if it's our account | Convenient, but introduces a third-party custodian + KYC + ToS risk. Prefer only as the lawyer's own choice. |

### Pros of using an external hosted generator (vs. our own BTCPay)
- **No infrastructure for us to run** if the lawyer owns it — offloads node ops, uptime, backups.
- **Fast onboarding** — a lawyer can get a working lightningURL in minutes (esp. Alby).
- **Mature checkout UX & confirmation** on the hosted side.

### Cons
- **Custody flips the moment *we* own the account** — using Alby/LNbits/OpenNode under *our* account is just Method 1 with extra steps and no benefit.
- **Third-party dependency & trust** — an external processor can go down, change ToS, freeze funds, or require KYC.
- **External redirect / embed** — same phishing-surface and off-app concerns as Method 1.
- **Less control** over branding and error handling than the native methods.

> **Verdict:** Don't run any of these under a **platform** account — that reintroduces custody. Their legitimate role is as the **lawyer's own** wallet backend, in which case they're invisible to us and simply feed Methods 2/3/4. Recommend Alby Hub (self-custodial) as the suggested backend for lawyers who need one.

## 6.5 BTCPay Server: Instances, Stores, and the Per-Lawyer Store Model

### Instance vs Store

| Layer | What it is | Who controls it |
|-------|-----------|-----------------|
| **Instance (server)** | One deployment of the BTCPay Server software (on the Mini PCs / a VPS). One instance hosts many stores. | The **server admin = super admin**. Has root + database + filesystem access to *everything* on the box. |
| **Store** | A logical account inside an instance, with its own on-chain wallet config and its own Lightning node connection. | The **store owner** (could be delegated to a lawyer), but the server admin can still see and alter it. |

A single instance can run one store per lawyer. This is the "per-lawyer store" model evaluated below.

### How on-chain and Lightning custody differ *inside a store*

Custody is **not** a property of "having a store." It depends on how each rail is wired:

**On-chain wallet — non-custodial if set up correctly:**
- Set the store's wallet by **importing the lawyer's xpub (extended *public* key)** → a **watch-only** wallet.
- BTCPay derives receive addresses and watches the chain, but **holds no private key and cannot spend**. The client pays directly to an address the lawyer controls. No forwarding step, no custody window.
- ❌ **Do NOT** use "let BTCPay generate a wallet" — that stores the **seed on the server** and is custodial.

**Lightning — custody depends on which node the store points at:**
- **Internal/shared node** (the instance's built-in node) → funds land in the **super admin's node** → **custodial. Avoid.**
- **The lawyer's own external node** (via connection string) → funds settle in the lawyer's node → non-custodial *for settlement*. But the **connection string/macaroon lives on the super admin's server**. Use a **restricted, invoice-only macaroon**, never an admin macaroon, to minimize what that credential can do.

### The setup process (per-lawyer store)

```
1. Super admin creates a store for the lawyer on the instance.
2. On-chain:   lawyer imports THEIR xpub (watch-only).           → non-custodial receive
   Lightning:  lawyer pastes THEIR own node connection string
               with a restricted (invoice-only) macaroon.        → funds land in lawyer's node
3. Store issues invoices; client pays → funds go to the lawyer's
   addresses / node directly. No platform forwarding.
4. Super admin's role is limited to hosting + invoice generation.
```

### What this model does and does NOT achieve

| Question | Answer |
|----------|--------|
| Does the super admin **hold** the lawyer's on-chain funds? | **No** — watch-only xpub means no keys, no ability to move funds. |
| Does the super admin **hold** the lawyer's Lightning funds? | **Only if** the store uses the internal node. With the lawyer's own node, no — but the super admin's box stores the node credential. |
| Does the lawyer have **privacy from the super admin**? | **No.** The instance operator can read all store data (xpubs, addresses, invoices, amounts, connection strings) from the database/filesystem. Privacy exists only *vs. third parties*, not *vs. the operator*. |
| Is the super admin **legally not responsible**? | **Undetermined by technology.** Non-custody is a strong argument, but operating the payment rails for others is a **legal determination**, not a technical guarantee. |
| Can the super admin **tamper** with a store? | Technically yes (e.g., swap an xpub, read a macaroon). Trust in the operator is still required on a shared instance. |

### When to use it

- **Acceptable** as a middle-ground when lawyers can't self-host but you want to avoid holding on-chain funds: per-lawyer stores with **xpub-only on-chain** + **lawyer's own Lightning node (invoice-only macaroon)**.
- **Not sufficient** if the lawyer needs **privacy from the platform** or a clean "we operate nothing" story — for that, the lawyer must run their **own instance/wallet** and expose only a **lightningURL / BOLT12 offer**, which MoreInLaw - Online consumes via Methods 2/3/4. That keeps the payment rail — not just the keys — out of our hands.

> **Verdict:** The per-lawyer store model removes *fund custody* (done right) but **not operator visibility or operational responsibility**. It is strictly weaker on privacy than the lawyer holding their own node and us consuming their lightningURL/BOLT12.

---

## 7. BOLT12 — Significance

**BOLT12 ("Offers") is the successor to BOLT11 invoices.** Instead of a single-use, amount-locked, expiring invoice that must be freshly fetched over an HTTPS LNURL endpoint, BOLT12 introduces a **reusable static "offer"** (an `lno1…` string / QR).

### Why it matters for MoreInLaw - Online

| BOLT11 + LNURL (today's Methods 2/3/4) | BOLT12 Offers |
|----------------------------------------|---------------|
| One invoice per payment; must fetch each time | **One static offer**, reused by many clients & payments |
| Requires the lawyer to run an **HTTPS LNURL server** (a web endpoint that can be down/misconfigured) | **No web server** — the payer's wallet fetches an invoice over the **Lightning network itself** (onion messages + blinded paths) |
| Recipient node identity somewhat exposed | **Blinded paths hide the recipient node** → better privacy |
| Amount fixed at fetch time | Amount can be **fixed or payer-chosen** |

**Concrete MoreInLaw - Online win:** a lawyer could publish **one static BOLT12 offer** (e.g., embedded in their Nostr kind-0 profile alongside their lightningURL). Clients pay it **directly and non-custodially**, with **no fragile HTTPS LNURL endpoint** to keep alive — removing the biggest failure mode of Methods 2/3 ("lawyer's LNURL endpoint is down → 502"). It's the most elegant, future-proof form of the native non-custodial approach.

### Caveats
- **Wallet & node support is still maturing.** Paying offers needs a payer wallet that supports BOLT12; serving them needs the lawyer's node (CLN, LDK, phoenixd, etc.) to support **onion messages**. Not every wallet does yet.
- **The lawyer's node still must be online** to answer the invoice request (BOLT12 removes the *web server*, not the need for a live node).
- No LUD-21-style third-party `verify` — confirmation comes from the payment proof itself.

> **Positioning:** BOLT12 is an **upgrade path** for Methods 2/3, not a separate custody model. Adopt it opportunistically: when a lawyer's wallet supports offers, prefer a BOLT12 offer over the LNURL round-trip; otherwise fall back to BOLT11 + LNURL.

---

## 8. LunaNode — Needed, Optional, or Unnecessary?

**What it is:** LunaNode is a **cloud VPS hosting provider** (well-known in the Bitcoin community mainly because **BTCPay Server offers a one-click LunaNode deployment**). It is *hosting infrastructure* — a place to run BTCPay Server / LND in the cloud. It is **not** a payment method, wallet, or custody model in itself.

**How it relates to the goal:** LunaNode only matters if you decide to run **your own BTCPay/LND in the cloud**. Running our own BTCPay for the lawyer's funds is exactly the **custodial Method 1** we're avoiding. And you already run BTCPay on the **Mini PCs (PhysicalNode)** — so a cloud host would be an alternative to that, not a new capability.

| If you choose… | Is LunaNode… |
|----------------|--------------|
| Non-custodial Methods 2/3/4 (recommended) | **Unnecessary** — nothing of ours to host; we only make HTTPS calls to lawyers' lightningURLs |
| BOLT12 offers | **Unnecessary** — the lawyer's node serves the offer, not us |
| Keep Method 1 but move BTCPay off the Mini PCs into the cloud | **Optional** — one convenient VPS option among many (any VPS works); nice because of the one-click BTCPay deploy |
| Lawyers self-hosting their own node in the cloud | Their choice, their account — irrelevant to us |

> **Verdict: OPTIONAL, and unnecessary for the stated non-custodial goal.** LunaNode is a convenience for cloud-hosting *your own* BTCPay — which is the custodial path. For Methods 2/3/4 and BOLT12 it adds nothing. Only reach for it if you consciously keep a platform-run BTCPay (Method 1 fallback) and prefer cloud hosting over the Mini PCs.

---

## 9. Side-by-Side Comparison Matrix

| Dimension | 1. Our BTCPay | 2. Native QR (modal) | 3. Native QR (tab) | 4. Manual | B. External (lawyer-owned) | B. External (platform-owned) |
|-----------|:---:|:---:|:---:|:---:|:---:|:---:|
| **Lawyer's money routes through us** | ❌ Yes | ✅ No | ✅ No | ✅ No | ✅ No | ❌ Yes |
| **Meets non-custody goal** | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ |
| **In-app experience** | Redirect | Best | Good | Poor | Redirect/embed | Redirect/embed |
| **Auto payment confirmation** | ✅ Strong | ◑ LUD-21 | ◑ LUD-21 | ✗ Weak | ◑ (provider) | ✅ Strong |
| **Amount enforced** | ✅ | ✅ | ✅ | ✗ | ✅ | ✅ |
| **Works if lawyer has no wallet** | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ |
| **Infra we must run** | ❌ High | ✅ None | ✅ None | ✅ None | ✅ None | ❌ Yes |
| **Money-transmitter risk** | ❌ High | ✅ Low | ✅ Low | ✅ Lowest | ✅ Low | ❌ High |
| **Mobile deep-link** | ◑ | ◑ | ✅ | ◑ | ◑ | ◑ |
| **Per-lawyer store on our instance** | on-chain: ✅ No (xpub) · LN: ⚠️ depends on node | ✅/⚠️ | Store-hosted | ✅ Provider | ✅ | ⚠️ We host, no privacy from us | ⚠️ Legal, not technical |


Legend: ✅ good / ◑ conditional / ❌ bad or disqualifying.

---

## 10. Scenarios

**A — "Regulator asks: are you a money transmitter?"**
- Method 1 / platform-owned external: hard conversation — the money passed through, and was controllable by, our node.
- Methods 2/3/4 / lawyer-owned external: clean answer — we route the client to the lawyer's own wallet and never hold, forward, or control funds.

**B — "Lawyer's wallet/endpoint is offline at booking time."**
- Method 1: still works (we mint & hold). Methods 2/3/BOLT12: blocked until reachable. Method 4: blocked in the client's wallet.
- Takeaway: offer Method 1 (or a platform-owned generator) **only** as an explicit fallback for lawyers with no reachable wallet — never the silent default.

**C — "Client underpays / wrong amount."**
- Methods 1/2/3/B: can't happen (amount-locked). Method 4: very possible (user-typed).

**D — "Prove the booking was paid before releasing the meeting link."**
- Method 1 / platform-owned: definitive. Methods 2/3: definitive with LUD-21, else trust. BOLT12: payment proof. Method 4: weakest.

---

## 11. User Stories

**Client — Maria (mobile):** "A QR appeared right in the app *(Method 2)*; I tapped 'Open in Wallet' *(Method 3)*, my wallet had the exact amount pre-filled, I confirmed, done — never left the app, never typed an amount."
> Contrast (Method 4): "It showed me an address and told me to pay 1,000 sats — I wasn't sure I typed the amount right, and the app didn't seem to know I'd paid."

**Lawyer — Atty. Reyes:** "The sats land straight in my own wallet the instant the client pays — no waiting on MoreInLaw - Online to forward anything, no way for them to hold my money. I set my Lightning Address (or a BOLT12 offer) once in Profile → Lightning."

**Lawyer — Atty. Cruz (wants zero setup, uses Wallet of Satoshi)**
> "I'm not running a node or messing with xpubs. I installed Wallet of Satoshi, and it gave me `lawyer@wallet.example`. I pasted that into Profile → Lightning as my lightningURL. Done."
>
> How the client then pays Atty. Cruz — same non-custodial guarantee for MoreInLaw - Online regardless of method:
> - **Method 2 (inline QR):** MoreInLaw - Online resolves `lawyer@wallet.example`, fetches a BOLT11 from WoS, and shows the QR in the modal. The client scans it; the sats land in Atty. Cruz's WoS account. MoreInLaw - Online never touches the money.
> - **Method 3 (new tab):** identical, but on a `/pay` page with an "Open in Wallet" deep-link — nicer on mobile.
> - **Method 4 (manual):** MoreInLaw - Online just displays `lawyer@wallet.example` + the amount; the client pastes it into their own wallet.
>
> **Custody outcome:** In every case the money goes client → Atty. Cruz's WoS account. **The super admin holds nothing.** The only custodial relationship is between Atty. Cruz and WoS — his choice, his risk. The trade-off he accepts: WoS custodies his funds and can see his activity, and (if WoS doesn't expose LUD-21) MoreInLaw - Online can't cryptographically confirm his leg, so it falls back to trusting him to verify receipt.

*(This is the recurring pattern for any custodial-address wallet: it's non-custodial from the platform's side and custodial from the lawyer's side. The lawyer trades self-sovereignty for convenience — and that trade never lands custody back on the super admin.)*

**Super Admin — Compliance:** "I want MoreInLaw - Online to be a **broker, not a bank**. Non-custodial methods mean the lawyer's money never enters our node. I'll only keep a platform-run generator as a labeled custodial fallback."

**Developer:** "Methods 2 and 3 share one backend (`fetch_lnurl_invoice()` + LUD-21); Method 3 is a `/pay/:sessionId` UI variant. External generators owned by the lawyer need *zero* new code — they're just another lightningURL. BOLT12 is a later drop-in that removes the LNURL HTTPS dependency."

---

## 12. Recommendation

**Best method: Method 2 (native QR, inline)** — non-custodial, in-app (best conversion), amount-locked, verifiable. ✅ **This is what we shipped** — see [Implementation status](#-implementation-status-current).

1. **Default: Method 2** (native QR, inline) — ✅ **DONE / live.**
2. **Mobile / shareable: Method 3** (native QR, new tab) — *not built;* same backend, add a `/pay` page with a `lightning:` deep-link.
3. **Advanced/fallback: Method 4** (manual) — *not built;* for power users or when LNURL resolution fails.
4. **Lawyer wallet backend:** recommend **Alby Hub (self-custodial)** for lawyers who need one; any lawyer-owned generator (LNbits, Zaprite→own wallet) is fine and invisible to us.
5. **Future upgrade: BOLT12 offers** — adopt per-lawyer as wallet support lands; removes the fragile LNURL endpoint.
6. **Custodial fallback only: Method 1 (our BTCPay)** — ✅ **live as the fallback** for lawyers whose wallet is unreachable or lacks LUD-21 `verify`, tagged `verify_url IS NULL`; a save-time probe warns them. **LunaNode** is optional and only relevant here.

**Guiding rule to encode in product & code:** *We never issue an invoice for the lawyer's fee — we fetch it from the lawyer's own lightningURL (or BOLT12 offer) so the money is theirs from the first hop. We run no node that holds the lawyer's funds.*

---

## 13. Decision Tree — Which Setup for Which Lawyer

The method (2 / 3 / 4) is a **UI choice**; the tree below decides the **lawyer's wallet backend**, which is what determines custody and privacy. In every green branch, the money settles to the lawyer and the super admin holds nothing.

```
START: How does the lawyer want to receive funds?
│
├─ Wants FULL self-sovereignty + privacy from the platform?
│   │
│   ├─ Can/will run their own node?
│   │     └─► Own node → expose lightningURL (LNURL) or BOLT12 offer
│   │         ➜ Methods 2/3/4   ✅ non-custodial · ✅ private from us   ★ BEST
│   │
│   └─ Wants self-custody but won't run raw infra?
│         └─► Alby Hub (self-custodial) → lightningURL
│             ➜ Methods 2/3/4   ✅ non-custodial · ◑ some hosting trust
│
├─ Just wants it to work, OK trusting a custodial provider?
│     └─► Wallet of Satoshi (or similar) Lightning Address → lightningURL
│         ➜ Methods 2/3/4   ✅ non-custodial FOR US · ⚠️ custodial to WoS
│                            · ⚠️ LUD-21 verify maybe absent → trust-based confirm
│
├─ Prefers on-chain / watch-only, can't self-host, but has a wallet?
│     └─► Per-lawyer store on OUR instance:
│           • on-chain: import lawyer's xpub (watch-only)
│           • Lightning: lawyer's own node + invoice-only macaroon
│         ➜ ✅ non-custodial for funds · ❌ NO privacy from us · ⚠️ we operate rails
│
└─ Has NO Lightning wallet and won't set one up?
      └─► Custodial fallback: OUR BTCPay issues the invoice
          ➜ Method 1   ❌ CUSTODIAL — label it clearly, last resort only
```

**Reading the tree:** everything above the last branch keeps the super admin out of custody. Prefer the topmost branch a given lawyer can actually commit to. Drop to Method 1 only when the lawyer has no wallet at all — and mark it custodial in the UI.



*Cross-references: [WALLET_PAYMENT_SETUP.md](WALLET_PAYMENT_SETUP.md) (the wired end-to-end flow), [ONCHAIN_PAYMENT_METHODS_COMPARISON.md](ONCHAIN_PAYMENT_METHODS_COMPARISON.md) (on-chain sibling), `../historical_docs/PAYMENT_FUND_FLOW.md` (custody analysis), `../historical_docs/SPLIT_PAYMENT_FLOW.md` (original non-custodial LNURL sketch — now obsolete for the fee split), `src/components/ProfileSettings/components/Wallet.tsx` (where the lawyer sets their lightningURL). Live code: `src-rust/paywall/src/handlers/invoice.rs` + `services/btcpay.rs`.*
