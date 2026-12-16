# MoreInLaw - Online Payment Fund Flow — Technical Reference

> **⚠️ SUPERSEDED (December 2026):** this describes the platform-custodial path and its 10% fee. Both were removed: every payment now goes straight to the lawyer's own store or wallet.

**Prepared for:** Tax Advisor / Legal Counsel  
**Purpose:** Accurate technical description of how client payments flow through the MoreInLaw - Online platform, where funds are held, and the platform's role at each step.  
**Scope:** Lightning Network payments and on-chain Bitcoin payments.

---

## 1. System Components

| Component | What It Is | Role in Payments |
|-----------|-----------|-----------------|
| **Client (user)** | Person booking a legal consultation | Initiates and sends payment |
| **MoreInLaw - Online App** | React web application | Displays invoices, QR codes, payment status |
| **Paywall Service** | Rust microservice (port 8084) | Orchestrates payment logic; calls BTCPay |
| **BTCPay Server** | Open-source Bitcoin payment processor (self-hosted) | Generates invoices, receives funds, sends payouts |
| **Attorney Wallet** | The lawyer's own Lightning/Bitcoin wallet | Final destination of attorney's share |
| **Platform Wallet** | The company's Lightning address / Bitcoin wallet within BTCPay | Retains the platform's 10% service fee |

The platform runs its own BTCPay Server instance. BTCPay is both the **invoice engine** and the **custodian** of funds between receipt and payout.

---

## 2. Platform Fee

The platform charges a **10% service fee** on every paid consultation. This is configured as a single global rate (`PLATFORM_FEE_PERCENTAGE=10`) — there are no per-attorney tiers or variable rates.

---

## 3. Lightning Network Payment Flow (Current Architecture)

Lightning Network is an instant Bitcoin payment layer. Payments settle in seconds.

### Primary Path: Direct-to-Attorney-Wallet (Non-Custodial)

As of the current implementation, the **primary path mints the BOLT11 invoice directly on the attorney's own Lightning wallet**, not on the platform's BTCPay node. The paywall service (`handlers/invoice.rs`) verifies the attorney's wallet against a tiered set of standards — LUD-21 (`lud21_direct`), Nostr Wallet Connect (`nwc_verify`), and NIP-57 zap verification (`nip57_zap_verify`) — and, when one of these succeeds, requests the invoice straight from that wallet. In this path:

- The client's payment goes directly into the attorney's own wallet; the platform's BTCPay node never touches or custodies the attorney's share.
- The platform still collects its 10% fee, but as a separate invoice/mechanism rather than by forwarding a cut out of custodied funds.
- There is **no custody window** for the attorney's share in this path — funds never land on a platform-controlled node before reaching the attorney.

### Fallback Path: Platform-Custodied Forward (used when the attorney's wallet lacks LUD-21/NWC/NIP-57 support)

When an attorney's configured wallet cannot be verified against any of the tiers above, the system falls back to the older, custodial single-invoice-then-forward model described below (`lawyer_btcpay_lightning_fallback` tier, backed by `invoices.forwarded_to_lawyer` / `forward_attempts` and `services/forwarder.rs`'s `lightning_payment_forwarder`). This fallback is the flow that involves platform custody:

```
CLIENT                    BTCPAY (Platform Node)           ATTORNEY WALLET
  |                              |                                |
  |  1. App requests invoice     |                                |
  |----------------------------->|                                |
  |                              | Creates BOLT11 invoice         |
  |  2. Receives invoice (QR)    | for full amount                |
  |<-----------------------------|                                |
  |                              |                                |
  |  3. Pays invoice             |                                |
  |----------------------------->| FULL AMOUNT lands here         |
  |                              | (consultation fee + 10%)       |
  |                              |                                |
  |                              | 4. Platform retains 10% fee    |
  |                              |    inside BTCPay wallet        |
  |                              |                                |
  |                              | 5. Paywall service resolves    |
  |                              |    attorney's Lightning wallet |
  |                              |    (within ~60 seconds)        |
  |                              |                                |
  |                              | 6. BTCPay pays attorney's      |
  |                              |    share to attorney wallet    |
  |                              |-------------------------------->|
  |                              |                                |
  |  7. App shows meeting link   |                                |
  |<-----------------------------|                                |
```

