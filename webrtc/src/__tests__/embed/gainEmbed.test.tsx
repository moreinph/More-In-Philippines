import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import GainPage from "../../components/Admin/Gain/GainPage";
import api from "../../components/Utils/apiClient";
import { useTokenState } from "../../components/States/AuthStates";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock("../../components/ProfileSettings/components/ProBonoCodeManager", () => ({
  __esModule: true,
  default: ({ lawyerId }: { lawyerId: number }) => <div>codes for {lawyerId}</div>,
}));

const payment = (id: number, sats: number, status: string, rail = "onchain") => ({
  key: `p-${id}`, amount_sats: sats, rail, status, txid: `tx${id}`, at: "2026-11-01T00:00:00Z",
});

beforeEach(() => {
  useTokenState.setState({ accessToken: "tok" } as never);
  (api.get as jest.Mock).mockResolvedValue({ data: { user: { id: 3 } } });
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve([payment(1, 21000, "paid"), payment(2, 4500, "pending", "bolt12")]),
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
    expect(within(log).getByText("Paid")).toBeInTheDocument();
    expect(within(log).getByText("Pending")).toBeInTheDocument();
    expect(within(log).getByText("XBTPay")).toBeInTheDocument();
    expect(within(log).getByText("Lightning offer")).toBeInTheDocument();
    expect(within(log).getByText("tx1")).toBeInTheDocument();
    expect(within(log).queryByText(/fwd/)).not.toBeInTheDocument();
    expect(screen.queryByText(/total earn/i)).not.toBeInTheDocument();
  });

  it("reads the lawyer's own payments, signed in (sweep F11)", async () => {
    renderAt("/app/admin/gain");
    await screen.findByText("21,000 sats");
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(String(url)).toMatch(/\/lawyer-payments$/);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok");
  });

  // Sweep F10: money that couldn't book, and static payments that matched no request.
  it("marks a payment owed back and one that matched no booking", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([payment(3, 3000, "refund"), { ...payment(4, 50000, "unmatched"), key: "u-4" }]),
    });
    renderAt("/app/admin/gain");
    const log = await screen.findByRole("region", { name: "Payment Log" });
    expect(await within(log).findByText("Refund owed")).toBeInTheDocument();
    expect(within(log).getByText("Matched no booking")).toBeInTheDocument();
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
