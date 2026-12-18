// Sweep F2: the lawyer's saved static (on-chain) address shows on the Wallet tab.
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import Profile from "../../components/ProfileSettings/Profile";
import api from "../../components/Utils/apiClient";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock("../../components/Utils/NostrUtilsGlobal", () => ({
  __esModule: true,
  convertToHex: jest.fn(() => "deadbeef"),
  fetchMetadata: jest.fn(() => Promise.resolve(null)),
  sanitizeBio: (s: unknown) => String(s ?? ""),
}));
jest.mock("../../components/Utils/VerifiedBadge", () => ({ __esModule: true, default: () => null }));
jest.mock("../../components/ProfileSettings/components/Account", () => ({ __esModule: true, default: () => null }));
jest.mock("../../components/ProfileSettings/components/NostrSettings", () => ({ __esModule: true, default: () => null }));
jest.mock("../../components/ProfileSettings/components/Wallet", () => ({
  __esModule: true,
  default: (p: { onchainAddress?: string }) => <div data-testid="wallet">{p.onchainAddress ?? "(none)"}</div>,
}));
jest.mock("../../components/ProfileSettings/components/AffidavitStatus", () => ({ __esModule: true, default: () => null }));
jest.mock("../../components/ProfileSettings/components/ProfileBadge", () => ({ __esModule: true, default: () => null }));

it("passes the saved on-chain address to the Wallet tab", async () => {
  (api.get as jest.Mock).mockResolvedValue({ data: { user: {
    role: "lawyer", approval_status: "approved", npub: "npub1test", onchain_address: "bcrt1qsaved0address",
  } } });
  render(<MemoryRouter initialEntries={["/profile"]}><Profile /></MemoryRouter>);
  fireEvent.click(screen.getByRole("tab", { name: "Wallet" }));
  expect(await screen.findByText("bcrt1qsaved0address")).toBeInTheDocument();
});