### Fee Calculation (Lightning)

The platform fee is a **surcharge added on top** of the attorney's rate — not deducted from it.

```
Attorney's rate:        1,000 sats
Platform fee (10%):       100 sats  ← client pays this on top
Total client pays:      1,100 sats

Attorney receives:      1,000 sats  ← full rate, unchanged
Platform retains:         100 sats  ← stays in BTCPay wallet
```

### Custody Window (Lightning, Fallback Path)

- The **full 1,100 sats land in the platform's BTCPay Lightning node**
- The paywall service polls for payment confirmation (every 3 seconds)
- Once confirmed, a background task forwards 1,000 sats to the attorney
- The forwarding typically completes within **60 seconds** of payment
- During this window, the platform is in technical custody of the attorney's share

### With BTCPay Prism Plugin (Proposed Alternative)

BTCPay Prism is a plugin that configures automatic payment splitting inside BTCPay. If implemented:

```
CLIENT                    BTCPAY (Platform Node)           ATTORNEY WALLET
  |                              |                                |
  |  Pays invoice                |                                |
  |----------------------------->| Payment received               |
  |                              |                                |
  |                              | Prism rule fires immediately:  |
  |                              |  → 90% to attorney wallet ---->|
  |                              |  → 10% stays in platform wallet|
  |                              |                                |
```

With Prism:
- The split is **automatic and near-instant** (seconds, not 60 seconds)
- The forwarding is a **configured rule**, not discretionary code
- The platform cannot selectively withhold the attorney's share
- The platform's role shifts from **payment receiver + re-payer** to **routing intermediary**

**Important caveat:** Even with Prism, the payment technically passes through the platform's BTCPay Lightning node before splitting. Whether this constitutes legal "custody" is a legal determination, not a technical one.

---

## 4. On-Chain Bitcoin Payment Flow

On-chain Bitcoin transactions are recorded directly on the Bitcoin blockchain. Confirmation takes 10–60 minutes depending on network conditions.

```
CLIENT                    BTCPAY (Platform Wallet)         ATTORNEY WALLET
  |                              |                                |
  |  1. App requests address     |                                |
  |----------------------------->|                                |
  |                              | Generates Bitcoin address      |
  |  2. Receives address (QR)    | owned by platform BTCPay wallet|
  |<-----------------------------|                                |
  |                              |                                |
  |  3. Sends BTC on-chain       |                                |
  |----------------------------->| FULL AMOUNT lands here         |
  |                              |                                |
  |                              | 4. Platform waits for          |
  |                              |    blockchain confirmations    |
  |                              |    (typically 3 confirmations) |
  |                              |                                |
  |                              | 5. Once settled:               |
  |                              |    platform_fee = amount × 10% |
  |                              |    lawyer_amount = amount - 10%|
  |                              |                                |
  |                              | 6. Background task (every 60s) |
  |                              |    sends lawyer_amount to      |
  |                              |    attorney's Bitcoin address  |
  |                              |-------------------------------->|
  |                              |                                |
  |  7. App shows meeting link   |                                |
  |<-----------------------------|                                |
```

### Fee Calculation (On-Chain)

The platform fee is **deducted from the received amount** — different from the Lightning model.

```
Client sends:           1,000,000 sats (example)
Platform fee (10%):       100,000 sats  ← deducted from received amount
Attorney receives:        900,000 sats

Platform retains:         100,000 sats  ← stays in BTCPay on-chain wallet
```

### Custody Window (On-Chain)

- The full amount lands in the **platform's BTCPay on-chain wallet**
- Confirmation requires blockchain finality (~3 confirmations, 30–60 minutes)
- After confirmation, a background task runs every 60 seconds to send attorney's share
- The platform is in **full custody** during the entire confirmation + forwarding period
- Maximum retries: 5 attempts over several minutes before requiring manual intervention

### Why Non-Custodial Is Impractical for On-Chain

Bitcoin's on-chain protocol does not support native payment splitting to multiple recipients without the sender constructing a multi-output transaction. Standard Bitcoin wallets send to one address. Any fee-splitting mechanism on-chain requires the platform to act as an intermediary. This is an industry-wide constraint, not specific to MoreInLaw - Online.

