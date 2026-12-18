import { act, render, renderHook, screen, waitFor, cleanup, fireEvent, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { ThemeProvider, getContrastRatio } from "@mui/material/styles";

// AppCalendar pulls in @event-calendar/core (Svelte ESM, unparseable under Jest — see
// AppCalendar.test.tsx). AdminCalendar doesn't need real calendar-library behavior here: it
// only needs to know what AppCalendar was asked to render (events/resources) and to be able to
// simulate a click by invoking the captured onEventClick/onSelectSlot callbacks directly.
// `import type` is required: a value import of AppCalendar would pull in the ESM this mock
// exists to avoid.
import type { AppCalendarProps } from "../../components/Calendar/AppCalendar";

let lastAppCalendarProps: AppCalendarProps | null = null;
jest.mock("../../components/Calendar/AppCalendar", () => ({
  __esModule: true,
  default: (props: AppCalendarProps) => {
    lastAppCalendarProps = props;
    return <div data-testid="app-calendar" />;
  },
}));

/** The captured props, asserting they exist — `waitFor` above each read doesn't narrow. */
function props(): AppCalendarProps {
  if (!lastAppCalendarProps) throw new Error("AppCalendar has not rendered");
  return lastAppCalendarProps;
}

/** The captured click handler. Optional on the props type, but every pane passes one. */
function onEventClick(): NonNullable<AppCalendarProps["onEventClick"]> {
  const handler = props().onEventClick;
  if (!handler) throw new Error("AppCalendar was rendered without onEventClick");
  return handler;
}

jest.mock("../../components/Calendar/useHolidays", () => ({
  __esModule: true,
  useHolidays: () => ({ holidays: [], onVisibleRangeChange: jest.fn() }),
}));

const mockFetchAdminCalendarEvents = jest.fn();
const mockCreateOwnEvent = jest.fn();
const mockAssignTask = jest.fn();
const mockUpdateAdminCalendarEvent = jest.fn();
const mockDeleteAdminCalendarEvent = jest.fn();
const mockUpdateTaskStatus = jest.fn();
const mockFetchExternalBlocks = jest.fn();
jest.mock("../../components/Admin/Calendar/adminCalendarApi", () => ({
  __esModule: true,
  fetchExternalBlocks: (...args: unknown[]) => mockFetchExternalBlocks(...args) ?? Promise.resolve([]),
  fetchAdminCalendarEvents: (...args: unknown[]) => mockFetchAdminCalendarEvents(...args),
  createOwnEvent: (...args: unknown[]) => mockCreateOwnEvent(...args),
  assignTask: (...args: unknown[]) => mockAssignTask(...args),
  updateAdminCalendarEvent: (...args: unknown[]) => mockUpdateAdminCalendarEvent(...args),
  deleteAdminCalendarEvent: (...args: unknown[]) => mockDeleteAdminCalendarEvent(...args),
  updateTaskStatus: (...args: unknown[]) => mockUpdateTaskStatus(...args),
}));

// The dialog's own behaviour is tested with it; here only that My Calendar opens it with the
// staff wording and redraws when it reports a change.
jest.mock("../../components/Admin/Calendar/ConnectedCalendarsDialog", () => ({
  __esModule: true,
  default: ({ open, audience, onChange }: { open: boolean; audience?: string; onChange: () => void }) =>
    open ? (
      <div data-testid="calendars-dialog" data-audience={audience}>
        <button onClick={onChange}>a calendar synced</button>
      </div>
    ) : null,
}));

const mockFetchParalegalResources = jest.fn();
jest.mock("../../components/Admin/Calendar/paralegalResources", () => ({
  __esModule: true,
  fetchParalegalResources: (...args: unknown[]) => mockFetchParalegalResources(...args),
}));

const mockFetchLawyerResources = jest.fn();
jest.mock("../../components/Admin/Calendar/lawyerResources", () => ({
  __esModule: true,
  fetchLawyerResources: (...args: unknown[]) => mockFetchLawyerResources(...args),
}));

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: [] })) },
  extractApiError: () => "error",
}));

let activeRole: "super_admin" | "paralegal" = "super_admin";
let currentUserId: number | null = 1;
jest.mock("../../components/Utils/AuthContext", () => ({
  __esModule: true,
  getActiveAuthContext: () => activeRole,
  getCurrentUserId: () => currentUserId,
}));

