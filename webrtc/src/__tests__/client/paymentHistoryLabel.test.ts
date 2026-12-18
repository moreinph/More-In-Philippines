import { historyServiceLabel, historyStatusLabel, lawyerRailLabel } from "../../components/Client/historyServiceLabel";

// Sweep C2: each route is named by itself, and a refund shows on the row.
describe("historyServiceLabel", () => {
  it("names every route the client could have paid by", () => {
    expect(historyServiceLabel("onchain")).toBe("XBTPay payment");
    expect(historyServiceLabel("static")).toBe("From your XBT wallet");
    expect(historyServiceLabel("bolt12")).toBe("Lightning offer payment");
    expect(historyServiceLabel("bridge")).toBe("BTC → XBT payment");
    expect(historyServiceLabel("lightning")).toBe("Lightning payment");
  });
});

describe("historyStatusLabel", () => {
  it("says Refunded or Refund owed instead of Paid once a refund exists", () => {
    expect(historyStatusLabel("paid")).toEqual({ label: "Paid", color: "success" });
    expect(historyStatusLabel("refunded")).toEqual({ label: "Refunded", color: "info" });
    expect(historyStatusLabel("refund_owed")).toEqual({ label: "Refund owed", color: "warning" });
    expect(historyStatusLabel("pending")).toEqual({ label: "Pending", color: "warning" });
  });
});

describe("lawyerRailLabel", () => {
  it("names the routes from the lawyer's side", () => {
    expect(lawyerRailLabel("onchain")).toBe("XBTPay");
    expect(lawyerRailLabel("static")).toBe("Your XBT address");
    expect(lawyerRailLabel("bolt12")).toBe("Lightning offer");
    expect(lawyerRailLabel("bridge")).toBe("BTC → XBT");
  });
});
