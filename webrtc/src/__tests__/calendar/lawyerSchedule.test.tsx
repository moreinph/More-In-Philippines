import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@mui/material/styles";

import LawyerCalendar from "../../components/Admin/Calendar/LawyerCalendar";
import { fetchNostrCalendarEvents, type CalendarEvent } from "../../components/Admin/Calendar/NostrCalendar";
import {
  addDays,
  dayTitle,
  fullDayLabel,
  startOfWeek,
  weekTitle,
} from "../../components/Admin/Calendar/scheduleWeek";
import api from "../../components/Utils/apiClient";
import { fetchMetadata } from "../../components/Utils/NostrUtilsGlobal";
import { buildTheme } from "../../theme";

jest.mock("../../components/Utils/apiClient", () => {
  const actual = jest.requireActual("../../components/Utils/apiClient");
  return {
    __esModule: true,
    default: { get: jest.fn(), post: jest.fn(), patch: jest.fn() },
    extractApiError: actual.extractApiError,
    extractApiErrorCode: actual.extractApiErrorCode,
  };
});

jest.mock("../../components/Utils/AlertContext", () => ({
  __esModule: true,
  showAlert: jest.fn(),
  showConfirm: jest.fn(() => Promise.resolve(true)),
}));

jest.mock("../../components/Utils/AuthContext", () => ({
  ...jest.requireActual("../../components/Utils/AuthContext"),
  getNamespacedAccountInfo: jest.fn(() => ({ pubkey: "ab".repeat(32) })),
}));

jest.mock("../../components/Utils/NostrUtilsGlobal", () => ({
  __esModule: true,
  convertToHex: jest.fn((npub: string) => npub),
  fetchMetadata: jest.fn(),
}));

jest.mock("../../components/Admin/Calendar/NostrCalendar", () => ({
  __esModule: true,
  fetchNostrCalendarEvents: jest.fn(),
  publishCalendarEvent: jest.fn(() => Promise.resolve()),
}));

const mockHolidayHook = { holidays: [], onVisibleRangeChange: jest.fn() };
jest.mock("../../components/Calendar/useHolidays", () => ({
  __esModule: true,
  useHolidays: () => mockHolidayHook,
}));

const mockedApi = api as unknown as { get: jest.Mock; post: jest.Mock; patch: jest.Mock };
const mockedNostr = fetchNostrCalendarEvents as jest.Mock;
const mockedMetadata = fetchMetadata as jest.Mock;

// Fixtures sit on today's date at fixed hours, so the week in view always holds them.
const now = new Date();
const at = (dayOffset: number, h: number, m = 0) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, m).toISOString();

const SLOTS = [
  { id: 1, client_id: 7, start_time: at(0, 9), end_time: at(0, 10), status: "booked", reason: null, event_type: null, title: null, description: null },
  { id: 2, client_id: 8, start_time: at(0, 14), end_time: at(0, 15), status: "booked", reason: null, event_type: null, title: null, description: null },
  { id: 3, client_id: null, start_time: at(0, 11), end_time: at(0, 12), status: "unavailable", reason: "Personal time off", event_type: "unavailable", title: "Hearing, Pasig RTC", description: null },
];
const BOOKINGS = [
  { id: 1, client_npub: "npub1maria", attorney_confirmed: true },
  { id: 2, client_npub: "npub1ramon", attorney_confirmed: false },
];
const NAMES: Record<string, string> = { npub1maria: "Maria Santos", npub1ramon: "Ramon Bautista" };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** setupTests.ts stubs `matchMedia` (writable, never matching); a phone makes every query match. */
function setPhone(on: boolean) {
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: on, media: query, onchange: null,
    addListener: jest.fn(), removeListener: jest.fn(),
    addEventListener: jest.fn(), removeEventListener: jest.fn(), dispatchEvent: jest.fn(),
  }));
}

const renderPage = () =>
  render(
    <ThemeProvider theme={buildTheme("dark")}>
      <MemoryRouter>
        <LawyerCalendar />
      </MemoryRouter>
    </ThemeProvider>,
  );

const renderInApp = () =>
  render(
    <ThemeProvider theme={buildTheme("dark")}>
      <MemoryRouter initialEntries={["/app/admin/calendar"]}>
        <LawyerCalendar />
      </MemoryRouter>
    </ThemeProvider>,
  );

const selectedPanel = () => screen.getByRole("region", { name: "Selected" });

