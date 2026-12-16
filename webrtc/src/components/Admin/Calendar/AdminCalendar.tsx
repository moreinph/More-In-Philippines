import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Button, Chip, TextField, Typography, useMediaQuery } from "@mui/material";
import { extractApiError } from "../../Utils/apiClient";
import { showAlert } from "../../Utils/AlertContext";
import AppCalendar from "../../Calendar/AppCalendar";
import EventDetailModal from "../../Calendar/EventDetailModal";
import { detectUserCountry, toRealUtcDate } from "../../Calendar/timezone";
import { useHolidays } from "../../Calendar/useHolidays";
import { darken, lighten, useTheme } from "@mui/material/styles";
import { HostPageHeader } from "../../SuperAdmin/hostChrome";
import { VIEWS, isCustomView, periodRange, stepDate, type ViewKey } from "./views/viewCatalog";
import WeeklyView from "./views/WeeklyView";
import DailyView from "./views/DailyView";
import AgendaView from "./views/AgendaView";
import type { CalendarViewProps } from "./views/viewShared";
import { fetchLawyerResources } from "./lawyerResources";
import { fetchParalegalResources } from "./paralegalResources";
import {
  fetchAdminCalendarEvents,
  fetchExternalBlocks,
  createOwnEvent,
  assignTask,
  updateAdminCalendarEvent,
  deleteAdminCalendarEvent,
  updateTaskStatus,
  type AdminCalendarEventResponse,
  type CalendarWindow,
  type ExternalBlock,
  type TaskStatus,
} from "./adminCalendarApi";
import { useWindowedRows } from "./useWindowedRows";
import TaskAssignModal from "./TaskAssignModal";
import ConnectedCalendarsDialog from "./ConnectedCalendarsDialog";
import TaskStatusControl from "./TaskStatusControl";
import PersonalEventModal, { type PersonalEventFormValues } from "./PersonalEventModal";
import { getActiveAuthContext, getCurrentUserId } from "../../Utils/AuthContext";
import { useTokenState } from "../../States/AuthStates";
import api from "../../Utils/apiClient";
import type { AppCalendarEvent, AppCalendarEventClickInfo } from "../../Calendar/calendarTypes";
import styles from "./LawyerCalendar.module.css";

// ---- Lawyers resource-view types — byte-for-byte the old LawyerScheduleOverview code path ----

interface UnavailableSlot {
  id: number;
  lawyer_id: number;
  client_id: number | null;
  start_time: string;
  end_time: string;
  status: "booked" | "unavailable" | "cancelled";
  reason: string | null;
  title?: string | null;
  description?: string | null;
}

interface SelectedLawyerSlot {
  title: string;
  description: string | null;
  start: Date;
  end: Date;
  status: string;
  lawyerName: string;
}

// ---- Shared helpers for the Admin Calendar's own event model ----

/** Event fills are handed to the calendar library as colour strings and written into inline
 *  styles, so they cannot be theme tokens or CSS custom properties — they have to be resolved
 *  from the palette at render time and passed down. */
export interface EventPalette {
  pending: string;
  inProgress: string;
  done: string;
  note: string;
  unavailable: string;
  booked: string;
  /** A time from the user's own connected calendar. */
  external: string;
}

export function useEventPalette(): EventPalette {
  const theme = useTheme();
  return useMemo(() => ({
    pending: theme.palette.text.secondary,
    // Event titles are white in light mode, and white on the light amber is 3.25:1; the
    // darker amber reads 5.25:1. Dark mode writes dark ink, which the brighter amber suits.
    inProgress: theme.palette.mode === "dark" ? theme.palette.warning.main : theme.palette.warning.dark,
    done: theme.palette.success.main,
    note: theme.palette.info.main,
    // Dark ink on the dark theme's red is 4.16:1; a tenth lighter reads 4.78:1.
    unavailable: theme.palette.mode === "dark" ? lighten(theme.palette.error.main, 0.1) : theme.palette.error.main,
    // A booking is not a warning; it was sharing amber with in-progress tasks, which made
    // the two indistinguishable in the lawyer scope.
    booked: theme.palette.primary.main,
    external: theme.palette.text.secondary,
  }), [theme]);
}

function adminEventColor(e: AdminCalendarEventResponse, palette: EventPalette): string {
  if (e.event_type === "task") {
    const status = (e.task_status as TaskStatus) || "pending";
    if (status === "in_progress") return palette.inProgress;
    if (status === "done") return palette.done;
    return palette.pending;
  }
  if (e.event_type === "note") return palette.note;
  return palette.unavailable;
}

function adminEventLabel(e: AdminCalendarEventResponse): string {
  if (e.title) return e.title;
  if (e.event_type === "task") return "Task";
  if (e.event_type === "note") return "Note";
  return "Unavailable";
}

type ChipColours = (fill: string) => Pick<AppCalendarEvent, "chipColor" | "chipTextColor">;

/** Light mode draws the library's chips like the status pills: the colour at 18% over white
 *  with its dark shade as text. Dark mode keeps the solid fill under its dark ink. */
function useChipColours(): ChipColours {
  const dark = useTheme().palette.mode === "dark";
  return useCallback<ChipColours>(
    (fill) => (dark ? {} : { chipColor: lighten(fill, 0.82), chipTextColor: darken(fill, 0.3) }),
    [dark],
  );
}

function toAppCalendarEvent(
  e: AdminCalendarEventResponse, withResource: boolean, palette: EventPalette, chip: ChipColours,
): AppCalendarEvent {
  const fill = adminEventColor(e, palette);
  return {
    id: `event-${e.id}`,
    start: e.start_time,
    end: e.end_time,
    title: adminEventLabel(e),
    backgroundColor: fill,
    ...chip(fill),
    resourceId: withResource ? String(e.owner_user_id) : undefined,
    // Edits happen through the detail modal, never by dragging — every event is non-editable
    // at the calendar-interaction level regardless of who owns it.
    editable: false,
    extendedProps: { raw: e },
  };
}

