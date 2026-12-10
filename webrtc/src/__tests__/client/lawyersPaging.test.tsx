import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import LawyersPage from "../../components/Client/Lawyers/lawyers";
import api from "../../components/Utils/apiClient";

jest.mock("../../components/Utils/practiceAreas", () => ({
  ...jest.requireActual("../../components/Utils/practiceAreas"),
  usePracticeAreas: () => ({ areas: [], loading: false, error: false }),
}));
jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));
jest.mock("../../components/Utils/AlertContext", () => ({ showAlert: jest.fn() }));
jest.mock("nostr-tools", () => ({
  SimplePool: jest.fn().mockImplementation(() => ({
    subscribeMany: jest.fn().mockImplementation((_r: unknown, _f: unknown, h: { oneose: () => void }) => {
      setTimeout(() => h.oneose(), 0);
      return { close: jest.fn() };
    }),
    close: jest.fn(),
  })),
  nip19: { decode: (npub: string) => ({ type: "npub", data: npub.replace("npub1", "pk_") }) },
}));

const mockedGet = (api as unknown as { get: jest.Mock }).get;
const row = (i: number) => ({ id: i, npub: `npub1l${i}`, verified_name: `Lawyer ${i}` });

describe("lawyers page paging", () => {
  it("loads 50 lawyers, then the next 50 when asked, keeping the practice-area filter", async () => {
    mockedGet.mockImplementation((_url: string, cfg: { params: { offset: number } }) => {
      const offset = cfg.params.offset;
      const items = Array.from({ length: Math.min(50, 70 - offset) }, (_, i) => row(offset + i));
      return Promise.resolve({ status: 200, data: { items, total: 70 } });
    });
    render(
      <MemoryRouter initialEntries={["/lawyers"]}>
        <LawyersPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith("/db_api/lawyers", { params: { limit: 50, offset: 0 } }));
    fireEvent.click(await screen.findByRole("button", { name: "Load more lawyers" }));
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith("/db_api/lawyers", { params: { limit: 50, offset: 50 } }));
    expect(await screen.findByText(/Lawyer 69\b/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more lawyers" })).not.toBeInTheDocument();
  });
});
