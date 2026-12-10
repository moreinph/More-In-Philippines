// The sentence a client reads on the done screen after booking a consultation in the phone app,
// and the last moment they can still cancel it.
import { CANCEL_CUTOFF_MS } from "../Client/consultationCardTime";

/** When, with whom, and where to find it again. */
export function bookedMessage(date: Date, slot: string, lawyerName: string): string {
  const day = date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return `${day} · ${slot} with Atty. ${lawyerName}. It's in your Consultations; you'll join the call from there.`;
}

/** When the server stops letting the client cancel; undefined once that has passed, so a
 * booking made inside the cutoff shows no deadline. */
export function cancelBy(start: Date | null, now = Date.now()): string | undefined {
  const cutoff = start ? start.getTime() - CANCEL_CUTOFF_MS : NaN;
  if (!(cutoff > now)) return undefined;
  return new Date(cutoff).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** What the done screen shows for a booking: after a Bitcoin payment, who, when and what was
 * paid as rows, and whether that payment is still confirming; otherwise the one sentence. Both
 * say until when it can be cancelled. */
export function bookedState(
  date: Date | null,
  slot: string,
  lawyerName: string,
  start: Date | null,
  paid?: { amountSats: number | null; paidVia: "onchain" | "lightning" | "bolt12" | "bridge" | null; confirming?: boolean },
) {
  const notice = "You're booked.";
  const deadline = cancelBy(start);
  if (!paid || !date) {
    return { title: "You're booked", message: date ? bookedMessage(date, slot, lawyerName) : undefined, cancelBy: deadline, notice };
  }
  const day = date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const how = paid.paidVia === "bolt12" ? "Lightning offer, to the lawyer's node"
    : paid.paidVia === "bridge" ? "BTC → XBT, through the lawyer's bridge"
    : paid.paidVia === "lightning" ? "Lightning" : paid.confirming ? "On-chain, confirming" : "On-chain";
  return {
    title: "You're booked",
    message: paid.confirming
      ? "Your consultation is on the calendar. Your payment is still confirming."
      : "A receipt has been sent and your consultation is on the calendar.",
    cancelBy: deadline,
    notice,
    rows: [
      { label: "With", value: lawyerName },
      { label: "When", value: `${day} · ${slot}` },
      ...(paid.amountSats != null ? [{ label: "Paid", value: `${paid.amountSats.toLocaleString()} sats · ${how}` }] : []),
    ],
  };
}