jest.mock("../../components/States/AuthStates", () => ({
  __esModule: true,
  useTokenState: (selector: (state: { accessToken: string | null }) => unknown) =>
    selector({ accessToken: "fake-token" }),
}));

import AdminCalendar, { useEventPalette } from "../../components/Admin/Calendar/AdminCalendar";
import api from "../../components/Utils/apiClient";
import { darkTheme, lightTheme } from "../../theme";
import type { AdminCalendarEventResponse } from "../../components/Admin/Calendar/adminCalendarApi";

function makeEvent(overrides: Partial<AdminCalendarEventResponse>): AdminCalendarEventResponse {
  return {
    id: 1,
    owner_user_id: 2,
    assignee_user_id: null,
    created_by_user_id: 2,
    start_time: "2026-04-01T09:00:00Z",
    end_time: "2026-04-01T10:00:00Z",
    status: "active",
    event_type: "note",
    task_status: null,
    title: "Some event",
    description: null,
    reason: null,
    ...overrides,
  };
}

/** Desktop `matchMedia`, matching setupTests' global stub. */
const desktopMatchMedia = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: jest.fn(),
  removeListener: jest.fn(),
  addEventListener: jest.fn(),
  removeEventListener: jest.fn(),
  dispatchEvent: jest.fn(),
});

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
  // `clearAllMocks` clears calls, NOT implementations, so the mobile test's `matches: true`
  // would otherwise leak into every test after it and quietly put them on the phone layout.
  (window.matchMedia as unknown as jest.Mock).mockImplementation(desktopMatchMedia);
  lastAppCalendarProps = null;
});

