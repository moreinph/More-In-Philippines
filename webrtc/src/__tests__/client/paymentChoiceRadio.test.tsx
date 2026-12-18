/**
 * The desktop "Pro Bono Code / Pay in Bitcoin (XBT)" step: radio cards like the Bitcoin
 * method step after it, where a click selects and Continue advances. A card starts selected
 * only when it is the one route the client can take, so pro bono is never picked for them.
 * Continue stays on screen, greyed out until something is chosen, and Bitcoin is greyed out
 * when the lawyer has set up no way to be paid.
 */
import { screen, waitFor, fireEvent } from "@testing-library/react";

import { json, renderModal } from "../../test/xbtpayTestKit";

const mockPaywallFetch = jest.fn();
jest.mock("../../components/Utils/paywallClient", () => ({
  __esModule: true,
  paywallFetch: (...a: unknown[]) => mockPaywallFetch(...a),
}));

const mockApiGet = jest.fn();
jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: {
    get: (...a: unknown[]) => mockApiGet(...a),
    post: jest.fn(() => Promise.resolve({ data: {} })),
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

const proBono = () => screen.findByRole("radio", { name: /Pro Bono Code/i });
const bitcoin = () => screen.findByRole("radio", { name: /Pay in Bitcoin \(XBT\)/i });
const continueButton = () => screen.queryByRole("button", { name: "Continue" });

function loggedIn(yes: boolean) {
  mockApiGet.mockImplementation(() => Promise.resolve({ data: yes ? { user: { id: 42 } } : {} }));
}

beforeEach(() => {
  jest.clearAllMocks();
  loggedIn(true);
  mockPaywallFetch.mockImplementation((url: string) =>
    url.startsWith("/onchain-options/") ? json({ xbtpay: true, static: true }) : json({}),
  );
});

describe("payment choice step", () => {
  it("shows both routes as radios with none selected for a badged lawyer", async () => {
    renderModal({ lawyerBadged: true });
    await waitFor(async () => expect(await proBono()).toBeEnabled());
    expect(await proBono()).not.toBeChecked();
    expect(await bitcoin()).not.toBeChecked();
    expect(continueButton()).toBeDisabled();
  });

  it("clicking a card selects it without leaving the step", async () => {
    renderModal({ lawyerBadged: true });
    fireEvent.click(await bitcoin());
    expect(await bitcoin()).toBeChecked();
    expect(screen.queryByText("How do you want to pay?")).not.toBeInTheDocument();
  });

  it("Continue on Bitcoin opens the Bitcoin method step", async () => {
    renderModal({ lawyerBadged: true });
    fireEvent.click(await bitcoin());
    fireEvent.click(continueButton()!);
    expect(await screen.findByText("How do you want to pay?")).toBeInTheDocument();
  });

  it("Continue on Pro Bono Code opens code entry", async () => {
    renderModal({ lawyerBadged: true });
    await waitFor(async () => expect(await proBono()).toBeEnabled());
    fireEvent.click(await proBono());
    fireEvent.click(continueButton()!);
    expect(await screen.findByLabelText(/Pro Bono Code/i)).toBeInTheDocument();
  });

  it("preselects Bitcoin when it is the only route", async () => {
    renderModal({ lawyerBadged: false });
    expect(await bitcoin()).toBeChecked();
    expect(screen.queryByRole("radio", { name: /Pro Bono Code/i })).not.toBeInTheDocument();
    expect(continueButton()).toBeEnabled();
  });

  it("greys out Bitcoin when the lawyer has set up no way to be paid", async () => {
    mockPaywallFetch.mockImplementation((url: string) =>
      url.startsWith("/onchain-options/") ? json({ xbtpay: false, static: false }) : json({}),
    );
    renderModal({ lawyerBadged: true });
    await waitFor(async () => expect(await bitcoin()).toBeDisabled());
    const warning = screen.getByText("This lawyer hasn't set up Bitcoin payments yet.");
    // Outside the greyed-out card, so it isn't faded with it.
    expect((await bitcoin()).closest("label")).not.toContainElement(warning);
    expect(warning.closest('[role="status"]')).not.toBeNull();
    expect(screen.getByText("Pay in Bitcoin (XBT)")).toHaveStyle({ textDecoration: "line-through" });
    expect(screen.getByText("Self-hosted, no middleman")).toHaveStyle({ textDecoration: "line-through" });
    fireEvent.click(await bitcoin());
    expect(await bitcoin()).not.toBeChecked();
    // Pro bono is then the only route left, so it is chosen, as when Bitcoin is off.
    expect(await proBono()).toBeChecked();
  });

  it("keeps Bitcoin open when the lawyer has only a Lightning offer", async () => {
    mockPaywallFetch.mockImplementation((url: string) =>
      url.startsWith("/onchain-options/") ? json({ xbtpay: false, static: false, bolt12: true }) : json({}),
    );
    renderModal({ lawyerBadged: true });
    await waitFor(() => expect(mockPaywallFetch).toHaveBeenCalledWith("/onchain-options/7"));
    expect(screen.getByRole("radio", { name: /Pay in Bitcoin \(XBT\)/i })).toBeEnabled();
  });

  it("disables pro bono when logged out and preselects Bitcoin", async () => {
    loggedIn(false);
    renderModal({ lawyerBadged: true });
    expect(await proBono()).toBeDisabled();
    expect(screen.getByText("Log in to use a pro bono code.")).toBeInTheDocument();
    // Greyed out but not crossed out: logging in makes it available.
    expect(screen.getByText("Pro Bono Code")).not.toHaveStyle({ textDecoration: "line-through" });
    expect(await bitcoin()).toBeChecked();
    expect(screen.getByText("Pay in Bitcoin (XBT)")).not.toHaveStyle({ textDecoration: "line-through" });
    expect(continueButton()).toBeInTheDocument();
  });
});

// Sweep C1: the cover card no longer promises a hosted BTCPay checkout.
it("describes paying in Bitcoin without a hosted checkout", async () => {
  renderModal({ lawyerBadged: true });
  await bitcoin();
  expect(screen.getByText("Straight to the lawyer: Lightning offer, XBTPay or their own XBT address.")).toBeInTheDocument();
  expect(screen.queryByText(/BTC Pay Server|hosted checkout/)).not.toBeInTheDocument();
});
