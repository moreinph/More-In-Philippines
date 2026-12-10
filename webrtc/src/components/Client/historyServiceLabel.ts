// Names how each payment in the client's Payment History was made. A wrong name sends a
// client to the wrong refund form. This runs when the client opens Consultations, on the
// website and in the app; they would report a bridge or Lightning payment listed as on-chain.

export type PaymentRail = 'onchain' | 'bolt12' | 'bridge' | 'lightning';

export function historyServiceLabel(rail: PaymentRail): string {
  switch (rail) {
    case 'bridge': return 'BTC → XBT payment';
    case 'onchain': return 'On-chain payment';
    default: return 'Lightning payment';
  }
}
