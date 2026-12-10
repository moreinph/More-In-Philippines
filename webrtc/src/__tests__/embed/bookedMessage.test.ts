import { bookedState, cancelBy } from "../../components/Routes/bookedMessage";

// The done screen states the server's cancel cutoff (36 h before a confirmed booking's start).
describe("cancelBy", () => {
  const start = new Date(2026, 10, 14, 15, 0);

  it("names the moment 36 hours before the start", () => {
    const now = new Date(2026, 10, 12, 9, 0).getTime();
    expect(cancelBy(start, now)).toBe(new Date(2026, 10, 13, 3, 0).toLocaleString(undefined, {
      weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    }));
  });

  it("is undefined once the cutoff has passed or the start is unknown", () => {
    expect(cancelBy(start, new Date(2026, 10, 13, 3, 0).getTime())).toBeUndefined();
    expect(cancelBy(null, 0)).toBeUndefined();
  });
});

describe("bookedState after a Bitcoin payment", () => {
  const date = new Date(2026, 10, 26, 14, 0);

  it("says a paid booking's receipt was sent", () => {
    const state = bookedState(date, "2:00 PM", "Reyes", null, { amountSats: 1000, paidVia: "onchain" });
    expect(state.message).toBe("A receipt has been sent and your consultation is on the calendar.");
    expect(state.rows).toContainEqual({ label: "Paid", value: "1,000 sats · On-chain" });
  });

  it("says a payment still confirming is confirming, while the booking stands", () => {
    const state = bookedState(date, "2:00 PM", "Reyes", null, { amountSats: 1000, paidVia: "onchain", confirming: true });
    expect(state.title).toBe("You're booked");
    expect(state.message).toBe("Your consultation is on the calendar. Your payment is still confirming.");
    expect(state.rows).toContainEqual({ label: "Paid", value: "1,000 sats · On-chain, confirming" });
  });

  it("names a Lightning offer payment the way the booking dialog does", () => {
    const state = bookedState(date, "2:00 PM", "Reyes", null, { amountSats: 50000, paidVia: "bolt12" });
    expect(state.rows).toContainEqual({ label: "Paid", value: "50,000 sats · Lightning offer, to the lawyer's node" });
  });

  it("names a bridge payment as BTC → XBT, not on-chain", () => {
    const state = bookedState(date, "2:00 PM", "Reyes", null, { amountSats: 3045, paidVia: "bridge" });
    expect(state.rows).toContainEqual({ label: "Paid", value: "3,045 sats · BTC → XBT, through the lawyer's bridge" });
  });
});