describe("Schedule tab: week planner", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    setPhone(false);
    mockedApi.get.mockImplementation((url: string) => {
      if (url === "/db_api/lawyer_unavailable_slots") return Promise.resolve({ data: SLOTS });
      if (url === "/db_api/lawyer_bookings") return Promise.resolve({ data: BOOKINGS });
      return Promise.resolve({ data: [] });
    });
    mockedApi.post.mockResolvedValue({ data: {} });
    mockedNostr.mockResolvedValue([] as CalendarEvent[]);
    mockedMetadata.mockImplementation((hex: string) => Promise.resolve({ display_name: NAMES[hex] }));
  });

  it("shows the week as soon as our server answers, while Nostr notes are still syncing", async () => {
    const nostr = deferred<CalendarEvent[]>();
    mockedNostr.mockReturnValue(nostr.promise);
    renderPage();

    expect(await screen.findByRole("button", { name: /Maria Santos, Booked/ })).toBeInTheDocument();
    expect(screen.queryByText(/Loading calendar/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Syncing notes from Nostr");

    nostr.resolve([]);
    await waitFor(() => expect(screen.queryByText(/Syncing notes from Nostr/)).toBeNull());
  });

  it("names a booked consultation by the client instead of just saying Booked", async () => {
    renderPage();
    const block = await screen.findByRole("button", { name: /Maria Santos, Booked/ });
    expect(block).toHaveTextContent("Maria Santos");
  });

  // A paid booking is final: one not yet confirmed is waiting on the network, not on the lawyer.
  it("shows an unconfirmed booking as Booked, with Details and no Verify", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /Ramon Bautista, Booked/ }));

    const panel = selectedPanel();
    expect(within(panel).getByRole("button", { name: "Details" })).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Verify" })).toBeNull();
    expect(within(panel).queryByText("To verify")).toBeNull();
  });

  it("offers Edit and Delete only on your own blocks", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /Maria Santos, Booked/ }));
    expect(within(selectedPanel()).getByRole("button", { name: "Details" })).toBeInTheDocument();
    expect(within(selectedPanel()).queryByRole("button", { name: "Edit" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Hearing, Pasig RTC, Unavailable/ }));
    expect(within(selectedPanel()).getByRole("button", { name: "Edit" })).toBeInTheDocument();
    fireEvent.click(within(selectedPanel()).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Cancel Unavailable Slot")).toBeInTheDocument();
  });

  // Synced from the lawyer's connected calendar: that calendar owns it, so nothing here may
  // move or delete it, and its negative id names no row the edit endpoints could change.
  it("shows a time from a connected calendar with its title, and offers no Edit or Delete", async () => {
    const synced = {
      id: -7, client_id: null, start_time: at(0, 16), end_time: at(0, 17), status: "unavailable",
      reason: null, event_type: "external", title: "Office calendar", description: null,
    };
    mockedApi.get.mockImplementation((url: string) => {
      if (url === "/db_api/lawyer_unavailable_slots") return Promise.resolve({ data: [...SLOTS, synced] });
      if (url === "/db_api/lawyer_bookings") return Promise.resolve({ data: BOOKINGS });
      return Promise.resolve({ data: [] });
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /Office calendar, Unavailable/ }));

    const panel = selectedPanel();
    expect(within(panel).getByText(/From your connected calendar/)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(panel).queryByText(/Drag it/)).toBeNull();
    expect(mockedApi.patch).not.toHaveBeenCalled();
  });

  it("opens a window to connect a calendar, and redraws the schedule once one is added", async () => {
    let calendars: unknown[] = [];
    const created = {
      id: 5, label: "Calendar", host: "cal.example.com", timezone: "Asia/Manila", detail: "busy",
      enabled: true, last_attempt_at: null, last_ok_at: null, last_error: null, created_at: at(0, 8),
    };
    mockedApi.get.mockImplementation((url: string) => {
      if (url === "/db_api/lawyer_unavailable_slots") return Promise.resolve({ data: SLOTS });
      if (url === "/db_api/lawyer_bookings") return Promise.resolve({ data: BOOKINGS });
      if (url === "/api/calendar_sources") return Promise.resolve({ data: calendars });
      return Promise.resolve({ data: [] });
    });
    mockedApi.post.mockImplementation((url: string) => {
      if (url === "/api/calendar_sources") {
        calendars = [created];
        return Promise.resolve({ data: created });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Add calendar" }));

    const dialog = await screen.findByRole("dialog", { name: /Connected calendars/ });
    expect(await within(dialog).findByText(/No calendars connected yet/)).toBeInTheDocument();
    const slotLoads = () =>
      mockedApi.get.mock.calls.filter(([u]) => u === "/db_api/lawyer_unavailable_slots").length;
    const before = slotLoads();

    fireEvent.change(within(dialog).getByLabelText(/Calendar link/), { target: { value: "https://cal.example.com/a.ics" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect calendar" }));

    await waitFor(() => expect(slotLoads()).toBe(before + 1));
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Connected calendars/ })).toBeNull());
  });

  it("counts the week's bookings and blocked hours in the tiles", async () => {
    renderPage();
    await screen.findByRole("button", { name: /Ramon Bautista, Booked/ });
    expect(screen.getByRole("group", { name: "This week" })).toHaveTextContent(/Booked\s*2/);
    expect(screen.getByRole("group", { name: "This week" })).not.toHaveTextContent(/To verify/);
    expect(screen.getByRole("group", { name: "This week" })).toHaveTextContent(/Blocked\s*1/);
  });

  it("moves a week at a time and keeps the old month grid under Month", async () => {
    renderPage();
    await screen.findByRole("button", { name: /Maria Santos, Booked/ });
    const thisWeek = startOfWeek(now);
    expect(screen.getByRole("heading", { name: weekTitle(thisWeek) })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Month" }));
    expect(
      screen.getByText(now.toLocaleDateString(undefined, { month: "long", year: "numeric" })),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Week" }));
    fireEvent.click(screen.getByRole("button", { name: "Next week" }));
    expect(screen.getByRole("heading", { name: weekTitle(addDays(thisWeek, 7)) })).toBeInTheDocument();
  });

  it("inside the app, says the week's counts in one line instead of tiles", async () => {
    setPhone(true);
    renderInApp();
    await screen.findByRole("button", { name: /Ramon Bautista, Booked/ });
    expect(screen.queryByRole("group", { name: "This week" })).toBeNull();
    expect(screen.getByTestId("count-line")).toHaveTextContent(/2 booked · .+ blocked/);
    expect(screen.getByTestId("count-line")).not.toHaveTextContent(/to verify/);
  });

  it("opens on one day on a phone, and the date cards change the day", async () => {
    setPhone(true);
    renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: dayTitle(now) })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Day" })).toHaveAttribute("aria-pressed", "true");

    const tomorrow = addDays(now, 1);
    fireEvent.click(within(screen.getByRole("group", { name: "Days" })).getByRole("button", { name: fullDayLabel(tomorrow) }));
    expect(screen.getByRole("heading", { level: 1, name: dayTitle(tomorrow) })).toBeInTheDocument();
  });
});
