/**
 * The Lightning offer payment inside the booking dialog over time: the receipt box survives
 * the invoice's expiry (a receipt still proves payment), and a reload reopens the same invoice,
 * from the resume record or from the status poll.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

import { json, renderModal, clickContinue } from "../../test/xbtpayTestKit";
import type { PendingPayment } from "../../components/Client/Calendar/pendingPayment";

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

const HASH = "aa".repeat(32);
const INVOICE = {
  id: 13,
  mode: "bolt12",
  invoice: "lni1qqgyexampleinvoice",
  qr_svg: '<svg data-testid="bolt12-qr"><rect/><path/></svg>',
  amount_sats: 50000,
  payment_hash: HASH,
  expires_at: "2026-10-01T10:00:00Z",
};

let status: Record<string, unknown>;

beforeEach(() => {
  jest.useFakeTimers();
  mockPaywallFetch.mockReset();
  mockApiPost.mockReset();
  mockApiPost.mockResolvedValue({ data: { id: 99 } });
  status = {
    payment_id: 13, mode: "bolt12", invoice: INVOICE.invoice, qr_svg: INVOICE.qr_svg, amount_sats: 50000,
    payment_hash: HASH, paid: false, txid: null, status: "waiting", expired: false, expires_at: INVOICE.expires_at,
  };
  mockPaywallFetch.mockImplementation((url: string) => {
    if (url.startsWith("/onchain-options/")) return json({ xbtpay: false, static: false, bolt12: true });
    if (url.startsWith("/generate-onchain-payment")) return json(INVOICE);
    if (url.startsWith("/check-onchain-payment")) return json(status);
    if (url.startsWith("/submit-bolt12-receipt")) return json({ paid: true, payment_hash: HASH, amount_sats: 50000 });
    return json({});
  });
});
afterEach(() => jest.useRealTimers());

const poll = () => act(async () => { await jest.advanceTimersByTimeAsync(5000); });

const pasteReceipt = async () => {
  fireEvent.change(await screen.findByLabelText("Payment receipt"), { target: { value: "bb".repeat(32) } });
  fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
};

const resumeRecord = (over: Partial<PendingPayment> = {}): PendingPayment => ({
  lawyerId: "7", method: "onchain", invoiceId: 13, isHire: false, lawyerNpub: null,
  selectedDateISO: "2026-10-01T09:00:00.000Z", timeSlotDisplay: "9:00 AM – 9:50 AM",
  slotStartISO: "2026-10-01T09:00:00.000Z", slotEndISO: "2026-10-01T09:50:00.000Z",
  createdAtISO: new Date().toISOString(),
  ...over,
});

async function proceedToPayment(over: Record<string, unknown> = {}) {
  renderModal(over);
  fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await clickContinue();
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
}

describe("Lightning offer payment: what the screen says", () => {
  it("tells the page it is paying by Lightning offer, so its label isn't On-chain", async () => {
    const onStepChange = jest.fn();
    await proceedToPayment({ onStepChange });
    await screen.findByLabelText("Payment receipt");
    expect(onStepChange).toHaveBeenCalledWith("onchain-wait", "bolt12");
    expect(onStepChange).not.toHaveBeenCalledWith("onchain-wait", null);
  });

  it("says it is asking the lawyer's node while the invoice is fetched, not waiting for payment", async () => {
    mockPaywallFetch.mockImplementation((url: string) => {
      if (url.startsWith("/onchain-options/")) return json({ xbtpay: false, static: false, bolt12: true });
      if (url.startsWith("/generate-onchain-payment")) return new Promise(() => {});
      return json({});
    });
    await proceedToPayment();
    expect(await screen.findByText("Asking the lawyer's node for an invoice…")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for your payment…")).not.toBeInTheDocument();
    expect(screen.queryByText(/We'll confirm your payment here automatically/)).not.toBeInTheDocument();
  });
});

describe("Lightning offer payment over time", () => {
  it("keeps the receipt box open after the invoice expires, and still books with the receipt", async () => {
    renderModal();
    fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    await screen.findByLabelText("Payment receipt");

    status = { ...status, status: "expired", expired: true };
    await poll();

    expect(screen.queryByText("Payment expired before any transaction was detected.")).not.toBeInTheDocument();
    expect(screen.getByText(/This invoice has expired\. If you already paid it, paste your receipt\./)).toBeInTheDocument();
    await pasteReceipt();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(mockApiPost).toHaveBeenCalledWith("/db_api/add_booked_slot", expect.objectContaining({ onchain_payment_id: 13 }));
  });

  it("reopens a reloaded Lightning offer payment from the resume record", async () => {
    renderModal({
      resume: resumeRecord({
        bolt12Invoice: { invoice: INVOICE.invoice, qrSvg: INVOICE.qr_svg, amountSats: 50000, paymentHash: HASH, expiresAt: INVOICE.expires_at },
      }),
    });

    expect(await screen.findByLabelText("Lightning invoice (BOLT12)")).toHaveValue(INVOICE.invoice);
    expect(mockPaywallFetch).not.toHaveBeenCalledWith("/generate-onchain-payment", expect.anything());
    await pasteReceipt();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
  });

  it("restores the Lightning offer screen from the status poll when the record has no invoice", async () => {
    renderModal({ resume: resumeRecord() });
    await poll();

    expect(await screen.findByLabelText("Lightning invoice (BOLT12)")).toHaveValue(INVOICE.invoice);
    await waitFor(() => expect(screen.queryByText("Waiting for your payment…")).not.toBeInTheDocument());
  });
});