// Module-level, so useWindowedRows gets the same functions on every render and loads only when
// the dates on screen change.
const notCancelled = (rows: AdminCalendarEventResponse[]) => rows.filter((r) => r.status !== "cancelled");
const fetchOwnExternal = (w: CalendarWindow) => fetchExternalBlocks(w);
const fetchOwnEvents = (w: CalendarWindow) => fetchAdminCalendarEvents("own", w).then(notCancelled);
const fetchParalegalEvents = (w: CalendarWindow) => fetchAdminCalendarEvents("all", w).then(notCancelled);
const fetchLawyerSlots = async (w: CalendarWindow) => {
  const { data } = await api.get<UnavailableSlot[]>("/db_api/admin/all_unavailable_slots", {
    params: { from: w.start.toISOString(), to: w.end.toISOString() },
  });
  return data.filter((slot) => slot.status !== "cancelled");
};
const externalFailed = (err: unknown) => {
  console.error("[AdminCalendar] Failed to load connected calendar times:", err);
  showAlert("Could not load your connected calendars. Please refresh to try again.", "warning");
};
const ownEventsFailed = (err: unknown) => {
  console.error("[AdminCalendar] Failed to load own calendar:", err);
  showAlert("Could not load your calendar. Please refresh to try again.", "warning");
};
const paralegalEventsFailed = (err: unknown) => {
  console.error("[AdminCalendar] Failed to load paralegal calendar events:", err);
  showAlert("Could not load the paralegals' calendar events. Please refresh to try again.", "warning");
};
const lawyerSlotsFailed = (err: unknown) => {
  console.error("[AdminCalendar] Failed to load lawyers view:", err);
  showAlert("Could not load schedule overview. Please refresh to try again.", "warning");
};

/**
 * Makes the library month grid fit the shell's fixed stage instead of growing past it.
 *
 * A month that starts late enough in the week spills into a sixth row (e.g. March 2026 —
 * 1st on a Sunday, 31 days), and the grid's rows are `auto` by default, so those months
 * rendered taller than the 544px stage and pushed out of the panel. `height: "100%"` fills
 * the stage exactly; `dayMaxEvents` divides it into equal rows and moves whatever no longer
 * fits in a day cell behind a "+N more" link. Five-row and six-row months now occupy the
 * same box, which is the whole point of the stage being fixed.
 *
 * Applied to all three scope panes because only the Monthly view reaches the library at all
 * (Weekly and Daily are our own components — see `viewCatalog`), so this *is* the month grid.
 */
const MONTH_GRID_FIT = { height: "100%", dayMaxEvents: true } as const;

/**
 * Own-calendar pane: personal events (create/edit/delete) plus, for whoever they're assigned
 * to, tasks (status-only). Shared by the Host's "My Calendar" segment and the Paralegal's
 * entire calendar — both are just `GET .../events?scope=own` read through the same lens.
 */
/** Props every scope pane takes so the shell owns the view, the period label and the
 *  item count, instead of each pane growing its own copy of the chrome. */
interface PaneProps {
  viewKey: ViewKey;
  /** Shell-owned current date: navigation lives above the stage, not inside the calendar. */
  date: Date;
  onRange: (start: Date, end: Date) => void;
  onItems: (items: AppCalendarEvent[]) => void;
  /** On a phone the week and the day read as a list; a grid has no room there. */
  agenda: boolean;
}

/** Our Weekly or Daily, or on a phone the agenda for the same period. */
function CustomView({ viewKey, agenda, ...viewProps }: CalendarViewProps & { viewKey: ViewKey; agenda: boolean }) {
  if (agenda) return <AgendaView {...viewProps} period={viewKey === "daily" ? "day" : "week"} />;
  return viewKey === "weekly" ? <WeeklyView {...viewProps} /> : <DailyView {...viewProps} />;
}

/** Today 09:00 to 10:00 on the UTC day the grid shows, since every time here is read as UTC. */
function newEventRange(): { start: Date; end: Date } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 9));
  return { start, end: new Date(start.getTime() + 3_600_000) };
}

/**
 * Runs `open` each time the shell's create button is pressed. The count is compared with the one
 * this pane mounted with, so a press made on another tab doesn't open this pane's form on arrival.
 */
function useCreateRequest(request: number, open: () => void) {
  const seen = useRef(request);
  useEffect(() => {
    if (request === seen.current) return;
    seen.current = request;
    open();
  }, [request, open]);
}

