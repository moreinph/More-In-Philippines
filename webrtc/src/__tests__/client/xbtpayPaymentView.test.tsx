/**
 * The XBTPay payment screen: on-chain only, the full fee as the amount, an Open in wallet link,
 * and the waiting → detected → paid → expired screens.
 */
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { ThemeProvider } from "@mui/material";

import XbtpayPaymentView from "../../components/Client/Calendar/XbtpayPaymentView";
import { PaymentPaidView } from "../../components/Client/Calendar/PaymentOutcomeViews";
import type { XbtpayInvoice } from "../../components/Client/Calendar/pendingPayment";
import { lightTheme } from "../../theme";
import { json, renderModal, XBTPAY_INVOICE, clickContinue } from "../../test/xbtpayTestKit";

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
  extractApiError: jest.fn((e: { response?: { data?: { error?: string } } }) => e?.response?.data?.error ?? "error"),
  extractApiErrorCode: jest.fn((e: { response?: { data?: { code?: string } } }) => e?.response?.data?.code),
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

const INVOICE: XbtpayInvoice = {
  address: "xbt1qlawyeraddress",
  bip21: "bitcoin:xbt1qlawyeraddress?amount=0.00050000",
  qrSvg: '<svg data-testid="chain-qr"><rect/><path/></svg>',
  amountSats: 50000,
  amountBtc: "0.00050000",
  feeSats: 50000,
  expiresAt: "2026-10-02T09:00:00Z",
};

const view = (invoice: XbtpayInvoice, compact = false) =>
  render(
    <ThemeProvider theme={lightTheme}>
      <XbtpayPaymentView invoice={invoice} compact={compact} />
    </ThemeProvider>,
  );

const before = (a: HTMLElement, b: HTMLElement) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

const noSteps = () => expect(screen.queryByRole("list", { name: "Payment progress" })).not.toBeInTheDocument();

