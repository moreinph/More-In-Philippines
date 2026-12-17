// The words on a cancelled consultation's card, on the website and in the app: what happened to
// the money (wording round, 17 Dec). A client would report a refunded booking that only says
// "Cancelled", or an unpaid hold that ran out looking like a booking they cancelled.

/** `lapsed`: the hold ran out and was never a booking. A refund still owed keeps "Cancelled":
 *  the refund panel under it says what is left to do. The refund is checked first: a hold that
 *  ran out and was paid late is owed its money back, not "not paid" (sweep F17). */
export function cancelledLabel(c: { lapsed?: boolean; pendingRefund?: { status: string } | null }): string {
  if (c.pendingRefund?.status === 'settled') return 'Cancelled · refunded';
  if (c.pendingRefund) return 'Cancelled';
  if (c.lapsed) return 'Expired · not paid';
  return 'Cancelled';
}
