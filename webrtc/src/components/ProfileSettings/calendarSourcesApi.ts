import api from '../Utils/apiClient';

/** Which reader the server uses for the link. Fixed once the calendar is connected. */
export type CalendarFormat = 'ics' | 'csv' | 'json';

/** A calendar the lawyer connected. The server never sends the link back, only its host. */
export interface CalendarSource {
  id: number;
  label: string;
  host: string | null;
  timezone: string;
  detail: 'busy' | 'full';
  format: CalendarFormat;
  enabled: boolean;
  last_attempt_at: string | null;
  /** Last fully successful read; the "last synced" status is computed from this. */
  last_ok_at: string | null;
  /** Short code of the last failed read; null once a read succeeds. */
  last_error: string | null;
  created_at: string;
}

export interface NewCalendarSource {
  url: string;
  label?: string;
  timezone?: string;
  detail?: 'busy' | 'full';
  format?: CalendarFormat;
}

const BASE = '/api/calendar_sources';

/** Only a positive whole number may reach the API path. */
function sourcePath(id: number): string {
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid calendar id');
  return `${BASE}/${id}`;
}

export async function listCalendarSources(): Promise<CalendarSource[]> {
  const { data } = await api.get<CalendarSource[]>(BASE);
  return data;
}

export async function addCalendarSource(body: NewCalendarSource): Promise<CalendarSource> {
  const { data } = await api.post<CalendarSource>(BASE, body);
  return data;
}

export async function removeCalendarSource(id: number): Promise<void> {
  await api.delete(sourcePath(id));
}
