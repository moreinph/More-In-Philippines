// Names how each payment in a payment history was made, and where it stands. A wrong name sends a
// client to the wrong refund form. This runs when the client opens Consultations (website and
// app) and when a lawyer opens Gain; they would report a payment named by the wrong route, or a
// refunded payment still reading Paid (sweep C2).

/** `onchain` is XBTPay; `static` the lawyer's own XBT address. */
export type PaymentRail = 'onchain' | 'static' | 'bolt12' | 'bridge' | 'lightning';

/** The client's name for the route they paid by. */
export function historyServiceLabel(rail: PaymentRail): string {
  switch (rail) {
    case 'onchain': return 'XBTPay payment';
    case 'static': return 'From your XBT wallet';
    case 'bolt12': return 'Lightning offer payment';
    case 'bridge': return 'BTC → XBT payment';
    default: return 'Lightning payment';
  }
}

/** The lawyer's name for the route a payment reached them by. */
export function lawyerRailLabel(rail: PaymentRail): string {
  switch (rail) {
    case 'onchain': return 'XBTPay';
    case 'static': return 'Your XBT address';
    case 'bolt12': return 'Lightning offer';
    case 'bridge': return 'BTC → XBT';
    default: return 'Lightning';
  }
}

export type HistoryStatus = 'paid' | 'pending' | 'refunded' | 'refund_owed';

/** A client history row's chip: a refund, once opened, replaces Paid. */
export function historyStatusLabel(status: string): { label: string; color: 'success' | 'info' | 'warning' } {
  switch (status) {
    case 'refunded': return { label: 'Refunded', color: 'info' };
    case 'refund_owed': return { label: 'Refund owed', color: 'warning' };
    case 'pending': return { label: 'Pending', color: 'warning' };
    default: return { label: 'Paid', color: 'success' };
  }
}