---

## 5. Platform's Role — Summary Comparison

| Aspect | Lightning (Current) | Lightning (With Prism) | On-Chain |
|--------|--------------------|-----------------------|----------|
| Funds land in platform wallet | Yes | Yes (briefly) | Yes |
| Platform can withhold attorney share | Yes (discretionary code) | No (configured rule) | Yes (discretionary code) |
| Custody duration | ~60 seconds | Seconds | 30–90 minutes |
| Forwarding trigger | Custom Rust code | BTCPay built-in rule | Custom Rust code (background task) |
| Platform's functional role | Payment receiver + re-payer | Routing intermediary | Payment receiver + re-payer |

---

## 6. What the Platform Does NOT Do

- The platform does **not** hold private keys to attorney wallets
- The platform does **not** have access to attorney funds after forwarding
- The platform does **not** commingle attorney funds with operating accounts — both sit within BTCPay Server's internal ledger pending forwarding
- The platform does **not** earn interest or benefit from the custody window

---

## 7. Pro Bono Path (No Payment)

Attorneys may issue single-use pro bono codes to clients. When a valid code is used:
- No invoice is created
- No Bitcoin changes hands
- The platform collects no fee
- The consultation proceeds at zero cost

---

## 8. Glossary

| Term | Plain-Language Definition |
|------|--------------------------|
| **Bitcoin** | A digital currency that exists on a public ledger (the blockchain). Transactions are irreversible and take 10–60 minutes to confirm. |
| **Lightning Network** | A payment layer built on top of Bitcoin that enables instant, near-zero-fee payments by routing through a network of payment channels. Payments settle in seconds. |
| **BOLT11** | The standard format for a Lightning payment invoice — a string of characters (like a check made out to a specific amount) that a sender's wallet can decode and pay. |
| **Satoshi (sat)** | The smallest unit of Bitcoin. 1 Bitcoin = 100,000,000 satoshis. |
| **LNURL / Lightning Address** | A protocol that lets Lightning wallets be identified by a human-readable address (e.g., `lawyer@getalby.com`), similar to an email address for receiving payments. |
| **HTLC** | Hash Time-Locked Contract — the cryptographic mechanism Lightning uses to route payments. Funds are locked until the recipient proves they received payment, ensuring atomicity. |
| **BTCPay Server** | An open-source, self-hosted payment processor for Bitcoin and Lightning. MoreInLaw - Online runs its own instance rather than using a third-party processor. |
| **BTCPay Store** | A logical account within BTCPay Server. MoreInLaw - Online has one store that acts as the platform wallet for all transactions. |
| **Custody** | Having control over funds — the ability to move, hold, or restrict them. Technical custody (funds passing through a node) may or may not equate to legal custody depending on jurisdiction. |
| **BTCPay Prism** | A BTCPay Server plugin that automatically splits incoming Lightning payments to multiple destinations according to configured percentages, without requiring custom code. |
| **Satoshi Dust Limit** | 546 satoshis — the minimum amount that can be sent in an on-chain Bitcoin transaction. Amounts below this threshold cannot be forwarded. |
| **Forwarding** | The act of sending the attorney's share from the platform's BTCPay wallet to the attorney's own wallet after a client payment is confirmed. |

---

## 9. Key Numbers

| Parameter | Value |
|-----------|-------|
| Platform service fee | 10% of every paid consultation |
| Lightning invoice expiry | 5 minutes |
| On-chain payment address validity | 24 hours |
| Lightning forwarding delay (current) | Within ~60 seconds of confirmation |
| Lightning forwarding delay (with Prism) | Seconds |
| On-chain confirmation requirement | ~3 blockchain confirmations (~30–60 min) |
| On-chain forwarding delay (after confirmation) | Up to 60 seconds (background task interval) |
| Maximum forwarding retry attempts | 5 (then requires manual review) |
| Minimum on-chain payout | 547 satoshis (dust limit + 1) |

---

*This document reflects the technical implementation as of the date of the repository snapshot reviewed. For questions about specific transactions, contact the development team with the relevant `invoice_id` or `payment_id` from the database.*
