# XBTPay: clients paying lawyers through the lawyer's own store

Clients can pay a consultation on-chain through the lawyer's store on the platform's XBTPay
server. The money goes straight to the lawyer, into their own wallet: MoreInLaw never holds it, and nothing in MoreInLaw can spend it. This sits next to the other on-chain option, paying the
lawyer's static Bitcoin address (`ONCHAIN_PAYMENT_MODE`, migrations 125 and 127).

XBTPay is BTCPay Server patched for the BLAKE2b chain (XBT). Upstream:
<https://github.com/connorslab/paperclip-btcpay-xbt>. It only **receives**: it cannot send,
refund or pay out, so refunds are handled outside it.

XBTPay invoices are **on-chain only** (since 2026-12). Lightning is paid to the lawyer's own
reusable BOLT12 offer instead, without XBTPay: see [payments/BOLT12.md](payments/BOLT12.md).
An XBTPay invoice never lists `XBT-LN`, even on a store that has Lightning switched on.

## For lawyers: connecting a store

1. Sign in to the platform's XBTPay with the account the operator created for you, or make it
   yourself in Profile → Wallet with **Create my XBTPay account** (see below for operators).
2. **Create a store.**
3. **Wallet → Set up a wallet → Create a new wallet**, in XBTPay's own page. Write down the
   recovery words it shows, once, and keep them safe. XBTPay keeps only a watch-only copy:
   **if the words are lost, so is the money**, and nobody can recover it.
4. **Integrations → XBTPay**: turn **on-chain on**. Lightning is not used here; it goes to
   the lawyer's own offer ([payments/BOLT12.md](payments/BOLT12.md)).
5. **Store Settings → General**: copy the **Store ID**.
6. **Account → Manage Account → API Keys → Generate key**, for this store only, with exactly:
   - Create invoice (`btcpay.store.cancreateinvoice`)
   - View invoices (`btcpay.store.canviewinvoices`)
   - View store settings (`btcpay.store.canviewstoresettings`)

   Copy the key; it is shown once.
7. In MoreInLaw, **Profile → Wallet**: paste the store ID and key, then save. The check that
   runs on save refuses a key with any other permission, and refuses a store without
   on-chain turned on (`XBTPAY_NO_PAYMENT_METHOD`).

Never generate the wallet through XBTPay's API or through MoreInLaw: the API returns the
recovery words in its response, so whoever runs the call could spend the lawyer's money.

## For operators

- `XBTPAY_URL` (paywall): the server's address, `https://`. When set, every lawyer's store is
  on it, and any store URL a lawyer saved earlier is ignored. Plain `http://` is refused
  unless the host is in `BTCPAY_SSRF_ALLOW_HOSTS`, which is for a LAN test server only.
- `XBTPAY_CREATE_USER_KEY` (paywall, optional): an XBTPay admin's API key with **only** "Create
  new users". It turns on **Create my XBTPay account** in Profile → Wallet: an approved lawyer
  types an email and the paywall asks XBTPay to make that user with no password (one per
  lawyer, recorded in `lawyer_xbtpay_accounts`). Unset, the box is hidden. Users made this way
  are unapproved in XBTPay, so keep "new users need admin approval" **off** in XBTPay's server
  policies, or each one waits for an admin.
- `XBTPAY_INVITE_DELIVERY` (paywall): how the lawyer gets XBTPay's set-password link.
  `email` (default) has XBTPay email it, for a server with email set up; `screen` shows it once
  on the lawyer's screen and never stores it, for a test server without email. Any other value
  stops the paywall starting. The link's address is whatever address the paywall reached
  XBTPay on, so on a test server set XBTPay's external URL to the address lawyers open it at.
  With `screen`, XBTPay can't email password resets either: a lawyer who lost the link needs
  the operator to send a new one from XBTPay's admin Users page. If XBTPay made the user but the
  paywall couldn't record it, the lawyer still gets the link, and the paywall log names the
  XBTPay user id; a second account from two tabs at once is logged the same way, to delete.
