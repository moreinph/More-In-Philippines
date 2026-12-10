import { historyServiceLabel } from "../../components/Client/historyServiceLabel";

describe("historyServiceLabel", () => {
  it("names a bridge payment BTC → XBT, never On-chain", () => {
    expect(historyServiceLabel("bridge")).toBe("BTC → XBT payment");
  });

  it("names a Lightning offer payment Lightning", () => {
    expect(historyServiceLabel("bolt12")).toBe("Lightning payment");
    expect(historyServiceLabel("lightning")).toBe("Lightning payment");
  });

  it("keeps On-chain for on-chain payments", () => {
    expect(historyServiceLabel("onchain")).toBe("On-chain payment");
  });
});
