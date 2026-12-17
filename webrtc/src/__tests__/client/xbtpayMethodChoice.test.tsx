/**
 * The "Choose how to pay" step: an XBTPay card and a "Your own XBT wallet" card, each
 * greyed out unless /onchain-options says that route works for this lawyer, and the card
 * selected when Continue is pressed is the `method` the paywall is asked for.
 */
import { screen, waitFor, fireEvent } from "@testing-library/react";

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

function answerWith(options: { xbtpay: boolean; static: boolean; bolt12?: boolean }) {
  mockPaywallFetch.mockImplementation((url: string) => {
    if (url.startsWith("/onchain-options/")) return json(options);
    if (url.startsWith("/generate-onchain-payment")) return json(XBTPAY_INVOICE);
    return json({});
  });
}

const BOLT12_HASH = "aa".repeat(32);
const BOLT12_INVOICE = {
  id: 13,
  mode: "bolt12",
  invoice: "lni1qqgyexampleinvoice",
  qr_svg: '<svg data-testid="bolt12-qr"><rect/><path/></svg>',
  amount_sats: 50000,
  payment_hash: BOLT12_HASH,
  expires_at: "2026-10-02T09:00:00Z",
};

function answerBolt12(generate: () => Promise<unknown>) {
  mockPaywallFetch.mockImplementation((url: string) => {
    if (url.startsWith("/onchain-options/")) return json({ xbtpay: true, static: true, bolt12: true });
    if (url.startsWith("/generate-onchain-payment")) return generate();
    if (url.startsWith("/submit-bolt12-receipt")) return json({ paid: true, payment_hash: BOLT12_HASH, amount_sats: 50000 });
    return json({});
  });
}

async function openMethodChoice(over: Record<string, unknown> = {}) {
  renderModal(over);
  fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}

const generateBody = () => {
  const call = mockPaywallFetch.mock.calls.find(([u]) => String(u).startsWith("/generate-onchain-payment"));
  return call ? JSON.parse((call[1] as { body: string }).body) : null;
};

const WALLET = "Your own XBT wallet";
const radio = (name: RegExp) => screen.findByRole("radio", { name });

async function continueToPayment() {
  await clickContinue();
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(await screen.findByRole("button", { name: /Proceed to payment/i }));
  await waitFor(() => expect(generateBody()).not.toBeNull());
}

