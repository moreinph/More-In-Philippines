// The small label above the lawyer's name on the booking page while the client books and pays,
// such as "Pay in Bitcoin · Review terms". When it is wrong, a Lightning offer or BTC → XBT
// payment reads "On-chain". This runs at every step of booking a paid consultation.
import type { PaymentStep } from "./Calendar/PaymentModal";

/** `method` is the Bitcoin way the client chose; the step alone can't tell a Lightning offer
 * from an on-chain payment, since both wait on the same step. */
export function paymentEyebrow(step: PaymentStep, method: string | null): string {
  if (step === "onchain-wait") {
    return method === "bolt12" ? "Pay in Bitcoin · Lightning offer"
      : method === "bridge" ? "Pay in Bitcoin · BTC → XBT"
      : "Pay in Bitcoin · On-chain";
  }
  return step === "payment-choice" ? "Step 2 of 2 · Choose booking method"
    : step === "btcpay-method" ? "Pay in Bitcoin · Choose method"
    : step === "terms" ? "Pay in Bitcoin · Review terms"
    : step === "probono-entry" ? "Redeem Pro Bono Code"
    : step === "lightning" ? "Pay in Bitcoin · Lightning"
    : step === "slot-unavailable" ? "Slot no longer available"
    : step === "error" ? "Something went wrong"
    : step === "return" ? "Pay in Bitcoin · Confirming payment"
    : "Booking Confirmed";
}
