import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import LawyersPage from "../../components/Client/Lawyers/lawyers";
import api from "../../components/Utils/apiClient";
import { METRO_MANILA_LAWYERS } from "../../test/fixtures/metroManila";

const mockNavigate = jest.fn();
jest.mock("react-router-dom", () => ({
  ...jest.requireActual("react-router-dom"),
  useNavigate: () => mockNavigate,
}));

jest.mock("../../components/Utils/practiceAreas", () => ({
  ...jest.requireActual("../../components/Utils/practiceAreas"),
  usePracticeAreas: () => ({ areas: [], loading: false, error: false }),
}));

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

jest.mock("../../components/Routes/EmbedSheetView", () => ({
  __esModule: true,
  default: ({ to, state }: { to: string; state: { lawyer: { name: string } } }) => <div>sheet:{state.lawyer.name}@{to}</div>,
}));

let handlers: { onevent: (e: object) => void; oneose: () => void } | null = null;
jest.mock("nostr-tools", () => ({
  SimplePool: jest.fn().mockImplementation(() => ({
    subscribeMany: jest.fn().mockImplementation((_r: unknown, _f: unknown, h: typeof handlers) => {
      handlers = h;
      return { close: jest.fn() };
    }),
    close: jest.fn(),
  })),
  nip19: { decode: (npub: string) => ({ type: "npub", data: npub.replace("npub1", "pk_") }) },
}));

const lawyer = METRO_MANILA_LAWYERS[0];

async function renderAt(path: string) {
  (api as unknown as { get: jest.Mock }).get.mockResolvedValue({ status: 200, data: { items: [{ id: Number(lawyer.id), npub: lawyer.npub }], total: 1 } });
  render(
    <MemoryRouter initialEntries={[path]}>
      <LawyersPage />
    </MemoryRouter>,
  );
  await screen.findByText(/lawyers? available|available/i).catch(() => undefined);
  await act(async () => {
    handlers!.onevent({
      pubkey: lawyer.pubkey,
      content: JSON.stringify({ displayName: lawyer.name }),
      kind: 0, id: "e1", created_at: 0, tags: [], sig: "",
    });
    handlers!.oneose();
  });
}

beforeEach(() => {
  mockNavigate.mockReset();
  handlers = null;
});

describe("lawyers page booking", () => {
  it("opens the booking sheet over the list under /app", async () => {
    await renderAt("/app/lawyers");
    expect(await screen.findByText("1 lawyer available")).toBeInTheDocument();
    fireEvent.click((await screen.findAllByRole("button", { name: /Request consult with/ }))[0]);
    expect(await screen.findByText(`sheet:${lawyer.name}@/app/lawyers/${lawyer.id}/bookings`)).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("still navigates to the booking page on the normal site", async () => {
    await renderAt("/lawyers");
    fireEvent.click((await screen.findAllByRole("button", { name: /Book appointment with/ }))[0]);
    expect(screen.queryByText(/^sheet:/)).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/\/bookings$/), expect.anything());
  });

  it("moves the location filter into a sheet under /app", async () => {
    await renderAt("/app/lawyers");
    expect(await screen.findByText("1 lawyer available")).toBeInTheDocument();
    expect(screen.queryByText(/Filter by location/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Location" }));
    expect(await screen.findByRole("dialog", { name: "Filter by location" })).toBeInTheDocument();
    expect(screen.getByLabelText("Country")).toBeInTheDocument();
  });

  it("keeps the location filter inline on the normal site", async () => {
    await renderAt("/lawyers");
    expect(await screen.findByText(/Filter by Location/i)).toBeInTheDocument();
  });
});
