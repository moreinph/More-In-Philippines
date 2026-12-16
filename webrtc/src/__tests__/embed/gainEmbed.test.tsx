import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import GainPage from "../../components/Admin/Gain/GainPage";
import api from "../../components/Utils/apiClient";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock("../../components/ProfileSettings/components/ProBonoCodeManager", () => ({
  __esModule: true,
  default: ({ lawyerId }: { lawyerId: number }) => <div>codes for {lawyerId}</div>,
}));

const payment = (id: number, sats: number, status: string) => ({
  payment_id: id, address: "bc1q", amount_received_sats: sats + 100, platform_fee_sats: 100,
  lawyer_amount_sats: sats, paid: true, txid: `tx${id}`,
  status, expired: false, expires_at: "2026-11-01T00:00:00Z",
});

beforeEach(() => {
  (api.get as jest.Mock).mockResolvedValue({ data: { user: { id: 3 } } });
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve([payment(1, 21000, "forwarded"), payment(2, 4500, "confirming")]),
  }) as unknown as typeof fetch;
});

const renderAt = (path: string) => render(<MemoryRouter initialEntries={[path]}><GainPage /></MemoryRouter>);

describe("Gain tab in the embed", () => {
  it("puts the pro bono codes first, then the payments already open in sats", async () => {
    renderAt("/app/admin/gain");
    const codes = await screen.findByText("codes for 3");
    const log = await screen.findByRole("region", { name: "Payment Log" });
    expect(codes.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(log).getByRole("heading", { name: "Payment Log · latest 5" })).toBeInTheDocument();
    expect(await within(log).findByText("21,000 sats")).toBeInTheDocument();
    expect(within(log).getByText("4,500 sats")).toBeInTheDocument();
    expect(within(log).getByText("forwarded")).toBeInTheDocument();
    expect(within(log).getByText("tx1")).toBeInTheDocument();
    expect(within(log).queryByText(/fwd/)).not.toBeInTheDocument();
    expect(screen.queryByText(/total earn/i)).not.toBeInTheDocument();
  });

  it("titles the page as the phone app does, without the website heading", async () => {
    renderAt("/app/admin/gain");
    await screen.findByText("21,000 sats");
    expect(screen.queryByText("Payout & Pro Bono")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Gain" })).toBeInTheDocument();
  });

  it("keeps the payment log collapsed on the normal site", async () => {
    renderAt("/admin/gain");
    await screen.findByText("codes for 3");
    expect(screen.queryByText("21,000 sats")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Payment Log" })).not.toBeInTheDocument();
  });
});