- Publish XBTPay only through an HTTPS reverse proxy; its database, indexer and gateway need
  no published ports (see its README).
- Create lawyers' accounts by invitation, with open registration off, so strangers can't
  create stores on the server.
- Keep backups of XBTPay's configuration. Lawyers' wallets are recoverable only from their
  own recovery words.

## How a payment moves

| XBTPay invoice | Payment screen | Booking |
|---|---|---|
| New | waiting | held |
| Processing (seen, unconfirmed) | confirming | held |
| Settled (confirmed) | paid | booked |
| Expired or Invalid | expired | released |

The invoice offers `XBT-CHAIN` only, and the payment screen gets the on-chain address
(`address`, `bip21`). Once paid, `paid_via` says `onchain`. Invoices paid over Lightning before
2026-12 still read `lightning`, with the payment hash as `txid`.

An invoice lasts 24 hours, matching the slot hold. A payment that arrives after it expires is
not matched to the booking; the lawyer and client settle it between them.

The check on save (`POST /probe-btcpay`) answers `{reachable, onchain}` so the Wallet page can
show the store is connected.

## Refunds

XBTPay cannot send, so every refund is paid by the lawyer from their own wallet or node, and
MoreInLaw only keeps the record. How much is owed and how the client paid are snapshotted in
`refund_requests` when a paid booking is cancelled (`services/refunds.rs`); `paid_via` on the
payment row (migration 134) says whether an XBTPay invoice was paid on-chain or over Lightning.
The refund finds the payment because the booking records it: the payment screen sends the
payment's id when it books, and `add_booked_slot` links it only once the paywall has recorded
the payment as seen by XBTPay (a `txid`, or `paid`).

| How the client paid | What the client gives | How it is settled |
|---|---|---|
| Old Lightning invoice (`invoices` row) | nothing: their Lightning address on file | the lawyer pays a minted invoice; MoreInLaw verifies it (LUD-21, zap receipt or preimage) |
| XBTPay on-chain, or a static address | an XBT address, pasted | the lawyer pays it and says so; that closes the refund |
| XBTPay Lightning | a Lightning invoice for the full amount, pasted | the lawyer pays it and says so; that closes the refund |

For the two pasted rails MoreInLaw stores the destination exactly as typed (the main backend never
parses it, so an XBT invoice needs no decoder) and tells the lawyer the client asked for the refund.
Either refund closes when the lawyer says it was paid; MoreInLaw never looks at the payment and
asks the client nothing afterwards. From migration 136 until 139 an on-chain refund was instead
followed on the chain by a paywall watcher (`marked_paid` → `confirming` → `settled`). That was
removed so the lawyer's word is final on both rails; migration 139 settled any refund left on those
two statuses. Their columns (`refund_watch_from_height`, `refund_txid`, `refund_received_sats`,
`refund_confirmations*`) are no longer written and are kept only for the rows that used them, until a
later migration drops them.

Routes, main backend, bearer auth. Each answers the refund as it now stands:
`{ id, slot_id, status, original_rail, amount_sats, refund_destination, settled_at,
destination_given_at, marked_paid_at, refund_txid, refund_received_sats, refund_confirmations,
refund_confirmations_required, relayed }`.
`relayed` is true for the two pasted rails and false for the old Lightning rail (both can have
`original_rail = lightning`).

- `POST /db_api/refund/{id}/destination` `{ destination }` — the row's client. Allowed while
  `needs_client_destination`, `pending` or `awaiting_original_confirmation`; once `settled`, 409
  `REFUND_DESTINATION_LOCKED`. Empty, over 512 characters or containing whitespace: 400
  `INVALID_DESTINATION`. The lawyer gets `refund_requested`.