const OwnCalendarPane: React.FC<PaneProps & { myUserId: number | null; createRequest: number; calendarsVersion: number }> = ({
  myUserId, viewKey, date, onRange, onItems, agenda, createRequest, calendarsVersion,
}) => {
  const { rows, loaded, reload: load } = useWindowedRows(viewKey, date, fetchOwnEvents, ownEventsFailed);
  const { rows: externalRows, reload: reloadExternal } = useWindowedRows(
    viewKey, date, fetchOwnExternal, externalFailed,
  );
  // The dialog bumps this when a calendar is added, removed or finishes a sync.
  const seenVersion = useRef(calendarsVersion);
  useEffect(() => {
    if (calendarsVersion === seenVersion.current) return;
    seenVersion.current = calendarsVersion;
    reloadExternal();
  }, [calendarsVersion, reloadExternal]);
  const [selectedExternal, setSelectedExternal] = useState<{ block: ExternalBlock; start: Date; end: Date } | null>(null);
  const { holidays, onVisibleRangeChange } = useHolidays(detectUserCountry() ?? "PH");

  const [selected, setSelected] = useState<{
    row: AdminCalendarEventResponse;
    start: Date;
    end: Date;
  } | null>(null);
  const [showEventModal, setShowEventModal] = useState(false);
  const [editingRow, setEditingRow] = useState<AdminCalendarEventResponse | null>(null);
  const [pendingRange, setPendingRange] = useState<{ start: Date; end: Date } | null>(null);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<number | null>(null);

  const palette = useEventPalette();
  const chip = useChipColours();
  const events = useMemo(
    () => [
      ...rows.map((r) => toAppCalendarEvent(r, false, palette, chip)),
      ...externalRows.map((b): AppCalendarEvent => ({
        id: `external-${b.id}`,
        start: b.start_time,
        end: b.end_time,
        title: b.title || "Busy",
        backgroundColor: palette.external,
        ...chip(palette.external),
        editable: false,
        extendedProps: { external: b },
      })),
    ],
    [rows, externalRows, palette, chip],
  );

  const handleSelectSlot = (start: Date, end: Date) => {
    setEditingRow(null);
    setPendingRange({ start: toRealUtcDate(start), end: toRealUtcDate(end) });
    setShowEventModal(true);
  };

  const openNewEvent = useCallback(() => {
    setEditingRow(null);
    setPendingRange(newEventRange());
    setShowEventModal(true);
  }, []);
  useCreateRequest(createRequest, openNewEvent);

  const handleEventClick = (info: AppCalendarEventClickInfo) => {
    const block = info.extendedProps.external as ExternalBlock | undefined;
    if (block) {
      // From the user's own calendar: shown, never edited here.
      setSelectedExternal({ block, start: toRealUtcDate(info.start), end: toRealUtcDate(info.end) });
      return;
    }
    const row = info.extendedProps.raw as AdminCalendarEventResponse;
    setSelected({ row, start: toRealUtcDate(info.start), end: toRealUtcDate(info.end) });
  };

  const handleCreateOrEditSubmit = async (values: PersonalEventFormValues) => {
    try {
      if (editingRow) {
        await updateAdminCalendarEvent(editingRow.id, {
          start_time: values.start.toISOString(),
          end_time: values.end.toISOString(),
          title: values.title,
          description: values.description,
        });
        showAlert("Event updated successfully", "success");
      } else {
        await createOwnEvent({
          start_time: values.start.toISOString(),
          end_time: values.end.toISOString(),
          title: values.title,
          description: values.description || undefined,
        });
        showAlert("Event created successfully", "success");
      }
      setShowEventModal(false);
      setEditingRow(null);
      setPendingRange(null);
      await load();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
      console.error("[AdminCalendar] Failed to save own event:", err);
    }
  };

  const handleEditFromDetail = () => {
    if (!selected) return;
    setEditingRow(selected.row);
    setPendingRange({ start: selected.start, end: selected.end });
    setSelected(null);
    setShowEventModal(true);
  };

  const handleDeleteFromDetail = () => {
    if (!selected) return;
    setDeleteTargetId(selected.row.id);
    setSelected(null);
    setShowDeleteModal(true);
  };

  const handleConfirmDelete = async () => {
    if (deleteTargetId === null) return;
    try {
      await deleteAdminCalendarEvent(deleteTargetId);
      showAlert("Event deleted successfully", "success");
      setShowDeleteModal(false);
      setDeleteTargetId(null);
      await load();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
      console.error("[AdminCalendar] Failed to delete event:", err);
    }
  };

  const handleStatusChange = async (status: TaskStatus) => {
    if (!selected) return;
    try {
      await updateTaskStatus(selected.row.id, status);
      setSelected({ ...selected, row: { ...selected.row, task_status: status } });
      await load();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
      console.error("[AdminCalendar] Failed to update task status:", err);
    }
  };

  useEffect(() => { onItems(events); }, [events, onItems]);

  const isOwnPersonalEvent = selected?.row.event_type !== "task";
  const isMyTask = selected?.row.event_type === "task" && selected.row.assignee_user_id === myUserId;

  return (
    <div className={styles.calendarCard}>
      {!loaded ? (
        <Box sx={{ p: 4, textAlign: "center", color: "text.secondary" }}>Loading calendar…</Box>
      ) : (
        isCustomView(viewKey) ? (
          <CustomView
            viewKey={viewKey}
            agenda={agenda}
            events={events}
            date={date}
            holidays={holidays}
            onEventClick={handleEventClick}
            onSelectSlot={handleSelectSlot}
          />
        ) : (
        <AppCalendar
          mode="manage"
          events={events}
          holidays={holidays}
          initialView={VIEWS[viewKey].view}
          date={date}
          availableViews={[]}
          {...MONTH_GRID_FIT}
          onVisibleRangeChange={(start, end) => { onVisibleRangeChange(start, end); onRange(start, end); }}
          onSelectSlot={handleSelectSlot}
          onEventClick={handleEventClick}
        />
        )
      )}

      {selected && (
        <EventDetailModal
          open
          title={adminEventLabel(selected.row)}
          description={selected.row.description}
          start={selected.start}
          end={selected.end}
          meta={[
            { label: "Type", value: selected.row.event_type === "task" ? "Task" : "Personal Event" },
            ...(selected.row.event_type === "task"
              ? [{ label: "Status", value: (selected.row.task_status ?? "pending").replace("_", " ") }]
              : []),
          ]}
          extra={
            isMyTask ? (
              <TaskStatusControl
                status={(selected.row.task_status as TaskStatus) ?? "pending"}
                onChange={handleStatusChange}
              />
            ) : undefined
          }
          onEdit={isOwnPersonalEvent ? handleEditFromDetail : undefined}
          onDelete={isOwnPersonalEvent ? handleDeleteFromDetail : undefined}
          onClose={() => setSelected(null)}
        />
      )}

      {selectedExternal && (
        <EventDetailModal
          open
          title={selectedExternal.block.title || "Busy"}
          start={selectedExternal.start}
          end={selectedExternal.end}
          meta={[{ label: "From", value: "Your connected calendar" }]}
          onClose={() => setSelectedExternal(null)}
        />
      )}

      <PersonalEventModal
        open={showEventModal}
        editing={editingRow !== null}
        initialTitle={editingRow?.title ?? ""}
        initialDescription={editingRow?.description ?? ""}
        initialStart={pendingRange?.start ?? new Date()}
        initialEnd={pendingRange?.end ?? new Date()}
        onSubmit={handleCreateOrEditSubmit}
        onClose={() => {
          setShowEventModal(false);
          setEditingRow(null);
          setPendingRange(null);
        }}
      />

      {showDeleteModal && (
        <div className={styles.modalOverlay} onClick={() => setShowDeleteModal(false)}>
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <h3 className={styles.modalTitle}>Delete Event</h3>
            <p style={{ marginBottom: "20px" }}>Are you sure you want to delete this event?</p>
            <div className={styles.modalActions}>
              <button className={styles.cancelButton} onClick={() => setShowDeleteModal(false)}>
                Keep
              </button>
              <Button
                variant="contained"
                color="error"
                onClick={handleConfirmDelete}
                sx={{ textTransform: "none" }}
              >
                Delete
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/** Host's "Paralegals" resource-timeline: assign tasks, track every paralegal's schedule. */
const ParalegalsResourceView: React.FC<PaneProps & { myUserId: number | null; createRequest: number }> = ({
  myUserId, viewKey, date, onRange, onItems, agenda, createRequest,
}) => {
  const [resources, setResources] = useState<{ id: string; title: string }[]>([]);
  const [resourcesLoaded, setResourcesLoaded] = useState(false);
  const { rows, loaded, reload: load } = useWindowedRows(viewKey, date, fetchParalegalEvents, paralegalEventsFailed);
  const { holidays, onVisibleRangeChange } = useHolidays(detectUserCountry() ?? "PH");

  const [showAssignModal, setShowAssignModal] = useState(false);
  const [assignRange, setAssignRange] = useState<{ start: Date; end: Date } | null>(null);

  const [selected, setSelected] = useState<{
    row: AdminCalendarEventResponse;
    start: Date;
    end: Date;
    ownerName: string;
  } | null>(null);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);

  // Fetched independently of the events, not via Promise.all: a failure in one (e.g.
  // calendar_events schema drift on a DB missing migrations 048/049) must not blank out the
  // other — the paralegal roster and the event list are unrelated data sources, and coupling
  // them here previously made "no paralegals found" the visible symptom of an events-fetch 500.
  // The roster loads once; the events follow the dates on screen.
  useEffect(() => {
    fetchParalegalResources()
      .then(setResources)
      .catch((err) => {
        console.error("[AdminCalendar] Failed to load paralegal resources:", err);
        showAlert("Could not load the paralegal roster. Please refresh to try again.", "warning");
        setResources([]);
      })
      .finally(() => setResourcesLoaded(true));
  }, []);

  const palette = useEventPalette();
  const chip = useChipColours();
  // The resource lane used to say whose event this was. Without it the title carries the
  // owner, which is why this pane still loads the roster.
  const events = useMemo(
    () =>
      rows.map((r) => {
        const e = toAppCalendarEvent(r, true, palette, chip);
        const owner = resources.find((res) => res.id === String(r.owner_user_id))?.title;
        return owner ? { ...e, title: `${owner} · ${e.title}` } : e;
      }),
    [rows, palette, chip, resources],
  );

  const resourceName = (ownerUserId: number) =>
    resources.find((r) => r.id === String(ownerUserId))?.title ?? `User #${ownerUserId}`;

  // The underlying calendar library's select callback doesn't forward which resource row was
  // clicked (see AppCalendar's `select` handler), so the assignee is always chosen explicitly
  // in TaskAssignModal's dropdown rather than inferred from the click location.
  const handleSelectSlot = (start: Date, end: Date) => {
    setAssignRange({ start: toRealUtcDate(start), end: toRealUtcDate(end) });
    setShowAssignModal(true);
  };

  const openAssign = useCallback(() => {
    setAssignRange(newEventRange());
    setShowAssignModal(true);
  }, []);
  useCreateRequest(createRequest, openAssign);

  const handleEventClick = (info: AppCalendarEventClickInfo) => {
    const row = info.extendedProps.raw as AdminCalendarEventResponse;
    setSelected({
      row,
      start: toRealUtcDate(info.start),
      end: toRealUtcDate(info.end),
      ownerName: resourceName(row.owner_user_id),
    });
  };

  const handleAssignSubmit = async (body: Parameters<typeof assignTask>[0]) => {
    try {
      await assignTask(body);
      showAlert("Task assigned successfully", "success");
      setShowAssignModal(false);
      setAssignRange(null);
      await load();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
      console.error("[AdminCalendar] Failed to assign task:", err);
    }
  };

  useEffect(() => { onItems(events); }, [events, onItems]);

  const canManage = selected?.row.event_type === "task" && selected.row.created_by_user_id === myUserId;

  const handleEditSubmit = async (values: PersonalEventFormValues) => {
    if (!selected) return;
    try {
      await updateAdminCalendarEvent(selected.row.id, {
        start_time: values.start.toISOString(),
        end_time: values.end.toISOString(),
        title: values.title,
        description: values.description,
      });
      showAlert("Task updated successfully", "success");
      setShowEditModal(false);
      setSelected(null);
      await load();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
      console.error("[AdminCalendar] Failed to update task:", err);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selected) return;
    try {
      await deleteAdminCalendarEvent(selected.row.id);
      showAlert("Task deleted successfully", "success");
      setShowDeleteModal(false);
      setSelected(null);
      await load();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
      console.error("[AdminCalendar] Failed to delete task:", err);
    }
  };

  return (
    <div className={styles.calendarCard}>
      {!loaded || !resourcesLoaded ? (
        <Box sx={{ p: 4, textAlign: "center", color: "text.secondary" }}>Loading paralegals schedule…</Box>
      ) : resources.length === 0 ? (
        <Box sx={{ p: 4, textAlign: "center", color: "text.secondary" }}>No paralegals found</Box>
      ) : (
        isCustomView(viewKey) ? (
          <CustomView
            viewKey={viewKey}
            agenda={agenda}
            events={events}
            date={date}
            holidays={holidays}
            onEventClick={handleEventClick}
            onSelectSlot={handleSelectSlot}
          />
        ) : (
        <AppCalendar
          mode="manage"
          events={events}
          holidays={holidays}
          resources={resources}
          initialView={VIEWS[viewKey].view}
          date={date}
          availableViews={[]}
          {...MONTH_GRID_FIT}
          onVisibleRangeChange={(start, end) => { onVisibleRangeChange(start, end); onRange(start, end); }}
          onSelectSlot={handleSelectSlot}
          onEventClick={handleEventClick}
        />
        )
      )}

      {selected && !showEditModal && (
        <EventDetailModal
          open
          title={adminEventLabel(selected.row)}
          description={selected.row.description}
          start={selected.start}
          end={selected.end}
          meta={[
            { label: "Paralegal", value: selected.ownerName },
            { label: "Type", value: selected.row.event_type === "task" ? "Task" : "Personal Event" },
            ...(selected.row.event_type === "task"
              ? [{ label: "Status", value: (selected.row.task_status ?? "pending").replace("_", " ") }]
              : []),
          ]}
          onEdit={canManage ? () => setShowEditModal(true) : undefined}
          onDelete={canManage ? () => setShowDeleteModal(true) : undefined}
          onClose={() => setSelected(null)}
        />
      )}

      {selected && showEditModal && (
        <PersonalEventModal
          open
          editing
          initialTitle={selected.row.title ?? ""}
          initialDescription={selected.row.description ?? ""}
          initialStart={selected.start}
          initialEnd={selected.end}
          onSubmit={handleEditSubmit}
          onClose={() => setShowEditModal(false)}
        />
      )}

      <TaskAssignModal
        open={showAssignModal}
        paralegals={resources}
        initialStart={assignRange?.start ?? new Date()}
        initialEnd={assignRange?.end ?? new Date()}
        onSubmit={handleAssignSubmit}
        onClose={() => {
          setShowAssignModal(false);
          setAssignRange(null);
        }}
      />

      {showDeleteModal && (
        <div className={styles.modalOverlay} onClick={() => setShowDeleteModal(false)}>
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <h3 className={styles.modalTitle}>Delete Task</h3>
            <p style={{ marginBottom: "20px" }}>Are you sure you want to delete this task?</p>
            <div className={styles.modalActions}>
              <button className={styles.cancelButton} onClick={() => setShowDeleteModal(false)}>
                Keep
              </button>
              <Button
                variant="contained"
                color="error"
                onClick={handleConfirmDelete}
                sx={{ textTransform: "none" }}
              >
                Delete
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/** Host's "Lawyers" resource-timeline — byte-for-byte the old LawyerScheduleOverview code path. */
/** `lawyerId` is "all" or one lawyer's id; `onLawyers` hands the roster up for the shell's picker. */
const LawyersResourceView: React.FC<PaneProps & {
  lawyerId: string;
  onLawyers: (lawyers: { id: string; title: string }[]) => void;
}> = ({ viewKey, date, onRange, onItems, agenda, lawyerId, onLawyers }) => {
  const palette = useEventPalette();
  const chip = useChipColours();
  const [resources, setResources] = useState<{ id: string; title: string }[]>([]);
  const [resourcesLoaded, setResourcesLoaded] = useState(false);
  const { rows: slots, loaded } = useWindowedRows(viewKey, date, fetchLawyerSlots, lawyerSlotsFailed);
  const [selectedSlot, setSelectedSlot] = useState<SelectedLawyerSlot | null>(null);
  const { holidays, onVisibleRangeChange } = useHolidays(detectUserCountry() ?? "PH");

  // The roster loads once; the slots follow the dates on screen.
  useEffect(() => {
    fetchLawyerResources()
      .then(setResources)
      .catch((err) => {
        lawyerSlotsFailed(err);
        setResources([]);
      })
      .finally(() => setResourcesLoaded(true));
  }, []);

  useEffect(() => { onLawyers(resources); }, [resources, onLawyers]);

  const events = useMemo<AppCalendarEvent[]>(
    () =>
      slots
        .filter((slot) => lawyerId === "all" || String(slot.lawyer_id) === lawyerId)
        .map((slot) => {
          const label = slot.title || slot.reason || (slot.status === "booked" ? "Booked" : "Unavailable");
          const lawyer = resources.find((r) => r.id === String(slot.lawyer_id))?.title ?? `Lawyer #${slot.lawyer_id}`;
          return {
            id: `slot-${slot.id}`,
            start: slot.start_time,
            end: slot.end_time,
            // Prefixed with the lawyer, for the same reason as the paralegal pane: the resource
            // lane that used to identify the owner is gone. One lawyer's calendar needs no prefix.
            title: lawyerId === "all" ? `${lawyer} · ${label}` : label,
            backgroundColor: slot.status === "booked" ? palette.booked : palette.unavailable,
            ...chip(slot.status === "booked" ? palette.booked : palette.unavailable),
            resourceId: String(slot.lawyer_id),
            editable: false,
            extendedProps: {
              slotId: slot.id,
              lawyerId: slot.lawyer_id,
              status: slot.status,
              reason: slot.reason,
              description: slot.description ?? null,
            },
          };
        }),
    [slots, resources, palette, chip, lawyerId],
  );

  useEffect(() => { onItems(events); }, [events, onItems]);

  const handleEventClick = (info: AppCalendarEventClickInfo) => {
    const lawyerId = String(info.extendedProps.lawyerId);
    const status = (info.extendedProps.status as string) || "unavailable";

    setSelectedSlot({
      title: info.title || (status === "booked" ? "Booked" : "Unavailable"),
      description:
        (info.extendedProps.description as string | null) ||
        (info.extendedProps.reason as string | null) ||
        null,
      start: toRealUtcDate(info.start),
      end: toRealUtcDate(info.end),
      status: status === "booked" ? "Booked" : "Unavailable",
      lawyerName: resources.find((r) => r.id === lawyerId)?.title ?? `Lawyer #${lawyerId}`,
    });
  };

  return (
    <div className={styles.calendarCard}>
      {!loaded || !resourcesLoaded ? (
        <Box sx={{ p: 4, textAlign: "center", color: "text.secondary" }}>Loading schedule overview…</Box>
      ) : resources.length === 0 ? (
        <Box sx={{ p: 4, textAlign: "center", color: "text.secondary" }}>No approved lawyers found</Box>
      ) : (
        isCustomView(viewKey) ? (
          <CustomView
            viewKey={viewKey}
            agenda={agenda}
            events={events}
            date={date}
            holidays={holidays}
            onEventClick={handleEventClick}
          />
        ) : (
        <AppCalendar
          mode="view"
          events={events}
          holidays={holidays}
          resources={resources}
          initialView={VIEWS[viewKey].view}
          date={date}
          availableViews={[]}
          {...MONTH_GRID_FIT}
          onVisibleRangeChange={(start, end) => { onVisibleRangeChange(start, end); onRange(start, end); }}
          onEventClick={handleEventClick}
        />
        )
      )}

      {/* Read-only detail modal — no Edit/Delete: this is another lawyer's calendar. */}
      {selectedSlot && (
        <EventDetailModal
          open
          title={selectedSlot.title}
          description={selectedSlot.description}
          start={selectedSlot.start}
          end={selectedSlot.end}
          meta={[
            { label: "Lawyer", value: selectedSlot.lawyerName },
            { label: "Status", value: selectedSlot.status },
          ]}
          onClose={() => setSelectedSlot(null)}
        />
      )}
    </div>
  );
};

type Scope = "mine" | "paralegals" | "lawyers";

type LegendKey = keyof EventPalette;

const LEGEND_LABEL: Record<LegendKey, string> = {
  pending: "To do",
  inProgress: "In progress",
  done: "Done",
  note: "Note",
  unavailable: "Unavailable",
  booked: "Booked",
  external: "Connected calendar",
};

const TASK_LEGEND: LegendKey[] = ["pending", "inProgress", "done"];

/** `views` is the order the segments render in (per the reference); `defaultView` is where
 *  the scope lands when you switch to it — a roster scope opens on its lanes, which is the
 *  reason to go there at all. `legend` lists only the colours this scope can show. */
const SCOPES: Record<Scope, {
  label: string;
  short: string;
  views: ViewKey[];
  defaultView: ViewKey;
  legend: LegendKey[];
  create?: string;
}> = {
  mine: {
    label: "My Calendar",
    short: "Mine",
    views: ["monthly", "weekly", "daily"],
    defaultView: "monthly",
    legend: ["note", "unavailable", "external"],
    create: "+ New event",
  },
  paralegals: {
    label: "Paralegal",
    short: "Paralegal",
    views: ["monthly", "weekly", "daily"],
    defaultView: "monthly",
    legend: [...TASK_LEGEND, "note", "unavailable"],
    create: "+ Assign task",
  },
  lawyers: {
    label: "Lawyer",
    short: "Lawyer",
    views: ["monthly", "weekly", "daily"],
    defaultView: "monthly",
    legend: ["booked", "unavailable"],
  },
};

/** The period label shown at the right of the page header. `end` from the calendar's
 *  `datesSet` is exclusive, so the inclusive last day is one millisecond earlier. */
/** The period indicator in the page header — which month, week or day is on screen. */
function periodLabel(period: "day" | "week" | "month", cursor: Date): string {
  // UTC, like the grid it labels — a local label would name a different day than the one
  // on screen for anyone east of UTC.
  const UTC = { timeZone: "UTC" } as const;
  if (period === "day") {
    return cursor.toLocaleDateString(undefined, { ...UTC, weekday: "long", month: "short", day: "numeric" });
  }
  if (period === "month") {
    return cursor.toLocaleDateString(undefined, { ...UTC, month: "long", year: "numeric" });
  }
  const monday = new Date(cursor);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const sameMonth = monday.getUTCMonth() === sunday.getUTCMonth();
  const from = monday.toLocaleDateString(undefined, { ...UTC, month: "short", day: "numeric" });
  const to = sunday.toLocaleDateString(undefined, sameMonth ? { ...UTC, day: "numeric" } : { ...UTC, month: "short", day: "numeric" });
  return `${from} – ${to}, ${sunday.getUTCFullYear()}`;
}

/** Fixed-height control row. Both rows keep the same height for every scope, so the stage
 *  below never shifts when the scope offers fewer views. */
const controlRowSx = {
  display: "flex", alignItems: "center", gap: 1,
  minHeight: 40, flexWrap: "nowrap", overflowX: "auto",
  "&::-webkit-scrollbar": { display: "none" },
  scrollbarWidth: "none",
} as const;

const NAV_BUTTON_SX = { minWidth: 40, width: 40, height: 40, p: 0, textTransform: "none", fontSize: "1.1rem" } as const;

const AdminCalendarShell: React.FC<{
  myUserId: number | null;
  scopes: Scope[];
  title: string;
  /** A paralegal's own calendar also carries the tasks assigned to them. */
  ownTasks: boolean;
}> = ({ myUserId, scopes, title, ownTasks }) => {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const palette = useEventPalette();
  // A phone lands on the week as an agenda; the desktop on each scope's own default.
  const defaultFor = (s: Scope): ViewKey => (isMobile ? "weekly" : SCOPES[s].defaultView);

  const [scope, setScope] = useState<Scope>(scopes[0]);
  const [viewKey, setViewKey] = useState<ViewKey>(() => defaultFor(scopes[0]));
  const [range, setRange] = useState<{ start: Date; end: Date } | null>(null);
  const [cursor, setCursor] = useState(() => new Date());
  const [items, setItems] = useState<AppCalendarEvent[]>([]);
  // Bumped by the create button; the open pane turns it into its own form.
  const [createRequest, setCreateRequest] = useState(0);
  // The Connected calendars window, and a counter that tells My Calendar to read them again.
  const [calendarsOpen, setCalendarsOpen] = useState(false);
  const [calendarsVersion, setCalendarsVersion] = useState(0);
  const [lawyerId, setLawyerId] = useState("all");
  const [lawyers, setLawyers] = useState<{ id: string; title: string }[]>([]);

  const config = SCOPES[scope];
  // Falling back keeps the control honest when a scope doesn't offer the current view.
  const chosenViewKey = config.views.includes(viewKey) ? viewKey : defaultFor(scope);
  // A seven-column month grid is unreadable on a phone, so there it gives way to the week.
  const activeViewKey: ViewKey = isMobile && chosenViewKey === "monthly" ? "weekly" : chosenViewKey;
  const active = VIEWS[activeViewKey];
  const legend = scope === "mine" && ownTasks ? [...TASK_LEGEND, ...config.legend] : config.legend;

  const onRange = useCallback((start: Date, end: Date) => setRange({ start, end }), []);
  const onItems = useCallback((next: AppCalendarEvent[]) => setItems(next), []);
  const onLawyers = useCallback((next: { id: string; title: string }[]) => setLawyers(next), []);

  const chooseScope = (next: Scope) => {
    setScope(next);
    // A phone keeps its week or day across tabs; a desktop lands on the tab's own default.
    if (!isMobile) setViewKey(defaultFor(next));
    setLawyerId("all");
  };

  const visibleCount = useMemo(() => {
    // Our views report no visible range, so derive one rather than falling back to the whole
    // list: the label says "this week", and it used to count every event ever loaded.
    const span = isCustomView(activeViewKey) || !range
      ? periodRange(active.period, cursor)
      : range;
    return items.filter((e) => {
      const s = new Date(e.start).getTime();
      const en = e.end ? new Date(e.end).getTime() : s;
      return en > span.start.getTime() && s < span.end.getTime();
    }).length;
  }, [items, range, activeViewKey, active.period, cursor]);

  const paneProps = { viewKey: activeViewKey, date: cursor, onRange, onItems, agenda: isMobile };
  const step = (direction: 1 | -1) => setCursor((c) => stepDate(c, active.period, direction));

  const createButton = config.create && (
    <Button
      variant="contained"
      onClick={() => setCreateRequest((n) => n + 1)}
      sx={{ textTransform: "none", minHeight: 44, px: 2.5, width: { xs: "100%", sm: "auto" } }}
    >
      {config.create}
    </Button>
  );

  // My Calendar's connect button sits beside "+ New event", wherever that button is shown.
  const calendarsButton = scope === "mine" && (
    <Button
      variant="outlined"
      onClick={() => setCalendarsOpen(true)}
      sx={{ textTransform: "none", minHeight: 44, px: 2.5, width: { xs: "100%", sm: "auto" } }}
    >
      Connected calendars
    </Button>
  );
  const actions = scope === "mine" ? (
    <Box sx={{ display: "flex", gap: 1, flexDirection: { xs: "column", sm: "row" } }}>
      {calendarsButton}
      {createButton}
    </Box>
  ) : createButton;

  const lawyerPicker = scope === "lawyers" && (
    <TextField
      select
      label="Lawyer"
      size="small"
      value={lawyerId}
      onChange={(e) => setLawyerId(e.target.value)}
      slotProps={{ select: { native: true } }}
      sx={{ minWidth: 220, width: { xs: "100%", sm: "auto" }, "& .MuiInputBase-root": { minHeight: 44 } }}
    >
      <option value="all">All lawyers ({lawyers.length})</option>
      {lawyers.map((l) => (
        <option key={l.id} value={l.id}>{l.title}</option>
      ))}
    </TextField>
  );

  const periodText = (
    <Typography
      sx={{
        fontFamily: '"Cormorant Garamond", Georgia, serif',
        fontSize: "1.2rem", color: "text.primary", whiteSpace: "nowrap",
      }}
    >
      {periodLabel(active.period, cursor)}
    </Typography>
  );

  return (
    <Box sx={{ minWidth: 0 }}>
      <HostPageHeader
        title={title}
        eyebrow="Schedule"
        inline={false}
        right={isMobile ? undefined : actions || lawyerPicker || undefined}
      />

      {scopes.length > 1 && (
        <Box
          sx={isMobile
            ? { display: "grid", gridTemplateColumns: `repeat(${scopes.length}, minmax(0, 1fr))`, gap: 0.5, mb: 1.5 }
            : { ...controlRowSx, mb: 1 }}
        >
          {scopes.map((key) => {
            const isActive = scope === key;
            return (
              <Chip
                key={key}
                label={isMobile ? SCOPES[key].short : SCOPES[key].label}
                onClick={() => chooseScope(key)}
                sx={{
                  flex: "none", borderRadius: "40px", fontSize: "0.72rem", height: isMobile ? 40 : 30,
                  border: "1px solid",
                  borderColor: isActive ? "primary.main" : "divider",
                  bgcolor: isActive ? "primary.main" : "background.paper",
                  color: isActive ? "primary.contrastText" : "text.primary",
                  "&:hover": { bgcolor: isActive ? "primary.dark" : "action.hover" },
                }}
              />
            );
          })}
        </Box>
      )}

      {isMobile ? (
        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1, mb: 1 }}>
          <Button variant="outlined" aria-label="Previous period" onClick={() => step(-1)} sx={NAV_BUTTON_SX}>‹</Button>
          <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", minWidth: 0 }}>
            {periodText}
            <Box sx={{ display: "flex", gap: 0.5 }}>
              <Button
                size="small"
                onClick={() => setViewKey(activeViewKey === "daily" ? "weekly" : "daily")}
                sx={{ textTransform: "none", fontSize: "0.75rem", textDecoration: "underline", minHeight: 32 }}
              >
                {activeViewKey === "daily" ? "Show the week" : "Show one day"}
              </Button>
              <Button size="small" onClick={() => setCursor(new Date())} sx={{ textTransform: "none", fontSize: "0.75rem", minHeight: 32 }}>
                Today
              </Button>
            </Box>
          </Box>
          <Button variant="outlined" aria-label="Next period" onClick={() => step(1)} sx={NAV_BUTTON_SX}>›</Button>
        </Box>
      ) : (
        <Box sx={{ ...controlRowSx, justifyContent: "space-between", mb: 1 }}>
          {/* The shell owns the date for every view, custom or library, so navigation lives
              here rather than in two different places depending on which one is showing. */}
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, flexShrink: 0 }}>
            <Button variant="outlined" aria-label="Previous period" onClick={() => step(-1)} sx={NAV_BUTTON_SX}>‹</Button>
            <Button variant="outlined" aria-label="Next period" onClick={() => step(1)} sx={NAV_BUTTON_SX}>›</Button>
            <Button
              variant="outlined"
              onClick={() => setCursor(new Date())}
              sx={{ height: 40, textTransform: "none", fontSize: "0.75rem" }}
            >
              Today
            </Button>
            <Box sx={{ ml: 1 }}>{periodText}</Box>
          </Box>

          <Box
            sx={{
              display: "flex", gap: 0.5, p: 0.5, borderRadius: "40px",
              bgcolor: "brand.surface2", flexShrink: 0,
            }}
          >
            {config.views.map((key) => {
              const isActive = activeViewKey === key;
              return (
                <Box
                  key={key}
                  component="button"
                  type="button"
                  onClick={() => setViewKey(key)}
                  sx={{
                    flex: "none", cursor: "pointer", px: 1.75, py: 0.4, borderRadius: "40px",
                    fontSize: "0.72rem", fontWeight: isActive ? 600 : 400,
                    fontFamily: "inherit",
                    border: "1px solid",
                    borderColor: isActive ? "primary.main" : "transparent",
                    bgcolor: isActive ? "background.paper" : "transparent",
                    color: "text.primary",
                  }}
                >
                  {VIEWS[key].label}
                </Box>
              );
            })}
          </Box>
        </Box>
      )}

      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 1, mb: 1 }}>
        <Box
          component="ul"
          aria-label="Legend"
          sx={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", listStyle: "none", m: 0, p: 0 }}
        >
          {legend.map((key) => (
            <Box component="li" key={key} sx={{ display: "inline-flex", alignItems: "center", gap: 0.75, fontSize: "0.72rem", color: "text.secondary" }}>
              <Box aria-hidden sx={{ width: 10, height: 10, borderRadius: "50%", bgcolor: palette[key] }} />
              {LEGEND_LABEL[key]}
            </Box>
          ))}
        </Box>
        <Typography sx={{ fontSize: "0.66rem", color: "text.secondary" }}>
          {`${visibleCount} item${visibleCount === 1 ? "" : "s"} this ${active.period}, scoped to ${config.label}.`}
        </Typography>
      </Box>

      {/* One fixed stage for every view and scope, so nothing below it moves. */}
      <Box
        sx={{
          height: { xs: "clamp(320px, 60vh, 544px)", sm: 544 }, overflow: "auto", borderRadius: 2,
          border: "1px solid", borderColor: "divider", bgcolor: "background.paper",
        }}
      >
        {scope === "mine" && <OwnCalendarPane myUserId={myUserId} createRequest={createRequest} calendarsVersion={calendarsVersion} {...paneProps} />}
        {scope === "paralegals" && <ParalegalsResourceView myUserId={myUserId} createRequest={createRequest} {...paneProps} />}
        {scope === "lawyers" && <LawyersResourceView lawyerId={lawyerId} onLawyers={onLawyers} {...paneProps} />}
      </Box>

      <ConnectedCalendarsDialog
        open={calendarsOpen}
        audience="staff"
        onClose={() => setCalendarsOpen(false)}
        onChange={() => setCalendarsVersion((n) => n + 1)}
      />

      {isMobile && (actions || lawyerPicker) && (
        <Box
          sx={{
            position: "sticky", bottom: 0, mt: 1.5, mx: -2, px: 2, py: 1.5,
            bgcolor: "background.default", borderTop: "1px solid", borderColor: "divider",
          }}
        >
          {actions || lawyerPicker}
        </Box>
      )}
    </Box>
  );
};

/**
 * The `schedule` tab's Admin Calendar — shared by Super Admin (Host) and Paralegal.
 * Host scopes across their own calendar, the paralegal roster and the lawyer roster;
 * a Paralegal sees only their own (a single person's calendar has no resource axis).
 */
const AdminCalendar: React.FC = () => {
  const accessToken = useTokenState((state) => state.accessToken);
  const myUserId = useMemo(() => getCurrentUserId(accessToken), [accessToken]);
  const role = getActiveAuthContext();

  return (
    <AdminCalendarShell
      myUserId={myUserId}
      scopes={role === "paralegal" ? ["mine"] : ["mine", "paralegals", "lawyers"]}
      ownTasks={role === "paralegal"}
      // A paralegal only ever sees their own calendar, so calling it the admin calendar
      // would misdescribe it.
      title={role === "paralegal" ? "My calendar" : "Admin calendar"}
    />
  );
};

export default AdminCalendar;