describe("AdminCalendar", () => {
  it("paralegal sees only their own calendar, no resource toggle, restricted to day/week/month views", async () => {
    activeRole = "paralegal";
    currentUserId = 2;
    mockFetchAdminCalendarEvents.mockResolvedValue([]);

    render(<AdminCalendar />);

    expect(screen.getByText("My calendar")).toBeInTheDocument();
    // With a single scope there is no scope row at all, so neither other roster is offered.
    expect(screen.queryByText("Paralegal")).not.toBeInTheDocument();
    expect(screen.queryByText("Lawyer")).not.toBeInTheDocument();

    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenCalledWith("own", expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) })));
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
    expect(props().resources).toBeUndefined();
    // The shell owns the view control now, so the offered set is the segmented control,
    // not `availableViews`. Every scope offers the same three.
    expect(screen.getByText("Monthly")).toBeInTheDocument();
    expect(screen.getByText("Weekly")).toBeInTheDocument();
    expect(screen.getByText("Daily")).toBeInTheDocument();
    // Gantt, Timeline and Resource were removed outright — none matched the brief. Assert
    // they are gone everywhere, not merely withheld from this scope.
    expect(screen.queryByText("Gantt")).not.toBeInTheDocument();
    expect(screen.queryByText("Timeline")).not.toBeInTheDocument();
    expect(screen.queryByText("Resource")).not.toBeInTheDocument();
  });

  // Regression test for the six-row month overflow. The stage is a fixed 544px box, but the
  // library's month rows are `auto` by default, so a month spilling into a sixth week (e.g.
  // March 2026) rendered taller than the stage and pushed out of the panel. Every scope pane
  // must ask the calendar to fit that box, since Monthly is the only view that reaches the
  // library at all — Weekly and Daily are our own components.
  it.each([
    ["mine", null],
    ["paralegals", "Paralegal"],
    ["lawyers", "Lawyer"],
  ] as const)("month grid in the %s scope is told to fit the fixed stage", async (_scope, scopeChip) => {
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchAdminCalendarEvents.mockResolvedValue([]);
    mockFetchParalegalResources.mockResolvedValue([{ id: "2", title: "npub1parale..." }]);
    mockFetchLawyerResources.mockResolvedValue([{ id: "3", title: "npub1lawyer..." }]);

    render(<AdminCalendar />);
    if (scopeChip) fireEvent.click(screen.getByText(scopeChip));

    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
    expect(props().initialView).toBe("dayGridMonth");
    expect(props().height).toBe("100%");
    // Without this the rows stay `auto` and a definite height alone would just clip them.
    expect(props().dayMaxEvents).toBe(true);
  });

  it("host sees the three-way segmented control and defaults to their own calendar", async () => {
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchAdminCalendarEvents.mockResolvedValue([]);

    render(<AdminCalendar />);

    expect(screen.getByText("Admin calendar")).toBeInTheDocument();
    expect(screen.getByText("My Calendar")).toBeInTheDocument();
    expect(screen.getByText("Paralegal")).toBeInTheDocument();
    expect(screen.getByText("Lawyer")).toBeInTheDocument();

    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenCalledWith("own", expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) })));
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
  });

  it("host's Paralegals view fetches paralegal resources and all-scope events with resource views offered", async () => {
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchParalegalResources.mockResolvedValue([{ id: "2", title: "npub1parale..." }]);
    mockFetchAdminCalendarEvents.mockResolvedValue([]);

    const { getByText } = render(<AdminCalendar />);
    fireEvent.click(getByText("Paralegal"));

    // Wait for the post-fetch re-render (mount of the mocked AppCalendar), not just the fetch
    // call itself — the fetch resolves a tick before React commits the resulting state update.
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
    expect(mockFetchAdminCalendarEvents).toHaveBeenCalledWith("all", expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) }));
    expect(mockFetchParalegalResources).toHaveBeenCalled();
    expect(props().resources).toEqual([{ id: "2", title: "npub1parale..." }]);
    // The shell owns the view control, so the calendar itself offers no view buttons
    // (`availableViews: []` empties the toolbar's end segment). This scope still fetches
    // its roster — the names now ride in event titles, since the lanes that carried them
    // are gone.
    expect(props().availableViews).toEqual([]);
    expect(screen.queryByText("Resource")).not.toBeInTheDocument();
    expect(props().initialView).toBe("dayGridMonth");

    fireEvent.click(screen.getByText("Weekly"));
    // Weekly is one of ours, so the library calendar unmounts entirely.
    await waitFor(() => expect(screen.getByText("Today")).toBeInTheDocument());
  });

  it("host viewing a paralegal's own personal event in the Paralegals view gets no edit/delete affordance", async () => {
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchParalegalResources.mockResolvedValue([{ id: "2", title: "npub1parale..." }]);
    const personalEvent = makeEvent({ id: 10, owner_user_id: 2, created_by_user_id: 2, event_type: "note" });
    mockFetchAdminCalendarEvents.mockResolvedValue([personalEvent]);

    const { getByText } = render(<AdminCalendar />);
    fireEvent.click(getByText("Paralegal"));
    // Wait for the post-fetch re-render (mount of the mocked AppCalendar), not just the fetch
    // call itself — the fetch resolves a tick before React commits the resulting state update.
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
    expect(mockFetchAdminCalendarEvents).toHaveBeenCalledWith("all", expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) }));

    onEventClick()({
      eventId: "event-10",
      title: "Personal Event",
      start: new Date("2026-04-01T09:00:00Z"),
      end: new Date("2026-04-01T10:00:00Z"),
      extendedProps: { raw: personalEvent },
    });

    expect(await screen.findByText("Personal Event")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /edit/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /delete/i })).not.toBeInTheDocument();
  });

  it("host viewing a task they created in the Paralegals view gets edit/delete affordance", async () => {
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchParalegalResources.mockResolvedValue([{ id: "2", title: "npub1parale..." }]);
    const task = makeEvent({
      id: 11,
      owner_user_id: 2,
      assignee_user_id: 2,
      created_by_user_id: 1,
      event_type: "task",
      task_status: "pending",
      title: "Assigned Task",
    });
    mockFetchAdminCalendarEvents.mockResolvedValue([task]);

    const { getByText } = render(<AdminCalendar />);
    fireEvent.click(getByText("Paralegal"));
    // Wait for the post-fetch re-render (mount of the mocked AppCalendar), not just the fetch
    // call itself — the fetch resolves a tick before React commits the resulting state update.
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
    expect(mockFetchAdminCalendarEvents).toHaveBeenCalledWith("all", expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) }));

    onEventClick()({
      eventId: "event-11",
      title: "Assigned Task",
      start: new Date("2026-04-01T09:00:00Z"),
      end: new Date("2026-04-01T10:00:00Z"),
      extendedProps: { raw: task },
    });

    expect(await screen.findByText("Assigned Task")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /edit/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /delete/i })).toBeInTheDocument();
  });

  it("paralegal sees a status control (not edit/delete) on a task assigned to them", async () => {
    activeRole = "paralegal";
    currentUserId = 2;
    const task = makeEvent({
      id: 12,
      owner_user_id: 2,
      assignee_user_id: 2,
      created_by_user_id: 1,
      event_type: "task",
      task_status: "pending",
      title: "My Task",
    });
    mockFetchAdminCalendarEvents.mockResolvedValue([task]);

    render(<AdminCalendar />);
    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenCalledWith("own", expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) })));
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());

    onEventClick()({
      eventId: "event-12",
      title: "My Task",
      start: new Date("2026-04-01T09:00:00Z"),
      end: new Date("2026-04-01T10:00:00Z"),
      extendedProps: { raw: task },
    });

    expect(await screen.findByText("My Task")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /edit/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /delete/i })).not.toBeInTheDocument();
    expect(screen.getByText("Task status")).toBeInTheDocument();
  });

  it("opens a phone on the week as an agenda, with one day on request", async () => {
    // setupTests stubs matchMedia to `matches: false` (desktop) for every query; this makes
    // the down("sm") query true so useMediaQuery reports a phone.
    (window.matchMedia as unknown as jest.Mock).mockImplementation((query: string) => ({
      ...desktopMatchMedia(query),
      matches: true,
    }));

    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchParalegalResources.mockResolvedValue([{ id: "2", title: "npub1parale..." }]);
    mockFetchAdminCalendarEvents.mockResolvedValue([]);

    render(<AdminCalendar />);

    // A seven-column month grid is unreadable on a phone, so the library calendar never mounts.
    expect(await screen.findAllByText("Nothing scheduled")).toHaveLength(7);
    expect(lastAppCalendarProps).toBeNull();
    expect(screen.queryByText("Monthly")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show one day" }));
    await waitFor(() => expect(screen.getAllByText("Nothing scheduled")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Show the week" })).toBeInTheDocument();

    // Switching scope keeps the agenda rather than falling back to the month grid.
    fireEvent.click(screen.getByText("Paralegal"));
    expect(await screen.findAllByText("Nothing scheduled")).toHaveLength(1);
    expect(lastAppCalendarProps).toBeNull();
    expect(screen.getByRole("button", { name: "+ Assign task" })).toBeInTheDocument();
  });

  it("gives the Lawyers scope the same custom Weekly and Daily as every other scope", async () => {
    // This pane is read-only (`mode="view"`) and was missed when the other two were switched
    // to the custom views, so Lawyers alone still rendered the library's week grid.
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchLawyerResources.mockResolvedValue([{ id: "5", title: "Atty. Santos" }]);
    mockFetchAdminCalendarEvents.mockResolvedValue([]);

    render(<AdminCalendar />);
    fireEvent.click(screen.getByText("Lawyer"));

    // Monthly is this scope's default and is a library view.
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
    expect(props().initialView).toBe("dayGridMonth");

    lastAppCalendarProps = null;
    fireEvent.click(screen.getByText("Weekly"));
    // Ours renders instead: the library calendar unmounts, and the shell's own navigation
    // (which only exists for custom views) appears.
    await waitFor(() => expect(screen.getByText("Today")).toBeInTheDocument());
    expect(lastAppCalendarProps).toBeNull();

    fireEvent.click(screen.getByText("Daily"));
    await waitFor(() => expect(screen.getByText("Today")).toBeInTheDocument());
    expect(lastAppCalendarProps).toBeNull();
  });
});

// The shell's date starts at "now", so the clock is pinned to mid-April 2026. The expected
// ranges are written out rather than computed with fetchWindow, so a wrong window fails here.
describe("AdminCalendar — loads only the dates on screen", () => {
  const range = (start: string, end: string) => ({ start: new Date(start), end: new Date(end) });
  const APRIL = range("2026-03-25T00:00:00Z", "2026-05-15T00:00:00Z");
  const MAY = range("2026-04-24T00:00:00Z", "2026-06-15T00:00:00Z");
  const WEEK_OF_13_APRIL = range("2026-04-13T00:00:00Z", "2026-04-20T00:00:00Z");
  const titles = () => (props().events ?? []).map((e) => e.title);

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-04-15T12:00:00Z"), advanceTimers: true });
    activeRole = "super_admin";
    currentUserId = 1;
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("My calendar asks for this month, then the next one on ›, then the week on Weekly", async () => {
    mockFetchAdminCalendarEvents.mockResolvedValue([]);
    render(<AdminCalendar />);
    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenLastCalledWith("own", APRIL));

    fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenLastCalledWith("own", MAY));

    fireEvent.click(screen.getByText("Today"));
    fireEvent.click(screen.getByText("Weekly"));
    await waitFor(() =>
      expect(mockFetchAdminCalendarEvents).toHaveBeenLastCalledWith("own", WEEK_OF_13_APRIL),
    );
  });

  it("Paralegal tab loads the roster once and the events for each range", async () => {
    mockFetchParalegalResources.mockResolvedValue([{ id: "2", title: "npub1parale..." }]);
    mockFetchAdminCalendarEvents.mockResolvedValue([]);
    render(<AdminCalendar />);
    fireEvent.click(screen.getByText("Paralegal"));
    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenLastCalledWith("all", APRIL));

    fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenLastCalledWith("all", MAY));
    expect(mockFetchParalegalResources).toHaveBeenCalledTimes(1);
  });

  it("Lawyer tab asks the server for the slots on screen and loads the roster once", async () => {
    const mockedGet = api.get as jest.Mock;
    mockFetchLawyerResources.mockResolvedValue([{ id: "5", title: "Atty. Santos" }]);
    mockFetchAdminCalendarEvents.mockResolvedValue([]);
    render(<AdminCalendar />);
    fireEvent.click(screen.getByText("Lawyer"));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenLastCalledWith("/db_api/admin/all_unavailable_slots", {
        params: { from: "2026-03-25T00:00:00.000Z", to: "2026-05-15T00:00:00.000Z" },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    await waitFor(() =>
      expect(mockedGet).toHaveBeenLastCalledWith("/db_api/admin/all_unavailable_slots", {
        params: { from: "2026-04-24T00:00:00.000Z", to: "2026-06-15T00:00:00.000Z" },
      }),
    );
    expect(mockFetchLawyerResources).toHaveBeenCalledTimes(1);
  });

  // Quick ‹ › clicks can finish out of order; last month's answer must not land on this month.
  it("ignores an answer for an earlier range that arrives after the newer one", async () => {
    let answerApril: (rows: AdminCalendarEventResponse[]) => void = () => {};
    mockFetchAdminCalendarEvents
      .mockImplementationOnce(() => new Promise((resolve) => { answerApril = resolve; }))
      .mockResolvedValueOnce([
        makeEvent({ id: 2, title: "May event", start_time: "2026-05-05T09:00:00Z", end_time: "2026-05-05T10:00:00Z" }),
      ]);
    render(<AdminCalendar />);
    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    await waitFor(() => expect(titles()).toEqual(["May event"]));

    await act(async () => { answerApril([makeEvent({ id: 1, title: "April event" })]); });
    expect(titles()).toEqual(["May event"]);
  });

  it("reloads the same range after deleting an event", async () => {
    const note = makeEvent({ id: 5, owner_user_id: 1, created_by_user_id: 1, title: "Dentist" });
    mockFetchAdminCalendarEvents.mockResolvedValue([note]);
    mockDeleteAdminCalendarEvent.mockResolvedValue(undefined);
    render(<AdminCalendar />);
    await waitFor(() => expect(titles()).toEqual(["Dentist"]));

    act(() => {
      onEventClick()({
        eventId: "event-5",
        title: "Dentist",
        start: new Date(note.start_time),
        end: new Date(note.end_time),
        extendedProps: { raw: note },
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: /delete/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() => expect(mockDeleteAdminCalendarEvent).toHaveBeenCalledWith(5));
    await waitFor(() => expect(mockFetchAdminCalendarEvents).toHaveBeenCalledTimes(2));
    expect(mockFetchAdminCalendarEvents).toHaveBeenLastCalledWith("own", APRIL);
  });
});

// Pinned to 15 April 2026 like the windowed-loading tests, so "today" is a known day.
describe("AdminCalendar — create, filter and legend", () => {
  const dateInputs = () =>
    Array.from(document.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]')).map((i) => i.value);

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-04-15T12:00:00Z"), advanceTimers: true });
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchAdminCalendarEvents.mockResolvedValue([]);
    mockFetchParalegalResources.mockResolvedValue([{ id: "2", title: "Maria Santos" }]);
    mockFetchLawyerResources.mockResolvedValue([
      { id: "5", title: "Atty. Santos" },
      { id: "6", title: "Atty. Reyes" },
    ]);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("says Schedule above the title", () => {
    render(<AdminCalendar />);
    expect(screen.getByText("Schedule")).toBeInTheDocument();
  });

  it("My Calendar's + New event opens a new event today, 09:00 to 10:00", async () => {
    render(<AdminCalendar />);
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "+ New event" }));

    expect(await screen.findByRole("heading", { name: "Create Event" })).toBeInTheDocument();
    expect(dateInputs()).toEqual(["2026-04-15T09:00", "2026-04-15T10:00"]);
  });

  it("Paralegal's + Assign task opens the task form with the same default", async () => {
    render(<AdminCalendar />);
    fireEvent.click(screen.getByText("Paralegal"));
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());

    expect(screen.queryByRole("button", { name: "+ New event" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+ Assign task" }));

    expect(await screen.findByRole("heading", { name: "Assign Task" })).toBeInTheDocument();
    expect(dateInputs()).toEqual(["2026-04-15T09:00", "2026-04-15T10:00"]);
  });

  // The button lives in the shell and the pane mounts later; an earlier click must not replay.
  it("does not reopen the form when a tab is opened after a create", async () => {
    render(<AdminCalendar />);
    await waitFor(() => expect(lastAppCalendarProps).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "+ New event" }));
    fireEvent.click(await screen.findByRole("button", { name: /cancel/i }));

    fireEvent.click(screen.getByText("Paralegal"));
    await waitFor(() => expect(mockFetchParalegalResources).toHaveBeenCalled());
    await waitFor(() => expect(lastAppCalendarProps?.resources).toBeDefined());
    expect(screen.queryByRole("heading", { name: "Assign Task" })).not.toBeInTheDocument();
  });

  it("Lawyer has no create button, and the lawyer picker narrows the slots to one lawyer", async () => {
    (api.get as jest.Mock).mockResolvedValue({
      data: [
        { id: 1, lawyer_id: 5, client_id: null, start_time: "2026-04-15T02:00:00Z", end_time: "2026-04-15T03:00:00Z", status: "booked", reason: null },
        { id: 2, lawyer_id: 6, client_id: null, start_time: "2026-04-16T02:00:00Z", end_time: "2026-04-16T03:00:00Z", status: "unavailable", reason: null },
      ],
    });
    render(<AdminCalendar />);
    fireEvent.click(screen.getByText("Lawyer"));
    await waitFor(() => expect((props().events ?? []).length).toBe(2));

    expect(screen.queryByRole("button", { name: /\+ (New event|Assign task)/ })).not.toBeInTheDocument();
    expect((props().events ?? []).map((e) => e.title)).toEqual(["Atty. Santos · Booked", "Atty. Reyes · Unavailable"]);

    const picker = screen.getByLabelText("Lawyer");
    expect(within(picker).getByRole("option", { name: "All lawyers (2)" })).toBeInTheDocument();
    fireEvent.change(picker, { target: { value: "5" } });

    // One lawyer's calendar needs no name on every slot.
    await waitFor(() => expect((props().events ?? []).map((e) => e.title)).toEqual(["Booked"]));
  });

  it("shows only the colours the open tab uses", async () => {
    render(<AdminCalendar />);
    const legend = () => screen.getByRole("list", { name: "Legend" });

    expect(within(legend()).getByText("Note")).toBeInTheDocument();
    expect(within(legend()).getByText("Unavailable")).toBeInTheDocument();
    expect(within(legend()).queryByText("Booked")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Lawyer"));
    expect(within(legend()).getByText("Booked")).toBeInTheDocument();
    expect(within(legend()).queryByText("Note")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Paralegal"));
    for (const label of ["To do", "In progress", "Done"]) {
      expect(within(legend()).getByText(label)).toBeInTheDocument();
    }
  });
});

describe("AdminCalendar — event colours", () => {
  // The calendar library writes every event's title in primary.contrastText (white in light
  // mode, dark ink in dark mode), so each fill has to carry that text at 4.5:1.
  it.each([["light", lightTheme], ["dark", darkTheme]])("keeps event text readable on every event colour in %s mode", (_mode, theme) => {
    const { result } = renderHook(() => useEventPalette(), {
      wrapper: ({ children }: { children: ReactNode }) => <ThemeProvider theme={theme}>{children}</ThemeProvider>,
    });
    const ink = theme.palette.primary.contrastText;
    const unreadable = Object.entries(result.current)
      .filter(([, fill]) => getContrastRatio(fill, ink) < 4.5)
      .map(([kind, fill]) => `${kind} ${fill} ${getContrastRatio(fill, ink).toFixed(2)}:1`);
    expect(unreadable).toEqual([]);
  });

  const inProgressTask = makeEvent({ id: 7, event_type: "task", task_status: "in_progress", title: "Draft checklist" });

  it("draws month chips in light mode as a tint with dark, readable text", async () => {
    activeRole = "super_admin";
    mockFetchAdminCalendarEvents.mockResolvedValue([inProgressTask]);
    render(<ThemeProvider theme={lightTheme}><AdminCalendar /></ThemeProvider>);

    await waitFor(() => expect(props().events ?? []).toHaveLength(1));
    const [chip] = props().events ?? [];
    expect(chip.chipColor).toBeDefined();
    expect(chip.chipTextColor).toBeDefined();
    expect(getContrastRatio(chip.chipTextColor ?? "", chip.chipColor ?? "")).toBeGreaterThanOrEqual(4.5);
    // The hand-built Weekly and Daily views keep reading the solid tone.
    expect(chip.backgroundColor).toBe(lightTheme.palette.warning.dark);
  });

  it("keeps dark mode's solid chips", async () => {
    activeRole = "super_admin";
    mockFetchAdminCalendarEvents.mockResolvedValue([inProgressTask]);
    render(<ThemeProvider theme={darkTheme}><AdminCalendar /></ThemeProvider>);

    await waitFor(() => expect(props().events ?? []).toHaveLength(1));
    expect(props().events?.[0].chipColor).toBeUndefined();
  });
});

describe("AdminCalendar — connected calendars", () => {
  const block = { id: -4, start_time: "2026-04-15T09:00:00Z", end_time: "2026-04-15T10:00:00Z", title: null };

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-04-15T12:00:00Z"), advanceTimers: true });
    activeRole = "super_admin";
    currentUserId = 1;
    mockFetchAdminCalendarEvents.mockResolvedValue([]);
    mockFetchExternalBlocks.mockReset();
    mockFetchExternalBlocks.mockResolvedValue([block]);
    mockFetchParalegalResources.mockResolvedValue([]);
    mockFetchLawyerResources.mockResolvedValue([]);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("shows times from the user's own calendar in My Calendar, read-only", async () => {
    render(<AdminCalendar />);

    await waitFor(() => expect(props().events ?? []).toHaveLength(1));
    const [shown] = props().events ?? [];
    expect(shown.title).toBe("Busy");
    expect(shown.editable).toBe(false);
    const legend = screen.getByRole("list", { name: "Legend" });
    expect(within(legend).getByText("Connected calendar")).toBeInTheDocument();
  });

  it("opens the Connected calendars window with the staff wording, and reads again when it reports a change", async () => {
    render(<AdminCalendar />);
    await waitFor(() => expect(mockFetchExternalBlocks).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Connected calendars" }));
    expect(screen.getByTestId("calendars-dialog")).toHaveAttribute("data-audience", "staff");

    fireEvent.click(screen.getByText("a calendar synced"));
    await waitFor(() => expect(mockFetchExternalBlocks).toHaveBeenCalledTimes(2));
  });

  it("offers it on My Calendar only", async () => {
    render(<AdminCalendar />);
    expect(screen.getByRole("button", { name: "Connected calendars" })).toBeInTheDocument();

    fireEvent.click(screen.getByText("Paralegal"));
    expect(screen.queryByRole("button", { name: "Connected calendars" })).not.toBeInTheDocument();
  });
});
