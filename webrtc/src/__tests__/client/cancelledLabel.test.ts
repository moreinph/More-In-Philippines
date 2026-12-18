import { cancelledLabel } from "../../components/Client/cancelledLabel";

// Wording round (sweep S9/X4): a cancelled card says what happened to the money.
describe("cancelledLabel", () => {
  it("says a hold that ran out was never paid", () => {
    expect(cancelledLabel({ lapsed: true })).toBe("Expired · not paid");
  });
  it("says a refunded booking was refunded", () => {
    expect(cancelledLabel({ pendingRefund: { status: "settled" } })).toBe("Cancelled · refunded");
  });
  it("keeps Cancelled otherwise, including while a refund is still owed", () => {
    expect(cancelledLabel({})).toBe("Cancelled");
    expect(cancelledLabel({ pendingRefund: { status: "needs_client_destination" } })).toBe("Cancelled");
  });
  // Sweep F17: a hold that ran out and was then paid late is owed a refund, not "not paid".
  it("never says not paid when money arrived and is being refunded", () => {
    expect(cancelledLabel({ lapsed: true, pendingRefund: { status: "needs_client_destination" } })).toBe("Cancelled");
    expect(cancelledLabel({ lapsed: true, pendingRefund: { status: "settled" } })).toBe("Cancelled · refunded");
  });
});