describe("Pay in Bitcoin · choose how to pay", () => {
  beforeEach(() => {
    mockPaywallFetch.mockReset();
    mockApiPost.mockReset();
    mockApiPost.mockResolvedValue({ data: { id: 99 } });
  });

  it("asks the paywall which options this lawyer has", async () => {
    answerWith({ xbtpay: true, static: true });
    await openMethodChoice();
    await screen.findByText("XBTPay");
    expect(mockPaywallFetch).toHaveBeenCalledWith("/onchain-options/7");
  });

  it("greys out the own-wallet card when only xbtpay is available", async () => {
    answerWith({ xbtpay: true, static: false });
    await openMethodChoice();
    expect(await radio(/XBTPay/)).toBeChecked();
    expect(await radio(/Your own XBT wallet/)).toBeDisabled();
    expect(screen.getByText(WALLET)).toHaveStyle({ textDecoration: "line-through" });
    expect(screen.getByText("XBTPay")).not.toHaveStyle({ textDecoration: "line-through" });
    fireEvent.click(await radio(/Your own XBT wallet/));
    expect(await radio(/XBTPay/)).toBeChecked();
  });

  it("greys out the XBTPay card when only static is available", async () => {
    answerWith({ xbtpay: false, static: true });
    await openMethodChoice();
    expect(await radio(/Your own XBT wallet/)).toBeChecked();
    expect(await radio(/XBTPay/)).toBeDisabled();
    expect(screen.getByText("XBTPay")).toHaveStyle({ textDecoration: "line-through" });
    expect(screen.getByText(WALLET)).not.toHaveStyle({ textDecoration: "line-through" });
    // Sweep C1: the crossed-out card says why, unstruck.
    const reasons = screen.getAllByText("The lawyer hasn't set this up.");
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons[0]).not.toHaveStyle({ textDecoration: "line-through" });
  });

  it("shows both cards when both are available, and no LNURL card", async () => {
    answerWith({ xbtpay: true, static: true });
    await openMethodChoice();
    expect(await screen.findByText("XBTPay")).toBeInTheDocument();
    expect(screen.getByText(WALLET)).toBeInTheDocument();
    expect(screen.queryByText("LNURL")).not.toBeInTheDocument();
    expect(screen.getByText("A crossed-out option says why it can't be used right now.")).toBeInTheDocument();
  });

  // Reached only when the first step could not check the lawyer's options, so Bitcoin stayed open.
  it("greys out both cards and Continue when neither is available", async () => {
    let calls = 0;
    mockPaywallFetch.mockImplementation((url: string) => {
      if (!url.startsWith("/onchain-options/")) return json({});
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("offline")) : json({ xbtpay: false, static: false });
    });
    await openMethodChoice();
    expect(await radio(/XBTPay/)).toBeDisabled();
    expect(await radio(/Your own XBT wallet/)).toBeDisabled();
    expect(screen.getByText(/hasn't set up a way to receive Bitcoin payments/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("offers a retry when the options can't be loaded", async () => {
    mockPaywallFetch.mockImplementation(() => Promise.reject(new Error("offline")));
    await openMethodChoice();
    expect(await screen.findByRole("button", { name: /Try again/i })).toBeInTheDocument();
  });

  it("preselects XBTPay when both are available", async () => {
    answerWith({ xbtpay: true, static: true });
    await openMethodChoice();
    expect(await radio(/XBTPay/)).toBeChecked();
    expect(await radio(/Your own XBT wallet/)).not.toBeChecked();
  });

  it("preselects the own-wallet card when it is the only one", async () => {
    answerWith({ xbtpay: false, static: true });
    await openMethodChoice();
    expect(await radio(/Your own XBT wallet/)).toBeChecked();
  });

  it('sends method "xbtpay" when Continue is pressed on the preselected XBTPay card', async () => {
    answerWith({ xbtpay: true, static: true });
    await openMethodChoice();
    await continueToPayment();
    expect(generateBody()).toMatchObject({ lawyer_id: 7, method: "xbtpay" });
  });

  it('sends method "static" when the own-wallet card was selected', async () => {
    answerWith({ xbtpay: true, static: true });
    await openMethodChoice();
    fireEvent.click(await radio(/Your own XBT wallet/));
    await continueToPayment();
    expect(generateBody()).toMatchObject({ lawyer_id: 7, method: "static" });
  });

  it("shows four cards when bolt12 is set up, with Lightning offer first and preselected", async () => {
    answerWith({ xbtpay: true, static: true, bolt12: true });
    await openMethodChoice();
    const radios = await screen.findAllByRole("radio");
    expect(radios.map((r) => r.closest("label")?.textContent ?? "")).toEqual([
      expect.stringContaining("Lightning offer"),
      expect.stringContaining("XBTPay"),
      expect.stringContaining("BTC → XBT"),
      expect.stringContaining(WALLET),
    ]);
    expect(await radio(/Lightning offer/)).toBeChecked();
    // No bridge set up: greyed out and crossed out like any other missing route.
    expect(await radio(/BTC → XBT/)).toBeDisabled();
  });

  it("crosses out Lightning offer when the lawyer has no offer", async () => {
    answerWith({ xbtpay: true, static: true, bolt12: false });
    await openMethodChoice();
    expect(await radio(/Lightning offer/)).toBeDisabled();
    expect(screen.getByText("Lightning offer")).toHaveStyle({ textDecoration: "line-through" });
    expect(await radio(/XBTPay/)).toBeChecked();
  });

  it("the XBTPay card has no Lightning points", async () => {
    answerWith({ xbtpay: true, static: true, bolt12: true });
    await openMethodChoice();
    expect(await screen.findByText("Pay on-chain through the lawyer's own XBTPay store.")).toBeInTheDocument();
    expect(screen.getAllByText("A wallet that holds XBT")).toHaveLength(2); // XBTPay and your own XBT wallet
    expect(screen.getByText("An address made for your booking")).toBeInTheDocument();
    expect(screen.queryByText("Lightning, confirmed in seconds")).not.toBeInTheDocument();
  });

  it("the terms say the client pastes the receipt their wallet gives them", async () => {
    answerWith({ xbtpay: true, static: true, bolt12: true });
    await openMethodChoice();
    await clickContinue();
    expect(
      await screen.findByText(/You'll pay from a Lightning Fork wallet and paste the receipt it gives you\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Lightning wallets must support XBT Lightning/)).not.toBeInTheDocument();
  });

  it("a Lightning offer payment books with the receipt and says how it was paid", async () => {
    answerBolt12(() => json(BOLT12_INVOICE));
    await openMethodChoice({ embedded: false });
    await continueToPayment();
    expect(generateBody()).toMatchObject({ lawyer_id: 7, method: "bolt12" });
    expect(await screen.findByText("Pay with Lightning")).toBeInTheDocument();

    fireEvent.change(await screen.findByLabelText("Payment receipt"), { target: { value: "bb".repeat(32) } });
    fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));

    expect(await screen.findByText("You're booked.")).toBeInTheDocument();
    expect(mockApiPost).toHaveBeenCalledWith(
      "/db_api/add_booked_slot",
      expect.objectContaining({ onchain_payment_id: 13 }),
    );
    expect(screen.getByText("Lightning offer, straight to the lawyer's own node")).toBeInTheDocument();
    expect(screen.getByText("The Lightning payment hash. Your receipt matched it, which proves the payment.")).toBeInTheDocument();
  });

  it("shows the error step when the lawyer's node doesn't answer", async () => {
    const msg = "The lawyer's node didn't answer. Try another way to pay, or try again later.";
    answerBolt12(() => json({ error: msg, code: "BOLT12_LAWYER_UNREACHABLE", details: null }, false));
    await openMethodChoice();
    await continueToPayment();
    expect(await screen.findByText(msg)).toBeInTheDocument();
  });

  it("names the dialog as the design does", async () => {
    answerWith({ xbtpay: true, static: true });
    renderModal({ embedded: false });
    fireEvent.click(await screen.findByText(/Pay in Bitcoin \(XBT\)/i));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Choose how to pay")).toBeInTheDocument();
  });
});