describe("XbtpayPaymentView", () => {
  it("shows the on-chain details: the full fee, the address, the notes and the expiry", () => {
    view(INVOICE);
    expect(screen.getByTestId("chain-qr")).toBeInTheDocument();
    expect(screen.getByText("You pay")).toBeInTheDocument();
    expect(screen.getByText("50,000 sats")).toBeInTheDocument();
    expect(screen.getByText("0.00050000 XBT")).toBeInTheDocument();
    expect(screen.getByText(/· the full consultation fee/)).toBeInTheDocument();
    expect(screen.getByLabelText("Lawyer's XBTPay address")).toHaveValue("xbt1qlawyeraddress");
    expect(screen.getByText(/Send exactly 50,000 sats, in one payment\. This address is unique to your booking, so the full fee is shown\./)).toBeInTheDocument();
    expect(screen.getByText("Scan with a wallet that holds XBT")).toBeInTheDocument();
    expect(screen.getByText("A regular Bitcoin wallet will send the wrong coin.")).toBeInTheDocument();
    expect(screen.getByText(/This invoice expires at/)).toBeInTheDocument();
    expect(screen.queryByText(/BTC/)).not.toBeInTheDocument();
  });

  it("has no Lightning tab or Lightning invoice field", () => {
    view(INVOICE);
    expect(screen.queryByRole("button", { name: "Lightning" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "On-chain" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Lightning invoice")).not.toBeInTheDocument();
  });

  // A paid booking is final the moment the payment is seen, so the step row said nothing new.
  it("shows no progress steps", () => {
    view(INVOICE);
    noSteps();
  });

  it("opens the wallet with the on-chain payment", () => {
    view(INVOICE);
    expect(screen.getByRole("link", { name: "Open in wallet" })).toHaveAttribute("href", INVOICE.bip21);
  });

  it("has no Open in wallet link when the paywall sent none", () => {
    view({ ...INVOICE, bip21: null });
    expect(screen.queryByRole("link", { name: "Open in wallet" })).not.toBeInTheDocument();
  });
});

describe("XbtpayPaymentView after a part payment", () => {
  it("shows what is still to pay and asks for it at the same address", () => {
    render(
      <ThemeProvider theme={lightTheme}>
        <XbtpayPaymentView
          invoice={{ ...INVOICE, amountSats: 20000, amountBtc: "0.00020000" }}
          underpaid={{ receivedSats: 30000, dueSats: 20000 }}
        />
      </ThemeProvider>,
    );
    expect(screen.getByText("Still to pay")).toBeInTheDocument();
    expect(screen.queryByText("You pay")).not.toBeInTheDocument();
    expect(screen.getByText(/We received 30,000 sats, short of the fee\. Send the remaining 20,000 sats to the same address to book\./)).toBeInTheDocument();
    expect(screen.getByText(/Send exactly 20,000 sats/)).toBeInTheDocument();
  });
});

describe("XbtpayPaymentView on a phone", () => {
  it("puts the amount above the QR code", () => {
    view(INVOICE, true);
    expect(before(screen.getByText("50,000 sats"), screen.getByTestId("chain-qr"))).toBe(true);
  });

  it("keeps the QR beside the amount's details on desktop", () => {
    view(INVOICE, false);
    expect(before(screen.getByTestId("chain-qr"), screen.getByText("50,000 sats"))).toBe(true);
  });

  it("shows no progress steps on a phone either", () => {
    view(INVOICE, true);
    noSteps();
    expect(screen.getByText(/This invoice expires at/)).toBeInTheDocument();
  });

  it("shows the amount in XBT in the mono font", () => {
    view(INVOICE);
    expect(getComputedStyle(screen.getByText("0.00050000 XBT")).fontFamily).toMatch(/DM Mono/);
  });

  it("pins Open in wallet as the last thing on the screen", () => {
    view(INVOICE, true);
    const link = screen.getByRole("link", { name: "Open in wallet" });
    expect(before(screen.getByLabelText("Lawyer's XBTPay address"), link)).toBe(true);
    expect(link.parentElement).toHaveStyle({ position: "sticky" });
  });
});

describe("XBTPay payment through the modal", () => {
  let status: Record<string, unknown>;

  beforeEach(() => {
    jest.useFakeTimers();
    mockPaywallFetch.mockReset();
    mockApiPost.mockReset();
    mockApiPost.mockResolvedValue({ data: { id: 99 } });
    status = { payment_id: 11, status: "waiting", paid: false, expired: false, txid: null, paid_via: null };
    mockPaywallFetch.mockImplementation((url: string) => {
      if (url.startsWith("/onchain-options/")) return json({ xbtpay: true, static: false });
      if (url.startsWith("/generate-onchain-payment")) return json(XBTPAY_INVOICE);
      if (url.startsWith("/check-onchain-payment")) return json(status);
      return json({});
    });
  });
  afterEach(() => jest.useRealTimers());

  async function startPayment() {
    renderModal();
    fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    await screen.findByText("You pay");
  }
  const poll = () => act(async () => { await jest.advanceTimersByTimeAsync(5000); });

  it("stays on the QR while waiting, without opening another tab", async () => {
    const open = jest.spyOn(window, "open").mockImplementation(() => null);
    await startPayment();
    await poll();
    expect(screen.getByTestId("chain-qr")).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  // Sweep X2/X3: seen at 0 confirmations books nothing; the time stays held until 1 confirmation.
  it("shows a payment seen but not confirmed as seen, with the time held and nothing booked", async () => {
    await startPayment();
    status = { ...status, status: "confirming", txid: "abc123", paid_via: "onchain", amount_received_sats: 50000 };
    await poll();
    expect(await screen.findByText("Your time is held.")).toBeInTheDocument();
    expect(screen.getByText(/Waiting for 1 confirmation\./)).toBeInTheDocument();
    expect(screen.getByText(/you'll be booked and notified when it confirms/)).toBeInTheDocument();
    expect(screen.queryByText("You're booked.")).not.toBeInTheDocument();
    expect(mockApiPost).not.toHaveBeenCalledWith("/db_api/add_booked_slot", expect.anything());
    expect(screen.getAllByText("Payment seen").length).toBeGreaterThan(0);
    expect(screen.getByText("Sent")).toBeInTheDocument();
    expect(screen.getByText("50,000 sats")).toBeInTheDocument();
    expect(screen.getByText("abc123")).toBeInTheDocument();
    noSteps();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  });

  it("books and says You're booked once the payment confirms", async () => {
    await startPayment();
    status = { ...status, status: "confirming", txid: "abc123", paid_via: "onchain", amount_received_sats: 50000 };
    await poll();
    await screen.findByText("Your time is held.");
    status = { ...status, status: "paid", paid: true };
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(screen.getByText("Payment received")).toBeInTheDocument();
    expect(screen.queryByText("Your time is held.")).not.toBeInTheDocument();
    expect(screen.getByText("On-chain, confirmed in 1 block")).toBeInTheDocument();
    expect(mockApiPost.mock.calls.filter(([u]) => u === "/db_api/add_booked_slot")).toHaveLength(1);
  });

  it("books the slot and shows a settled on-chain payment as booked", async () => {
    await startPayment();
    status = { ...status, status: "paid", paid: true, txid: "abc123", paid_via: "onchain", amount_received_sats: 50000 };
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(screen.getByText("Payment received")).toBeInTheDocument();
    expect(screen.getByText("50,000 sats")).toBeInTheDocument();
    expect(screen.getByText("On-chain, confirmed in 1 block")).toBeInTheDocument();
    expect(screen.getByText("The XBT transaction ID.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    // The payment id links the booking to its payment; without it a cancelled booking opens no refund.
    expect(mockApiPost).toHaveBeenCalledWith(
      "/db_api/add_booked_slot",
      expect.objectContaining({ lawyer_id: 7, onchain_payment_id: XBTPAY_INVOICE.id }),
    );
  });

  const conflict = (code: string, error: string) =>
    Promise.reject({ isAxiosError: true, message: "409", response: { status: 409, data: { error, code, details: {} } } });

  // Sweep F18: a payment the watcher already turned into a refund must not book a fresh hold.
  it("says a late payment is being refunded, and doesn't show the slot as taken", async () => {
    await startPayment();
    mockApiPost.mockImplementation((url: string) =>
      url === "/db_api/add_booked_slot"
        ? conflict("PAYMENT_NOT_FOR_THIS_BOOKING", "This payment arrived after your time was released, so it can't book. It is being refunded to you: see My Consultations.")
        : Promise.resolve({ data: {} }));
    status = { ...status, status: "paid", paid: true, txid: "abc123", paid_via: "onchain", amount_received_sats: 50000 };
    await poll();
    expect(await screen.findByText("Payment arrived late")).toBeInTheDocument();
    expect(screen.getByText(/It is being refunded to you/)).toBeInTheDocument();
    expect(screen.queryByText("You're booked.")).not.toBeInTheDocument();
    expect(screen.queryByText("Someone else booked this time slot")).not.toBeInTheDocument();
  });

  // The watcher can book a paid payment before the open tab does.
  it("shows You're booked when the watcher booked the payment first", async () => {
    await startPayment();
    mockApiPost.mockImplementation((url: string) =>
      url === "/db_api/add_booked_slot"
        ? conflict("PAYMENT_ALREADY_BOOKED", "This payment has already booked your consultation.")
        : Promise.resolve({ data: {} }));
    status = { ...status, status: "paid", paid: true, txid: "abc123", paid_via: "onchain", amount_received_sats: 50000 };
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(screen.queryByText("Someone else booked this time slot")).not.toBeInTheDocument();
  });

  // Sweep F13: a fee paid in two goes lists both transactions on the receipt.
  it("lists every transaction of a fee paid in two goes", async () => {
    await startPayment();
    status = { ...status, status: "paid", paid: true, txid: "aaa111", paid_via: "onchain", amount_received_sats: 13000,
      references: [{ txid: "aaa111", amount_sats: 2000 }, { txid: "bbb222", amount_sats: 11000 }] };
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(screen.getByText("References (2)")).toBeInTheDocument();
    expect(screen.getByText("aaa111 · 2,000 sats")).toBeInTheDocument();
    expect(screen.getByText("bbb222 · 11,000 sats")).toBeInTheDocument();
    expect(screen.getByText("The XBT transaction IDs.")).toBeInTheDocument();
  });

  it("shows a settled Lightning payment with its payment hash, not a transaction", async () => {
    await startPayment();
    status = { ...status, status: "paid", paid: true, txid: "hash999", paid_via: "lightning", amount_received_sats: 50000 };
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(screen.getByText("Lightning, straight to the lawyer's own node")).toBeInTheDocument();
    expect(screen.getByText("hash999")).toBeInTheDocument();
    expect(screen.getByText("The Lightning payment hash. Lightning has no blockchain transaction.")).toBeInTheDocument();
    expect(screen.queryByText("The XBT transaction ID.")).not.toBeInTheDocument();
  });

  it("ignores a Lightning invoice an older paywall still sends", async () => {
    mockPaywallFetch.mockImplementation((url: string) => {
      if (url.startsWith("/onchain-options/")) return json({ xbtpay: true, static: false });
      if (url.startsWith("/generate-onchain-payment")) {
        return json({
          ...XBTPAY_INVOICE,
          bolt11: "lnxbt1bolt11invoice",
          lightning_uri: "lightning:lnxbt1bolt11invoice",
          lightning_qr_svg: '<svg data-testid="ln-qr"><rect/><path/></svg>',
        });
      }
      if (url.startsWith("/check-onchain-payment")) return json(status);
      return json({});
    });
    await startPayment();
    expect(screen.getByTestId("chain-qr")).toBeInTheDocument();
    expect(screen.queryByTestId("ln-qr")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Lightning" })).not.toBeInTheDocument();
  });

  it("titles a seen XBTPay payment Payment seen", async () => {
    renderModal({ embedded: false });
    fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    await screen.findByText("You pay");
    status = { ...status, status: "confirming", txid: "abc123", paid_via: "onchain", amount_received_sats: 50000 };
    await poll();
    // The dialog header and the view's own label.
    expect(await screen.findAllByText("Payment seen")).toHaveLength(2);
    expect(screen.queryByText("You're booked.")).not.toBeInTheDocument();
  });

  it("treats an XBTPay answer with no address as an error, not a Lightning screen", async () => {
    mockPaywallFetch.mockImplementation((url: string) => {
      if (url.startsWith("/onchain-options/")) return json({ xbtpay: true, static: false });
      if (url.startsWith("/generate-onchain-payment"))
        return json({ ...XBTPAY_INVOICE, address: null, bip21: null, qr_svg: null });
      if (url.startsWith("/check-onchain-payment")) return json(status);
      return json({});
    });
    renderModal({ embedded: false });
    fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    expect(await screen.findByText("The payment details are incomplete. Please try again.")).toBeInTheDocument();
    expect(screen.queryByText("Pay with Lightning")).not.toBeInTheDocument();
  });

  it("on a phone, hands a settled payment to the host instead of showing the desktop result", async () => {
    const onPaymentSuccess = jest.fn().mockResolvedValue(undefined);
    renderModal({ phoneChoice: true, onPaymentSuccess });
    fireEvent.click(await screen.findByRole("radio", { name: /Pay for this consult/ }));
    await clickContinue();
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    await screen.findByText("You pay");
    status = { ...status, status: "paid", paid: true, txid: "hash999", paid_via: "lightning", amount_received_sats: 50000 };
    await poll();
    await waitFor(() => expect(onPaymentSuccess).toHaveBeenCalledTimes(1));
    expect(onPaymentSuccess).toHaveBeenCalledWith({ amountSats: 50000, paidVia: "lightning" });
    expect(screen.queryByText("You're booked.")).not.toBeInTheDocument();
  });

  it("on a phone, shows a seen payment as held, and Done hands nothing on as booked", async () => {
    const onPaymentSuccess = jest.fn().mockResolvedValue(undefined);
    renderModal({ phoneChoice: true, onPaymentSuccess });
    fireEvent.click(await screen.findByRole("radio", { name: /Pay for this consult/ }));
    await clickContinue();
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    await screen.findByText("You pay");
    status = { ...status, status: "confirming", txid: "abc123", paid_via: "onchain", amount_received_sats: 50000 };
    await poll();
    expect(await screen.findByText("Your time is held.")).toBeInTheDocument();
    expect(screen.getByText(/Waiting for 1 confirmation\./)).toBeInTheDocument();
    expect(screen.getByText(/you'll be booked and notified when it confirms/)).toBeInTheDocument();
    expect(screen.queryByText("You're booked.")).not.toBeInTheDocument();
    expect(mockApiPost).not.toHaveBeenCalledWith("/db_api/add_booked_slot", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onPaymentSuccess).not.toHaveBeenCalled();
  });

  const SHORT = {
    status: "underpaid", paid: false, txid: null, paid_via: "onchain",
    amount_received_sats: 30000, amount_due_sats: 20000,
    bip21: "bitcoin:xbt1qlawyeraddress?amount=0.00020000",
    qr_svg: '<svg data-testid="due-qr"><rect/></svg>',
  };

  it("neither books nor shows booked when the payment is short of the fee", async () => {
    await startPayment();
    status = { ...status, ...SHORT };
    await poll();
    expect(await screen.findByText("Still to pay")).toBeInTheDocument();
    expect(screen.getByTestId("due-qr")).toBeInTheDocument();
    expect(screen.queryByText("You're booked.")).not.toBeInTheDocument();
    expect(mockApiPost).not.toHaveBeenCalledWith("/db_api/add_booked_slot", expect.anything());
  });

  it("books once the rest of the fee arrives", async () => {
    await startPayment();
    status = { ...status, ...SHORT };
    await poll();
    await screen.findByText("Still to pay");
    status = { ...status, status: "paid", paid: true, txid: "abc123", amount_received_sats: 50000, bip21: null, qr_svg: null };
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(screen.getByText("50,000 sats")).toBeInTheDocument();
    expect(mockApiPost).toHaveBeenCalledWith("/db_api/add_booked_slot", expect.objectContaining({ onchain_payment_id: XBTPAY_INVOICE.id }));
  });

  it("says how much arrived when a part-paid invoice expires", async () => {
    await startPayment();
    status = { ...status, status: "expired", expired: true, amount_received_sats: 30000 };
    await poll();
    await waitFor(() => expect(screen.getByText(/This invoice expired\. 30,000 sats reached the lawyer's XBTPay store; contact the lawyer about them\./)).toBeInTheDocument());
    expect(mockApiPost).not.toHaveBeenCalledWith("/db_api/add_booked_slot", expect.anything());
  });

  it("shows the expired state when the invoice lapses unpaid", async () => {
    await startPayment();
    status = { ...status, status: "expired", expired: true };
    await poll();
    await waitFor(() => expect(screen.getByText(/Payment expired before any transaction/i)).toBeInTheDocument());
  });
});

describe("PaymentPaidView for a static-address payment", () => {
  // Sweep F19: every on-chain route takes XBT, the static one included, which sends no paidVia.
  it("calls the reference an XBT transaction when no route is named", () => {
    render(
      <ThemeProvider theme={lightTheme}>
        <PaymentPaidView when="" amountSats={50000} paidVia={null} reference="abc123" onDone={() => {}} />
      </ThemeProvider>,
    );
    expect(screen.getByText("The XBT transaction ID.")).toBeInTheDocument();
    expect(screen.queryByText("The Bitcoin transaction ID.")).not.toBeInTheDocument();
  });
});
