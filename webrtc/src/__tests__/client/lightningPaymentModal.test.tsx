// The client's Lightning payment step: a payment is final once proven, so the only manual proof
// left is the preimage, and a lawyer who cannot be paid says so instead of offering a screenshot.

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import LightningPaymentModal, { type LightningInvoiceResponse } from "../../components/Client/Calendar/LightningPaymentModal";
import { paywallFetch } from "../../components/Utils/paywallClient";
import api from "../../components/Utils/apiClient";

jest.mock("../../components/Utils/paywallClient", () => ({ paywallFetch: jest.fn() }));
jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiError: (e: unknown) => String(e),
}));

const mockedPaywall = paywallFetch as jest.Mock;
const mockedPost = (api as unknown as { post: jest.Mock }).post;

const invoice = (over: Partial<LightningInvoiceResponse> = {}): LightningInvoiceResponse => ({
  id: 5,
  checkout_url: "",
  bolt11: "lnbc1manual",
  qr_svg: "",
  payment_method: "lud16_manual_confirm",
  address: "",
  lightning_payment_hash: "abc",
  total_amount_sats: 21_000,
  ...over,
});

const answer = (ok: boolean, body: Record<string, unknown>) => ({ ok, json: async () => body });

function renderModal(props: Partial<Parameters<typeof LightningPaymentModal>[0]> = {}) {
  const handlers = { onInvoiceCreated: jest.fn(), onPaid: jest.fn(), onError: jest.fn(), onBack: jest.fn() };
  render(<LightningPaymentModal lawyerId="3" {...handlers} {...props} />);
  return handlers;
}

describe("LightningPaymentModal", () => {
  beforeEach(() => {
    mockedPaywall.mockReset();
    mockedPost.mockReset();
  });

  it("passes on the server's reason when this lawyer cannot take a Lightning payment", async () => {
    mockedPaywall.mockResolvedValueOnce(answer(false, { error: "This lawyer hasn't set up Lightning payments yet." }));
    const { onError } = renderModal();

    await waitFor(() => expect(onError).toHaveBeenCalledWith("This lawyer hasn't set up Lightning payments yet."));
  });

  it("stops polling and says why when the invoice came from the retired platform wallet", async () => {
    jest.useFakeTimers();
    try {
      const reason = "This invoice was made by a payment system MoreInLaw no longer runs. Please start a new booking.";
      mockedPaywall.mockResolvedValue(answer(false, { error: reason, code: "LEGACY_INVOICE_UNSUPPORTED", details: {} }));
      const { onError, onPaid } = renderModal({ resumeInvoice: { invoice: invoice() } });

      await act(async () => { jest.advanceTimersByTime(4000); });
      await waitFor(() => expect(onError).toHaveBeenCalledWith(reason));
      await act(async () => { jest.advanceTimersByTime(12000); });

      expect(mockedPaywall).toHaveBeenCalledTimes(1);
      expect(onPaid).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("asks for the preimage and offers no screenshot upload", async () => {
    renderModal({ resumeInvoice: { invoice: invoice() } });

    expect(await screen.findByLabelText("Payment preimage (hex)")).toBeInTheDocument();
    expect(screen.queryByText(/screenshot/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/BOLT12/)).not.toBeInTheDocument();
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it("books as paid once the preimage is accepted", async () => {
    mockedPaywall.mockResolvedValue(answer(true, { paid: true }));
    const { onPaid } = renderModal({ resumeInvoice: { invoice: invoice() } });

    await userEvent.type(await screen.findByLabelText("Payment preimage (hex)"), "ab".repeat(32));
    await userEvent.click(screen.getByRole("button", { name: /I've paid — confirm/ }));

    await waitFor(() => expect(onPaid).toHaveBeenCalledWith(5));
    expect(mockedPaywall).toHaveBeenCalledWith("/confirm-manual-payment", expect.objectContaining({ method: "POST" }));
  });
});
