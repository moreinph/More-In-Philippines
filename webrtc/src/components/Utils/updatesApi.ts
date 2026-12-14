// Fetches what the Updates tab shows: this server's version, newer releases and their notes.
// It fails with the server's own error message. This runs when the Host opens Updates; they would
// report the tab not loading.
import api from './apiClient';

export type UpdatesStatus = 'up_to_date' | 'available' | 'off' | 'unreachable' | 'not_checked';
export type UpdatesOffReason = 'not_a_release' | 'no_registry' | 'private_registry';

/** Wire contract of `GET /api/host/updates` (`api/release_updates.rs`); change one, change both. */
export interface UpdatesSnapshot {
  status: UpdatesStatus;
  off_reason: UpdatesOffReason | null;
  running: string | null;
  latest: string | null;
  /** Newest first. `notes` is null for a release published without any. */
  newer: { version: string; notes: string | null }[];
  checked_at: string | null;
}

export async function getUpdates(): Promise<UpdatesSnapshot> {
  const { data } = await api.get<UpdatesSnapshot>('/api/host/updates');
  return data;
}
