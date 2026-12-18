/**
 * The slot hold around a payment start (sweep F6 + F8): a start that fails, or a payment that
 * expires, frees the slot at once and lets the client pick another way to pay; "Try again"
 * holds the slot again before it starts a new payment; leaving the page never strands a hold.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

import { json, renderModal, clickContinue, XBTPAY_INVOICE } from "../../test/xbtpayTestKit";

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

const BOLT12_INVOICE = {
  id: 13, mode: "bolt12", invoice: "lni1qqgyexampleinvoice",
  qr_svg: '<svg data-testid="bolt12-qr"><rect/><path/></svg>', amount_sats: 50000,
  payment_hash: "aa".repeat(32), expires_at: "2026-10-01T10:00:00Z",
};

type Route = "xbtpay" | "bolt12";
let route: Route;
let generateFails: boolean;
let status: Record<string, unknown>;

beforeEach(() => {
  jest.useFakeTimers();
  route = "xbtpay";
  generateFails = true;
  status = { payment_id: 11, mode: "xbtpay", paid: false, txid: null, status: "waiting", expired: false };
  mockPaywallFetch.mockReset();
  mockApiPost.mockReset();
  mockApiPost.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/db_api/reserve_slot" ? { status: "reserved", id: 99 } : {} }));
  mockPaywallFetch.mockImplementation((url: string) => {
    if (url.startsWith("/onchain-options/")) return json({ xbtpay: route === "xbtpay", static: false, bolt12: route === "bolt12" });
    if (url.startsWith("/generate-onchain-payment")) {
      if (generateFails) return json({ error: "The payment node is temporarily unavailable." }, false);
      return json(route === "bolt12" ? BOLT12_INVOICE : XBTPAY_INVOICE);
    }
    if (url.startsWith("/check-onchain-payment")) return json(status);
    return json({});
  });
});
afterEach(() => jest.useRealTimers());

const calls = (url: string) => mockApiPost.mock.calls.filter(([u]) => u === url);
const poll = () => act(async () => { await jest.advanceTimersByTimeAsync(5000); });

async function proceedToPayment(over: Record<string, unknown> = {}) {
  const view = renderModal(over);
  fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await clickContinue();
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
  return view;
}

describe("a payment that cannot start (F6)", () => {
  it("frees the slot as soon as the start fails", async () => {
    const onSlotReleased = jest.fn();
    await proceedToPayment({ onSlotReleased });
    expect(await screen.findByText("The payment node is temporarily unavailable.")).toBeInTheDocument();
    await waitFor(() => expect(calls("/db_api/release_slot")).toHaveLength(1));
    expect(onSlotReleased).toHaveBeenCalled();
  });

  it("offers another way to pay, which goes back to the payment methods", async () => {
    await proceedToPayment();
    fireEvent.click(await screen.findByRole("button", { name: "Choose another way to pay" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument());
    expect(screen.queryByText("The payment node is temporarily unavailable.")).not.toBeInTheDocument();
    expect(calls("/db_api/release_slot").length).toBeGreaterThanOrEqual(1);
  });

  it("holds the slot again before Try again starts a new payment (F8)", async () => {
    await proceedToPayment();
    await screen.findByText("The payment node is temporarily unavailable.");
    expect(calls("/db_api/reserve_slot")).toHaveLength(1);

    generateFails = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls("/db_api/reserve_slot")).toHaveLength(2));
    await waitFor(() =>
      expect(mockPaywallFetch.mock.calls.filter(([u]) => u === "/generate-onchain-payment")).toHaveLength(2));
    // The new payment is linked to the hold Try again took, not to the released one.
    const body = JSON.parse(mockPaywallFetch.mock.calls.filter(([u]) => u === "/generate-onchain-payment")[1][1].body);
    expect(body.slot_id).toBe(99);
  });

  it("frees the slot when the client leaves the page from the error screen", async () => {
    const { unmount } = await proceedToPayment();
    await screen.findByText("The payment node is temporarily unavailable.");
    await waitFor(() => expect(calls("/db_api/release_slot")).toHaveLength(1));
    mockApiPost.mockClear();
    unmount();
    // Released once already; leaving again sends at most a harmless repeat.
    expect(calls("/db_api/reserve_slot")).toHaveLength(0);
  });
});

describe("leaving the page", () => {
  it("frees a hold taken for a payment that never got as far as an invoice", async () => {
    mockPaywallFetch.mockImplementation((url: string) => {
      if (url.startsWith("/onchain-options/")) return json({ xbtpay: true, static: false, bolt12: false });
      if (url.startsWith("/generate-onchain-payment")) return new Promise(() => {});
      return json({});
    });
    const { unmount } = await proceedToPayment();
    await waitFor(() => expect(calls("/db_api/reserve_slot")).toHaveLength(1));
    unmount();
    expect(calls("/db_api/release_slot")).toHaveLength(1);
  });

  it("keeps the hold of a payment that is already on screen", async () => {
    generateFails = false;
    const { unmount } = await proceedToPayment();
    await screen.findByTestId("chain-qr");
    unmount();
    expect(calls("/db_api/release_slot")).toHaveLength(0);
  });
});

describe("a payment that expires (F6)", () => {
  it("frees the slot when an XBTPay invoice expires with nothing paid", async () => {
    generateFails = false;
    await proceedToPayment();
    await screen.findByTestId("chain-qr");
    status = { ...status, status: "expired", expired: true };
    await poll();
    expect(await screen.findByText("Payment expired before any transaction was detected.")).toBeInTheDocument();
    expect(calls("/db_api/release_slot")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Choose another way to pay" })).toBeInTheDocument();
  });

  it("keeps the slot when a Lightning offer invoice expires: a receipt still proves payment", async () => {
    route = "bolt12";
    generateFails = false;
    status = { payment_id: 13, mode: "bolt12", invoice: BOLT12_INVOICE.invoice, qr_svg: BOLT12_INVOICE.qr_svg,
      amount_sats: 50000, payment_hash: BOLT12_INVOICE.payment_hash, paid: false, txid: null,
      status: "expired", expired: true, expires_at: BOLT12_INVOICE.expires_at };
    await proceedToPayment();
    await screen.findByLabelText("Payment receipt");
    await poll();
    expect(calls("/db_api/release_slot")).toHaveLength(0);
  });
});

describe("the dialog version (calendar)", () => {
  it("frees the slot when the start fails there too", async () => {
    await proceedToPayment({ embedded: false });
    expect(await screen.findByText("The payment node is temporarily unavailable.")).toBeInTheDocument();
    await waitFor(() => expect(calls("/db_api/release_slot")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Choose another way to pay" })).toBeInTheDocument();
  });
});

describe("the error screen names what went wrong (sweep X4)", () => {
  const noGenericTitle = () => {
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    expect(screen.queryByText(/^Error$/)).not.toBeInTheDocument();
  };

  it("says the payment didn't start when the start fails", async () => {
    await proceedToPayment();
    await screen.findByText("The payment node is temporarily unavailable.");
    expect(screen.getByText("Payment didn't start")).toBeInTheDocument();
    noGenericTitle();
  });

  it("says the payment expired when the invoice runs out", async () => {
    generateFails = false;
    await proceedToPayment();
    await screen.findByTestId("chain-qr");
    status = { ...status, status: "expired", expired: true };
    await poll();
    await screen.findByText("Payment expired before any transaction was detected.");
    expect(screen.getByText("Payment expired")).toBeInTheDocument();
    noGenericTitle();
  });

  it("names it in the dialog version too", async () => {
    await proceedToPayment({ embedded: false });
    await screen.findByText("The payment node is temporarily unavailable.");
    expect(screen.getByText("Payment didn't start")).toBeInTheDocument();
    noGenericTitle();
  });
});
