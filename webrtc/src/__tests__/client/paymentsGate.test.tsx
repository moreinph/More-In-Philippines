/**
 * PAYMENT_GATE — what a client is offered while paid booking is withheld.
 *
 * The gate has to hold in two directions: no paid route is reachable when it is off, and
 * nothing is left hidden when it is switched back on. The second half is what stops the gate
 * quietly outliving its removal.
 */
import { render, screen } from "@testing-library/react";

import PaymentModal from "../../components/Client/Calendar/PaymentModal";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiError: jest.fn(() => "error"),
  extractApiErrorCode: jest.fn(() => undefined),
}));

jest.mock("../../components/Utils/AlertContext", () => ({
  __esModule: true,
  showAlert: jest.fn(),
  showConfirm: jest.fn(),
}));

// `var`, not `const`: jest hoists the factory above the imports, so anything it closes over
// must already be initialised when PaymentModal loads. The getter keeps the flag mutable
// per-test; a plain value would be frozen at that same moment. Strings are inlined for the
// same reason.
var mockPaymentsEnabled = false; // eslint-disable-line no-var
jest.mock("../../components/Client/Calendar/paymentsGate", () => ({
  __esModule: true,
  get PAYMENTS_ENABLED() {
    return mockPaymentsEnabled;
  },
  PAYMENTS_DISABLED_TITLE: "Payment is being worked on",
  PAYMENTS_DISABLED_BODY: "ask your lawyer for one.",
  NO_BOOKING_ROUTE_BODY: "not currently issuing pro bono codes",
}));

const DISABLED_TITLE = "Payment is being worked on";
const NO_ROUTE_BODY = "not currently issuing pro bono codes";

const props = {
  isOpen: true,
  onClose: jest.fn(),
  lawyerId: "7",
  selectedDate: new Date("2026-10-01T09:00:00Z"),
  timeSlotDisplay: "9:00 AM – 9:50 AM",
  slotStartTime: new Date("2026-10-01T09:00:00Z"),
  slotEndTime: new Date("2026-10-01T09:50:00Z"),
};

const renderModal = (over: Record<string, unknown> = {}) =>
  render(<PaymentModal {...props} {...over} />);

describe("paid booking while the payment layer is withheld", () => {
  afterEach(() => {
    mockPaymentsEnabled = false;
    jest.clearAllMocks();
  });

  describe("with payments off", () => {
    it("offers no Bitcoin route", () => {
      renderModal({ lawyerBadged: true });
      expect(screen.queryByText(/Pay in Bitcoin \(XBT\)/i)).not.toBeInTheDocument();
    });

    it("says the payment layer is being worked on rather than just failing", () => {
      // A bare "unavailable" leaves someone who came to book with nowhere to go.
      renderModal({ lawyerBadged: false });
      expect(screen.getByText(DISABLED_TITLE)).toBeInTheDocument();
    });

    it("points an unbadged lawyer's client elsewhere instead of at a dead end", () => {
      // The edge case the gate creates: the pro bono card only renders for a badged lawyer,
      // so without this the dialog would offer literally nothing.
      renderModal({ lawyerBadged: false });
      expect(screen.getByText(new RegExp(NO_ROUTE_BODY, "i"))).toBeInTheDocument();
    });
  });

  describe("with payments back on", () => {
    it("restores the Bitcoin route", () => {
      // Guards the removal path: flipping the flag must be enough, with nothing else to undo.
      mockPaymentsEnabled = true;
      renderModal({ lawyerBadged: true });
      expect(screen.getByText(/Pay in Bitcoin \(XBT\)/i)).toBeInTheDocument();
    });

    it("shows no withheld-payment notice", () => {
      mockPaymentsEnabled = true;
      renderModal({ lawyerBadged: true });
      expect(screen.queryByText(DISABLED_TITLE)).not.toBeInTheDocument();
    });
  });
});
