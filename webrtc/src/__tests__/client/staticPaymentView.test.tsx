/**
 * The own-wallet payment screen: the lawyer's static address in the same layout as XBTPay,
 * with no Lightning | On-chain tabs and the amount a few sats under the fee.
 */
import { render, screen, fireEvent, act, waitFor, within } from "@testing-library/react";
import { ThemeProvider } from "@mui/material";

import StaticPaymentView from "../../components/Client/Calendar/StaticPaymentView";
import PaymentModal from "../../components/Client/Calendar/PaymentModal";
import { lightTheme } from "../../theme";

import { json, renderModal, STATIC_INVOICE, clickContinue, START, END } from "../../test/xbtpayTestKit";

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

async function startStaticPayment() {
  mockPaywallFetch.mockImplementation((url: string) => {
    if (url.startsWith("/onchain-options/")) return json({ xbtpay: false, static: true });
    if (url.startsWith("/generate-onchain-payment")) return json(STATIC_INVOICE);
    if (url.startsWith("/check-onchain-payment")) return json({ payment_id: 12, status: "waiting", paid: false, expired: false, txid: null });
    return json({});
  });
  renderModal();
  fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await clickContinue();
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
  await screen.findByText("Send exactly");
}

describe("Own-wallet payment screen", () => {
  beforeEach(() => {
    mockPaywallFetch.mockReset();
    mockApiPost.mockReset();
    mockApiPost.mockResolvedValue({ data: { id: 99 } });
  });

  it("shows the lawyer's address and the amount to send, with no tabs", async () => {
    await startStaticPayment();
    expect(screen.getByTestId("static-qr")).toBeInTheDocument();
    expect(screen.getByText("Send exactly")).toBeInTheDocument();
    expect(screen.getByText("49,993 sats")).toBeInTheDocument();
    expect(screen.getByLabelText("Lawyer's XBT address")).toHaveValue("xbt1qstaticaddress");
    // Sweep F3: the static route is XBT, so it warns like the XBTPay screen.
    expect(screen.getByText("Scan with an XBT wallet")).toBeInTheDocument();
    expect(screen.getByText("A regular Bitcoin wallet will send the wrong coin.")).toBeInTheDocument();
    expect(screen.queryByText(/any Bitcoin wallet/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Lightning" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "On-chain" })).not.toBeInTheDocument();
  });

  it("explains why the amount is a few sats under the fee", async () => {
    await startStaticPayment();
    expect(screen.getByText(/Send exactly 49,993 sats, in one payment\. It is a few sats under the 50,000-sat fee so we can match it to your booking/)).toBeInTheDocument();
    expect(screen.getByText(/a payment split in two, can't be matched/)).toBeInTheDocument();
  });

  // A paid booking is final the moment the payment is seen, so the step row said nothing new.
  it("shows no progress steps and promises no block count", async () => {
    await startStaticPayment();
    expect(screen.queryByRole("list", { name: "Payment progress" })).not.toBeInTheDocument();
    expect(screen.queryByText(/1 block/)).not.toBeInTheDocument();
  });

  it("opens the wallet with the payment link", async () => {
    await startStaticPayment();
    expect(screen.getByRole("link", { name: "Open in wallet" })).toHaveAttribute("href", STATIC_INVOICE.bip21);
  });
});

describe("Own-wallet payment screen on a phone", () => {
  it("says when the payment is due, with no progress steps", () => {
    render(
      <ThemeProvider theme={lightTheme}>
        <StaticPaymentView
          compact
          info={{
            address: "xbt1qstaticaddress", amountSats: 49993, feeSats: 50000, amountBtc: "0.00049993",
            bip21: "bitcoin:xbt1qstaticaddress?amount=0.00049993", qrSvg: '<svg><rect/><path/></svg>',
            expiresAt: "2026-10-02T09:00:00Z",
          }}
        />
      </ThemeProvider>,
    );
    expect(screen.getByText(/Pay before/)).toHaveTextContent(/Pay before .+\d/);
    expect(screen.queryByRole("list", { name: "Payment progress" })).not.toBeInTheDocument();
  });
});

// A static-address payment ends on the same screen as XBTPay: the booking stands once the
// payment is seen, so it reads "You're booked" with a "Payment confirming" note.
describe("Own-wallet payment once the payment is seen", () => {
  let status: Record<string, unknown>;
  const waiting = {
    payment_id: 12, mode: "static", status: "waiting", paid: false, expired: false, txid: null,
    address: STATIC_INVOICE.address, amount_sats: STATIC_INVOICE.amount_sats, amount_btc: STATIC_INVOICE.amount_btc,
    fee_sats: STATIC_INVOICE.fee_sats, bip21: STATIC_INVOICE.bip21, qr_svg: STATIC_INVOICE.qr_svg, expires_at: STATIC_INVOICE.expires_at,
  };
  const seen = () => { status = { ...waiting, status: "confirming", txid: "abc123", amount_received_sats: 49993 }; };
  const poll = () => act(async () => { await jest.advanceTimersByTimeAsync(5000); });

  beforeEach(() => {
    jest.useFakeTimers();
    mockPaywallFetch.mockReset();
    mockApiPost.mockReset();
    mockApiPost.mockResolvedValue({ data: { id: 99 } });
    status = waiting;
    mockPaywallFetch.mockImplementation((url: string) => {
      if (url.startsWith("/onchain-options/")) return json({ xbtpay: false, static: true });
      if (url.startsWith("/generate-onchain-payment")) return json(STATIC_INVOICE);
      if (url.startsWith("/check-onchain-payment")) return json(status);
      return json({});
    });
  });
  afterEach(() => jest.useRealTimers());

  async function pay(over: Record<string, unknown> = {}) {
    const view = renderModal(over);
    if (over.phoneChoice) {
      fireEvent.click(await screen.findByRole("radio", { name: /Pay for this consult/ }));
      await clickContinue();
    } else {
      fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    }
    await clickContinue();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
    await screen.findByText("Send exactly");
    return view;
  }

  it("shows a seen payment as booked, with the consultation time and the payment still confirming", async () => {
    await pay({ embedded: false });
    seen();
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    // The dialog header and the view's own label.
    expect(screen.getAllByText("Payment sent")).toHaveLength(2);
    expect(screen.getByText("Payment confirming.")).toBeInTheDocument();
    const consultation = screen.getByText("Consultation").parentElement as HTMLElement;
    expect(within(consultation).getByText(/9:00 AM – 9:50 AM/)).toBeInTheDocument();
    expect(screen.getByText("Sent")).toBeInTheDocument();
    expect(screen.getByText("49,993 sats")).toBeInTheDocument();
    expect(screen.getByText("On-chain, confirming")).toBeInTheDocument();
    expect(screen.getByText("abc123")).toBeInTheDocument();
    // Sweep F19: the static route takes XBT only.
    expect(screen.getByText("The XBT transaction ID.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    expect(screen.queryByText("Payment detected")).not.toBeInTheDocument();
    expect(screen.queryByText("Your booking is confirmed.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
  });

  it("drops the confirming note once the payment is in a block, without a reload", async () => {
    await pay();
    seen();
    await poll();
    expect(await screen.findByText("Payment confirming.")).toBeInTheDocument();
    status = { ...status, status: "paid", paid: true };
    await poll();
    expect(await screen.findByText("Payment received")).toBeInTheDocument();
    expect(screen.getByText("You're booked.")).toBeInTheDocument();
    expect(screen.queryByText("Payment confirming.")).not.toBeInTheDocument();
    expect(screen.getByText("On-chain")).toBeInTheDocument();
  });

  // The calendar looks the time up among the free slots, which the booked slot has just left.
  it("keeps the consultation time when the page loses the selected slot", async () => {
    const { rerender } = await pay();
    seen();
    await poll();
    await screen.findByText("You're booked.");
    rerender(
      <ThemeProvider theme={lightTheme}>
        <PaymentModal embedded isOpen onClose={() => {}} lawyerId="7"
          selectedDate={START} timeSlotDisplay="" slotStartTime={START} slotEndTime={END} />
      </ThemeProvider>,
    );
    const consultation = screen.getByText("Consultation").parentElement as HTMLElement;
    expect(within(consultation).getByText(/9:00 AM – 9:50 AM/)).toBeInTheDocument();
  });

  it("on a phone, shows a seen payment as booked and hands it on as confirming", async () => {
    const onPaymentSuccess = jest.fn().mockResolvedValue(undefined);
    await pay({ phoneChoice: true, onPaymentSuccess });
    seen();
    await poll();
    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(screen.getByText("Payment confirming.")).toBeInTheDocument();
    expect(onPaymentSuccess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(onPaymentSuccess).toHaveBeenCalledTimes(1));
    expect(onPaymentSuccess).toHaveBeenCalledWith({ amountSats: 49993, paidVia: null, confirming: true });
  });
});
