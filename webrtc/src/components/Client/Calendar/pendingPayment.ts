// pendingPayment.ts
//
// A payment now happens on BTCPay's hosted checkout (a full same-tab redirect),
// so the document is torn down and rebuilt around the payment. We persist just
// enough to (a) resume on return, (b) re-check payment status, (c) complete the
// booking, and (d) DM the lawyer — none of which can rely on React state or
// react-router `location.state` surviving the cross-origin round trip.
//
// Keyed per-lawyer (same scheme as the old pendingInvoice) so the calendar's
// mount-time resume can find an in-flight payment.

import type { LightningInvoiceResponse } from "./LightningPaymentModal";

const PENDING_PAYMENT_KEY_PREFIX = "autodrafter.pendingPayment.";

export type PaymentMethod = "lightning" | "onchain";

/** What the XBTPay screen shows. Cached in the resume record because the status poll doesn't
 * return the QR or the invoice, so a reload would otherwise leave nothing to pay. */
export interface XbtpayInvoice {
  address: string | null;
  bip21: string | null;
  qrSvg: string | null;
  amountSats: number;
  amountBtc: string;
  feeSats: number;
  expiresAt: string;
}

/** What the Lightning offer screen shows: the invoice fetched from the lawyer's own offer.
 * Cached for the same reason as `XbtpayInvoice`: a reload must reopen the same invoice. */
export interface Bolt12Invoice {
  invoice: string;
  qrSvg: string;
  amountSats: number;
  paymentHash: string;
  expiresAt: string;
}

/** What the BTC → XBT screen shows: the hold invoice the lawyer's bridge quoted for this booking.
 * Cached like `Bolt12Invoice`; the price behind it lasts only a minute. */
export interface BridgeInvoice {
  invoice: string;
  qrSvg: string;
  amountSats: number;
  lawyerReceivesSats: number;
  bridgeFeeSats: number;
  paymentHash: string;
  expiresAt: string;
}

export interface PendingPayment {
  lawyerId: string;
  method: PaymentMethod;
  /** The paywall DB id used for polling: invoice id (lightning) / payment id (onchain). */
  invoiceId: number;
  /** BTCPay hosted checkout URL — kept so we can offer a "resume checkout" link. */
  checkoutUrl?: string;
  /** true for the "Hire this Lawyer" flow (no calendar slot to book). */
  isHire: boolean;
  /** Persisted so the return page can DM the lawyer without router state. */
  lawyerNpub: string | null;

  // Booking context (null for isHire). Times are ISO strings in UTC.
  selectedDateISO: string | null;
  timeSlotDisplay: string;
  slotStartISO: string | null;
  slotEndISO: string | null;

  /** Set once add_booked_slot has succeeded, to guard against double-booking. */
  booked?: boolean;

   /** The invoice's payment tier, as generate-invoice reported it. */
  paymentTier?: string;
  lightningPaymentHash?: string;

  /** Full invoice payload from generate-invoice, cached so a reload can reopen the
   * lud16_manual_confirm view without re-minting a new invoice (generate-invoice
   * has no idempotent lookup-by-id — every call mints a brand-new row). */
  lightningInvoice?: LightningInvoiceResponse;
  /** The XBTPay invoice behind an on-chain record, so a reload reopens the same QR. */
  xbtpayInvoice?: XbtpayInvoice;
  /** The Lightning offer invoice behind an on-chain record (it shares the on-chain table). */
  bolt12Invoice?: Bolt12Invoice;
  /** The bridge quote behind an on-chain record (bridge rows share the on-chain table too). */
  bridgeInvoice?: BridgeInvoice;

  /** When the record was written. Absent on legacy records, which count as stale. */
  createdAtISO?: string;
}

// How long a record stays resumable, mirroring the server-side windows: a Lightning
// invoice lives 5 minutes (its row is deleted on expiry), a BTCPay on-chain payment
// 24 hours. Past that there's nothing left to poll, so the record must never reopen
// the modal — the calendar settles it quietly and drops it instead.
const MAX_AGE_MS: Record<PaymentMethod, number> = {
  lightning: 10 * 60 * 1000, // 5-minute invoice TTL + slack for clock skew
  onchain: 24 * 60 * 60 * 1000,
};

/**
 * True when a record can no longer be resumed. Legacy records written before
 * `createdAtISO` existed are treated as stale so they get swept on first read
 * instead of reopening the modal forever.
 */
export function isPendingPaymentStale(rec: PendingPayment): boolean {
  if (!rec.createdAtISO) return true;
  const age = Date.now() - new Date(rec.createdAtISO).getTime();
  if (Number.isNaN(age)) return true;
  return age > (MAX_AGE_MS[rec.method] ?? 0);
}

/**
 * True for any lightning record that can be reopened into a live view on reload —
 * mirrors onchain's always-reopen behavior (`onchain-wait` keeps polling once resumed)
 * rather than silently dropping some tiers. Requires the cached `lightningInvoice`
 * payload (without it there's nothing to render).
 *
 * Reopening rather than quiet-settling matters even for the auto-poll tiers: a dropped
 * local record on an unresolved reload leaves the DB-side hold intact but no UI to finish
 * paying, stuck for the rest of the 30-minute hold with no way back short of clicking Back and starting
 * over (which does release the hold).
 */
export function isLightningResumable(rec: PendingPayment): boolean {
  return rec.method === "lightning" && Boolean(rec.lightningInvoice);
}

function pendingPaymentKey(lawyerId: string): string {
  return `${PENDING_PAYMENT_KEY_PREFIX}${lawyerId}`;
}

export function readPendingPayment(lawyerId: string): PendingPayment | null {
  try {
    const raw = localStorage.getItem(pendingPaymentKey(lawyerId));
    if (!raw) return null;
    return JSON.parse(raw) as PendingPayment;
  } catch {
    return null;
  }
}

export function persistPendingPayment(record: PendingPayment): void {
  try {
    localStorage.setItem(pendingPaymentKey(record.lawyerId), JSON.stringify(record));
  } catch {
    // localStorage unavailable — non-fatal; resume-on-return just won't work this session.
  }
}

/** Merge a partial update into an existing record (e.g. mark `booked: true`). */
export function updatePendingPayment(
  lawyerId: string,
  patch: Partial<PendingPayment>,
): PendingPayment | null {
  const current = readPendingPayment(lawyerId);
  if (!current) return null;
  const next = { ...current, ...patch };
  persistPendingPayment(next);
  return next;
}

export function clearPendingPayment(lawyerId: string): void {
  try {
    localStorage.removeItem(pendingPaymentKey(lawyerId));
  } catch {
    // ignore
  }
}
