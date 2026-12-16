import api from "../../Utils/apiClient";

/** A row from `GET /db_api/admin/schedule/events` — see `AdminCalendarEvent` (Rust). */
export interface AdminCalendarEventResponse {
  id: number;
  owner_user_id: number;
  assignee_user_id: number | null;
  created_by_user_id: number;
  start_time: string;
  end_time: string;
  status: "active" | "cancelled";
  event_type: "unavailable" | "note" | "task";
  task_status: "pending" | "in_progress" | "done" | null;
  title: string | null;
  description: string | null;
  reason: string | null;
}

export type TaskStatus = "pending" | "in_progress" | "done";

/** The dates on screen, half-open: an event is in it when it ends after `start` and begins before `end`. */
export interface CalendarWindow {
  start: Date;
  end: Date;
}

export async function fetchAdminCalendarEvents(
  scope: "own" | "all",
  window: CalendarWindow,
): Promise<AdminCalendarEventResponse[]> {
  const { data } = await api.get<AdminCalendarEventResponse[]>("/db_api/admin/schedule/events", {
    params: { scope, from: window.start.toISOString(), to: window.end.toISOString() },
  });
  return data;
}

/** A time from the caller's own connected calendar, from `GET /db_api/admin/schedule/external`. */
export interface ExternalBlock {
  id: number;
  start_time: string;
  end_time: string;
  title: string | null;
}

/** The caller's own connected-calendar times for the dates on screen. Read-only. */
export async function fetchExternalBlocks(window: CalendarWindow): Promise<ExternalBlock[]> {
  const { data } = await api.get<ExternalBlock[]>("/db_api/admin/schedule/external", {
    params: { from: window.start.toISOString(), to: window.end.toISOString() },
  });
  return data;
}

export interface NewOwnEventBody {
  start_time: string;
  end_time: string;
  title: string;
  description?: string;
}

/** Host or Paralegal creating their own personal event (not a task assignment). */
export async function createOwnEvent(body: NewOwnEventBody): Promise<{ id: number }> {
  const { data } = await api.post<{ id: number }>("/db_api/admin/schedule/events", body);
  return data;
}

export interface AssignTaskBody {
  assignee_user_id: number;
  start_time: string;
  end_time: string;
  title: string;
  description?: string;
}

export async function assignTask(body: AssignTaskBody): Promise<{ id: number }> {
  const { data } = await api.post<{ id: number }>("/db_api/admin/schedule/tasks", body);
  return data;
}

export interface UpdateAdminCalendarEventBody {
  start_time?: string;
  end_time?: string;
  title?: string;
  description?: string;
}

export async function updateAdminCalendarEvent(id: number, body: UpdateAdminCalendarEventBody): Promise<void> {
  await api.patch(`/db_api/admin/schedule/events/${id}`, body);
}

export async function deleteAdminCalendarEvent(id: number): Promise<void> {
  await api.delete(`/db_api/admin/schedule/events/${id}`);
}

export async function updateTaskStatus(id: number, task_status: TaskStatus): Promise<void> {
  await api.patch(`/db_api/admin/schedule/events/${id}/status`, { task_status });
}