- `POST /db_api/refund/{id}/mark-paid` — the row's lawyer, approved. Allowed only in `pending`
  with a destination; otherwise 409 `REFUND_NOT_PAYABLE` with `details.status`. Any rail becomes
  `settled` (sets `marked_paid_at` and `settled_at`) and the client gets `refund_settled`, the same
  notification the old rail sends.
- `GET /db_api/refunds/for-booking/{slot_id}` — an approved lawyer, for one of their own
  bookings; any rail. 404 when the booking has no refund.
- A refund on the old Lightning rail answers 422 `REFUND_WRONG_RAIL` on the two POST routes; the
  paywall's `POST /refund/{id}/mint` answers the same for the pasted rails.

Statuses: `needs_client_destination` → `pending` → `settled`. The old `refund_marked_paid`,
`refund_seen` and `refund_confirmed` notifications are no longer sent; the bells still show ones
already written. A booking cancelled while its
static-address payment was seen but not confirmed opens the refund as
`awaiting_original_confirmation`; the watcher moves it on when the payment confirms and cancels it
if the payment request expires unpaid. The amount is the full payment; the lawyer pays the fee.
An XBTPay booking cancelled before XBTPay reported it paid gets no refund row.

The client gives the destination and follows three named steps in the refund panel under the
cancelled booking (`Client/RefundPanel.tsx`, on My Consultations and in the app's card); Okay on a
sent refund is remembered in the browser only. The lawyer pays from `Admin/RefundPayPanel.tsx`, in
the Refund dialog in Messages (which no longer mints for `relayed` refunds) and on the app's
booking page; `refund_requested` shows in the lawyer's bell.

## Security review (2026-11)

Our integration:

- **Least privilege.** The key must hold exactly the three permissions above, unscoped or
  scoped to the lawyer's own store. Anything else, including `unrestricted`, server, user,
  wallet, signing, payout and store-management permissions, or a permission scoped to another
  store, is refused. It is an allowlist, so permissions added in later versions are refused
  too. A leaked key can create and read that store's invoices, nothing more.
- **Right chain only.** Invoices are created for `XBT-CHAIN` and `XBT-LN` in `XBTSATS`, and
  the check on save requires the store to have at least one of them enabled
  (`XBTPAY_NO_PAYMENT_METHOD` otherwise). There is no fallback to `BTC-CHAIN` or `BTC-LN`.
- **Lightning stays with the lawyer.** Payments land on the lawyer's own node. The macaroon
  XBTPay holds is invoice-only, so even XBTPay can't spend from that node, and MoreInLaw
  never sees the macaroon or holds Lightning funds.
- **One server.** Lawyers can't point the paywall at another server: the address is the
  operator's `XBTPAY_URL`.
- **Keys at rest** are stored encrypted (`encrypt.rs`) and never logged or returned.
- **Paid is XBTPay's answer**, read server to server; the client's browser can't mark a
  payment paid.
- **No custody.** The paywall only creates and reads invoices, on-chain and Lightning alike;
  it holds no keys that can spend, and the custodial forwarders no longer run.

XBTPay itself, from its own review (`docs/REVIEW.md` upstream):

- Beta and **not independently audited**. Use small amounts while evaluating.
- A paid on-chain checkout settling after one confirmation was verified upstream; an induced
  reorg test was not.
- Creating a Lightning invoice through a Lightning Fork node was verified upstream;
  **receiving** a Lightning payment was not. Our Lightning support is covered by automated
  tests only: no real Lightning payment has been made through it yet.
- Mainnet is the supported deployment target; pruned-node recovery is not validated.

Before relying on it: run one small real on-chain payment through a test store and confirm it
reaches the lawyer's wallet; pay one small Lightning invoice to a test store's own node and
confirm it turns Settled, that the BOLT11 expiry matches the invoice's, and that the
invoice-only macaroon refuses to pay or show a balance; and confirm on the live server that `/api/v1/api-keys/current`
reports the three permissions with the names above.
