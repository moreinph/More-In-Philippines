/**
 * Paying a lawyer in BTC through the lawyer's own bridge (the "BTC → XBT" card): the 2×2 choice,
 * the greyed-out card with its reason, the pay screen's amounts, and what happens over time:
 * funded, paid and booked, a price that renews by itself inside 150 s, then "Get a new price",
 * and a payment the bridge gave back.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

import { json, renderModal, clickContinue } from "../../test/xbtpayTestKit";

const mockPaywallFetch = jest.fn();
jest.mock("../../components/Utils/paywallClient", () => ({
  __esModule: true,
  paywallFetch: (...a: unknown[]) => mockPaywallFetch(...a),
}));

const mockApiPost = jest.fn();
jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: {
    get: jest.fn(() => Promise.resolve({ data: { user: { id: 42 } } })),
    post: (...a: unknown[]) => mockApiPost(...a),
  },
  extractApiError: jest.fn(() => "error"),
  extractApiErrorCode: jest.fn(() => undefined),
}));

jest.mock("../../components/Utils/AlertContext", () => ({
  __esModule: true,
  showAlert: jest.fn(),
  showConfirm: jest.fn(),
}));

jest.mock("../../components/Client/Calendar/paymentsGate", () => ({
  __esModule: true,
  PAYMENTS_ENABLED: true,
  PAYMENTS_DISABLED_TITLE: "Payment is being worked on",
  PAYMENTS_DISABLED_BODY: "ask your lawyer for one.",
  NO_BOOKING_ROUTE_BODY: "not currently issuing pro bono codes",
}));

const HASH = "cc".repeat(32);
const quote = (id: number, secondsLeft = 60) => ({
  id,
  mode: "bridge",
  invoice: `lnbcrt30450n1quote${id}`,
  qr_svg: `<svg data-testid="bridge-qr-${id}"><rect/><path/></svg>`,
  amount_sats: 3045,
  lawyer_receives_sats: 3000,
  bridge_fee_sats: 45,
  spread: 0.015,
  payment_hash: HASH,
  expires_at: new Date(Date.now() + secondsLeft * 1000).toISOString(),
});

let options: Record<string, unknown>;
let quotes: ReturnType<typeof quote>[];
let status: Record<string, unknown>;

const generateCalls = () => mockPaywallFetch.mock.calls.filter(([url]) => String(url).startsWith("/generate-onchain-payment"));

beforeEach(() => {
  jest.useFakeTimers();
  mockPaywallFetch.mockReset();
  mockApiPost.mockReset();
  mockApiPost.mockResolvedValue({ data: { id: 99 } });
  options = { xbtpay: true, static: true, bolt12: true, bridge: true, bridge_reason: null, bridge_reason_text: null };
  quotes = [];
  status = { status: "waiting", paid: false, txid: null, expired: false, mode: "bridge" };
  mockPaywallFetch.mockImplementation((url: string) => {
    if (url.startsWith("/onchain-options/")) return json(options);
    if (url.startsWith("/generate-onchain-payment")) {
      const q = quote(21 + quotes.length);
      quotes.push(q);
      return json(q);
    }
    if (url.startsWith("/check-onchain-payment")) {
      const q = quotes[quotes.length - 1];
      // Like the paywall: an unpaid quote reads expired 10 s after its own expiry.
      const expired = status.status === "waiting" && Date.now() > Date.parse(q.expires_at) + 10_000;
      return json({ ...q, payment_id: q.id, ...status, ...(expired && { status: "expired", expired: true }) });
    }
    return json({});
  });
});
afterEach(() => jest.useRealTimers());

const poll = () => act(async () => { await jest.advanceTimersByTimeAsync(5000); });
const wait = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

async function toMethodStep(over: Record<string, unknown> = {}) {
  renderModal(over);
  fireEvent.click(await screen.findByText(/Payment Mode in Bitcoin/i));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("BTC → XBT");
}

async function payByBridge(over: Record<string, unknown> = {}) {
  await toMethodStep(over);
  fireEvent.click(screen.getByRole("radio", { name: /BTC → XBT/ }));
  await clickContinue();
  expect(await screen.findByText(/pay in BTC from a Lightning wallet/)).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
  await screen.findByText("Lightning invoice (BTC)");
}

describe("Choose how to pay: the BTC → XBT card", () => {
  it("shows four ways to pay in a 2×2 and never pre-picks the bridge", async () => {
    await toMethodStep();
    const radios = screen.getAllByRole("radio").map((r) => r.closest("label")?.textContent ?? "");
    const titles = ["Lightning offer", "XBTPay", "BTC → XBT", "Your own Bitcoin wallet"];
    titles.forEach((t, i) => expect(radios[radios.length - 4 + i]).toContain(t));
    expect(screen.getByRole("radio", { name: /Lightning offer/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /BTC → XBT/ })).not.toBeChecked();
  });

  it("greys out and crosses out the card, with the reason under it NOT crossed out", async () => {
    options = { ...options, bridge: false, bridge_reason: "BRIDGE_OFFLINE", bridge_reason_text: "Lawyer's bridge is offline right now" };
    await toMethodStep();
    expect(screen.getByRole("radio", { name: /BTC → XBT/ })).toBeDisabled();
    expect(screen.getByText("BTC → XBT")).toHaveStyle({ textDecoration: "line-through" });
    const reason = screen.getByText("Lawyer's bridge is offline right now");
    expect(reason).not.toHaveStyle({ textDecoration: "line-through" });
  });

  it("offers the bridge alone when it is the lawyer's only way to get paid", async () => {
    options = { xbtpay: false, static: false, bolt12: false, bridge: true };
    await toMethodStep();
    expect(screen.queryByText(/hasn't set up a way to receive Bitcoin/)).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /BTC → XBT/ })).toBeChecked();
  });
});

describe("Paying through the bridge", () => {
  it("asks for a bridge payment and shows what the client pays and the lawyer gets", async () => {
    const onStepChange = jest.fn();
    await payByBridge({ onStepChange });
    expect(JSON.parse(generateCalls()[0][1].body)).toMatchObject({ method: "bridge" });
    expect(screen.getByText(/3,045/)).toBeInTheDocument();
    expect(screen.getByText(/The lawyer gets 3,000 sats; the bridge fee is 45 sats/)).toBeInTheDocument();
    expect(screen.getByTestId("bridge-qr-21")).toBeInTheDocument();
    expect(screen.queryByLabelText("Payment receipt")).not.toBeInTheDocument();
    expect(onStepChange).toHaveBeenCalledWith("onchain-wait", "bridge");
  });

  it("says when the bridge has the payment but the lawyer's node hasn't taken it yet", async () => {
    await payByBridge();
    status = { ...status, status: "funded" };
    await poll();
    expect(screen.getByText(/Payment received by the bridge, waiting for the lawyer's node/)).toBeInTheDocument();
  });

  it("books once the lawyer is paid, and names the route", async () => {
    const onPaymentSuccess = jest.fn();
    await payByBridge({ onPaymentSuccess });
    status = { ...status, status: "settled", paid: true, txid: HASH, paid_via: "bridge", amount_received_sats: 3000 };
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(mockApiPost).toHaveBeenCalledWith("/db_api/add_booked_slot", expect.objectContaining({ onchain_payment_id: 21 }));
    expect(screen.getByText(/BTC through the lawyer's bridge, paid to the lawyer in XBT/)).toBeInTheDocument();
  });

  it("gets a new price by itself when one runs out inside the 150 s window", async () => {
    await payByBridge();
    await wait(60_000);
    expect(generateCalls()).toHaveLength(1);
    await wait(15_000);
    await waitFor(() => expect(generateCalls()).toHaveLength(2));
    expect(await screen.findByTestId("bridge-qr-22")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Get a new price" })).not.toBeInTheDocument();
  });

  it("stops after 150 s and lets the client ask for a new price", async () => {
    await payByBridge();
    await wait(240_000);
    const renewals = generateCalls().length;
    // 60 s price + 10 s grace + 5 s poll: one renewal at ~75 s; its price is read expired at ~150 s.
    expect(renewals).toBe(2);
    const button = await screen.findByRole("button", { name: "Get a new price" });
    expect(screen.getByText(/This price ran out/)).toBeInTheDocument();
    expect(screen.queryByText("Payment expired before any transaction was detected.")).not.toBeInTheDocument();

    fireEvent.click(button);
    await waitFor(() => expect(generateCalls()).toHaveLength(renewals + 1));
    expect(await screen.findByText("Lightning invoice (BTC)")).toBeInTheDocument();
  });

  it("tells the client their BTC came back when the lawyer's node never took it", async () => {
    await payByBridge();
    status = { ...status, status: "refunded" };
    await poll();
    expect(screen.getByText(/Your payment was returned to your wallet/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Choose another way to pay" }));
    expect(await screen.findByText("BTC → XBT")).toBeInTheDocument();
  });

  it("works the same on a phone (/app/): one column, pays, books and hands on the bridge route", async () => {
    const onPaymentSuccess = jest.fn().mockResolvedValue(undefined);
    renderModal({ phoneChoice: true, onPaymentSuccess });
    fireEvent.click(await screen.findByRole("radio", { name: /Pay for this consult/ }));
    await clickContinue();
    expect(await screen.findByText("Pay BTC over Lightning. The lawyer's bridge pays them XBT.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /BTC → XBT/ }));
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    expect(await screen.findByText("Pay from any Bitcoin Lightning wallet.")).toBeInTheDocument();

    status = { ...status, status: "settled", paid: true, txid: HASH, paid_via: "bridge", amount_received_sats: 3000 };
    await poll();
    // A settled payment on the phone goes straight to the app's own booked sheet.
    await waitFor(() => expect(onPaymentSuccess).toHaveBeenCalledWith({ amountSats: 3045, paidVia: "bridge" }));
  });
});