async function openPhoneMethodChoice(over: Record<string, unknown> = {}) {
  renderModal({ phoneChoice: true, ...over });
  fireEvent.click(await screen.findByRole("radio", { name: /Pay for this consult/ }));
  await clickContinue();
}

describe("Pay in Bitcoin · choose how to pay, on a phone", () => {
  beforeEach(() => {
    mockPaywallFetch.mockReset();
    mockApiPost.mockReset();
    mockApiPost.mockResolvedValue({ data: { id: 99 } });
    answerWith({ xbtpay: true, static: true });
  });

  it("describes each option in one line, with no bullet points", async () => {
    await openPhoneMethodChoice();
    expect(await screen.findByText("On-chain through the lawyer's XBTPay store.")).toBeInTheDocument();
    expect(screen.getByText(/You have 24 hours to pay\./)).toBeInTheDocument();
    expect(screen.queryByText("A wallet that holds XBT")).not.toBeInTheDocument();
    expect(screen.queryByText("24 hours to pay")).not.toBeInTheDocument();
  });

  it("offers Change on this step, as on the first one", async () => {
    await openPhoneMethodChoice();
    await screen.findByText("XBTPay");
    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
  });

  it("greys out Pay for this consult when the lawyer has set up no way to be paid", async () => {
    answerWith({ xbtpay: false, static: false });
    renderModal({ phoneChoice: true });
    await waitFor(() => expect(screen.getByRole("radio", { name: /Pay for this consult/ })).toBeDisabled());
    const warning = screen.getByText("This lawyer hasn't set up Bitcoin payments yet.");
    expect(screen.getByRole("radio", { name: /Pay for this consult/ })).not.toContainElement(warning);
    expect(warning.closest('[role="status"]')).not.toBeNull();
    expect(screen.getByText("Pay for this consult")).toHaveStyle({ textDecoration: "line-through" });
    expect(screen.getByText("Pay in Bitcoin (XBT).")).toHaveStyle({ textDecoration: "line-through" });
  });

  it("does not cross out Pay for this consult when the lawyer can be paid", async () => {
    renderModal({ phoneChoice: true });
    await waitFor(() => expect(screen.getByRole("radio", { name: /Pay for this consult/ })).toBeEnabled());
    expect(screen.getByText("Pay for this consult")).not.toHaveStyle({ textDecoration: "line-through" });
    expect(screen.queryByText("This lawyer hasn't set up Bitcoin payments yet.")).not.toBeInTheDocument();
  });

  it("shows the Lightning offer card in one line", async () => {
    answerWith({ xbtpay: true, static: true, bolt12: true });
    await openPhoneMethodChoice();
    expect(await screen.findByText("Straight to the lawyer's node. Your wallet gives you a receipt.")).toBeInTheDocument();
    expect(await radio(/Lightning offer/)).toBeChecked();
  });

  it("still shows the bullet points on desktop", async () => {
    await openMethodChoice();
    expect(await screen.findAllByText("A wallet that holds XBT")).toHaveLength(2);
  });
});
