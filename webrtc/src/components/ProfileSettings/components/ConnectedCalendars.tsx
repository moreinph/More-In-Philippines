import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert, Autocomplete, Box, Button, Chip, CircularProgress, Dialog,
  DialogActions, DialogContent, DialogContentText, DialogTitle, IconButton, MenuItem, Stack,
  TextField, Tooltip, Typography,
} from "@mui/material";
import DeleteOutlinedIcon from "@mui/icons-material/DeleteOutlined";
import EventAvailableIcon from "@mui/icons-material/EventAvailable";
import RefreshIcon from "@mui/icons-material/Refresh";

import { extractApiError, extractApiErrorCode } from "../../Utils/apiClient";
import { getUserTimeZone } from "../../Calendar/timezone";
import {
  addCalendarSource, listCalendarSources, removeCalendarSource, type CalendarFormat, type CalendarSource,
} from "../calendarSourcesApi";
import { sourceStatus } from "../calendarSourceStatus";

/** While a new calendar waits for its first read, check back this often. */
const WAITING_POLL_MS = 20 * 1000;

export const CALENDARS_INTRO =
  "Connect the calendar you already use. MoreInLaw checks it every few minutes, and clients can't book a time " +
  "that is already taken there. MoreInLaw only reads it; nothing is changed in your calendar.";

/** For the Host and paralegals: their calendar is shown in My Calendar and blocks no booking. */
export const STAFF_CALENDARS_INTRO =
  "Connect the calendar you already use. MoreInLaw checks it every few minutes and shows those times in " +
  "My Calendar. MoreInLaw only reads it; nothing is changed in your calendar.";

const labelSx = {
  fontSize: "0.75rem", fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5,
  color: "text.secondary",
} as const;

const LINK_HELP: Record<CalendarFormat, { placeholder: string; help: string }> = {
  ics: {
    placeholder: "https://calendar.google.com/calendar/ical/…/basic.ics",
    help:
      "Use the calendar's iCal (.ics) link. In Google Calendar: Settings → your calendar → " +
      "\"Secret address in iCal format\". In Outlook: Settings → Calendar → Shared calendars → " +
      "Publish a calendar → ICS. Keep this link private: anyone who has it can see your calendar.",
  },
  csv: {
    placeholder: "https://example.com/appointments.csv",
    help:
      "A link to a spreadsheet saved as CSV, one appointment per row, with columns named start and end " +
      "(id, title and timezone are optional). Keep this link private.",
  },
  json: {
    placeholder: "https://example.com/api/appointments",
    help:
      "A link that returns a JSON list of appointments, each with start and end (id, title and timezone " +
      "are optional). Ask your website's developer for it. Keep this link private.",
  },
};

const FORMAT_CHIP: Partial<Record<CalendarFormat, string>> = { csv: "CSV", json: "JSON" };

/** `Intl.supportedValuesOf` is newer than the TypeScript lib this project targets. */
function timeZones(own: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const all = intl.supportedValuesOf?.("timeZone") ?? [];
  return Array.from(new Set([own, "UTC", ...all]));
}

interface Props {
  /** Fires when the set of blocked times may have changed: a calendar was added or removed, or one
   *  finished a sync. The Schedule page uses it to redraw while this stays open. */
  onChange?: () => void;
  /** The Schedule dialog already has a title and intro of its own. */
  hideIntro?: boolean;
  /** `staff` is the Host or a paralegal: their times show in My Calendar and block no booking. */
  audience?: "lawyer" | "staff";
}

/**
 * Lets a lawyer connect the calendar they already keep (Google Calendar, Outlook, or a spreadsheet
 * or appointment list on a firm's website, as an ICS, CSV or JSON link). MoreInLaw reads it every
 * few minutes and blocks those times for bookings. A link in the wrong format shows a sync warning
 * on the calendar instead of blocking any time.
 * Shared by Profile → Calendars and the Schedule page's "Add calendar" dialog.
 */
export default function ConnectedCalendars({ onChange, hideIntro = false, audience = "lawyer" }: Props) {
  const staff = audience === "staff";
  const [sources, setSources] = useState<CalendarSource[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const ownZone = useMemo(() => getUserTimeZone(), []);
  const zones = useMemo(() => timeZones(ownZone), [ownZone]);
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [timezone, setTimezone] = useState(ownZone);
  const [detail, setDetail] = useState<"busy" | "full">("busy");
  const [format, setFormat] = useState<CalendarFormat>("ics");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const [removing, setRemoving] = useState<CalendarSource | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  // Held in refs so the poll timer never restarts just because the parent re-rendered.
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  const lastSeenSync = useRef<Map<number, string | null>>(new Map());
  const noteSyncs = useCallback((list: CalendarSource[], announce: boolean) => {
    const seen = lastSeenSync.current;
    let synced = false;
    for (const s of list) {
      if (seen.has(s.id) && seen.get(s.id) !== s.last_ok_at) synced = true;
      seen.set(s.id, s.last_ok_at);
    }
    if (announce && synced) onChangeRef.current?.();
  }, []);

  const load = useCallback(async () => {
    try {
      const list = await listCalendarSources();
      noteSyncs(list, true);
      setSources(list);
      setLoadError(null);
    } catch (e: unknown) {
      setLoadError(extractApiError(e));
    } finally {
      setNow(Date.now());
    }
  }, [noteSyncs]);

  useEffect(() => {
    let cancelled = false;
    listCalendarSources()
      .then((list) => {
        if (cancelled) return;
        noteSyncs(list, false);
        setSources(list);
      })
      .catch((e: unknown) => !cancelled && setLoadError(extractApiError(e)));
    return () => {
      cancelled = true;
    };
  }, [noteSyncs]);

  // A new calendar is read within a minute; check back until it has synced or failed.
  const waiting = sources?.some((s) => !s.last_ok_at && !s.last_error) ?? false;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(load, WAITING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waiting, load]);

  const add = async () => {
    setAdding(true);
    setAddError(null);
    try {
      const created = await addCalendarSource({
        url: url.trim(),
        label: label.trim() || undefined,
        timezone,
        detail,
        format,
      });
      lastSeenSync.current.set(created.id, created.last_ok_at);
      setSources((prev) => [...(prev ?? []), created]);
      onChangeRef.current?.();
      setUrl("");
      setLabel("");
      setDetail("busy");
      setFormat("ics");
    } catch (e: unknown) {
      setAddError(
        extractApiErrorCode(e) === "calendar_limit"
          ? "You can connect up to 5 calendars. Remove one to add another."
          : extractApiError(e),
      );
    } finally {
      setAdding(false);
    }
  };

  const confirmRemove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await removeCalendarSource(removing.id);
      setSources((prev) => (prev ?? []).filter((s) => s.id !== removing.id));
      setRemoving(null);
      onChangeRef.current?.();
    } catch (e: unknown) {
      setRemoveError(extractApiError(e));
    } finally {
      setRemoveBusy(false);
    }
  };

  return (
    <>
        <Stack spacing={3}>
          {!hideIntro && (
            <Box>
              <Typography variant="h6" sx={{ fontWeight: 700 }}>
                Connected calendars
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {staff ? STAFF_CALENDARS_INTRO : CALENDARS_INTRO}
              </Typography>
            </Box>
          )}

          <Box>
            <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 1 }}>
              <Typography sx={labelSx}>Your calendars</Typography>
              <Tooltip title="Refresh">
                <span>
                  <IconButton size="small" aria-label="Refresh" onClick={load} disabled={sources === null && !loadError}>
                    <RefreshIcon fontSize="small" />
                  </IconButton>
                </span>
              </Tooltip>
            </Stack>

            {sources === null && !loadError && (
              <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <CircularProgress size={18} />
                <Typography variant="body2" color="text.secondary">Loading your calendars…</Typography>
              </Stack>
            )}
            {loadError && <Alert severity="error">{loadError}</Alert>}
            {sources?.length === 0 && (
              <Typography variant="body2" color="text.secondary">
                No calendars connected yet. Add one below.
              </Typography>
            )}
            {sources && sources.length > 0 && (
              <Stack spacing={1.5}>
                {sources.map((s) => {
                  const status = sourceStatus(s, now);
                  return (
                    <Box
                      key={s.id}
                      sx={{ border: 1, borderColor: "divider", borderRadius: 2, p: 1.5 }}
                    >
                      <Stack direction="row" spacing={1.5} sx={{ alignItems: "flex-start" }}>
                        <EventAvailableIcon color="action" sx={{ mt: 0.25 }} />
                        <Box sx={{ flex: 1, minWidth: 0 }}>
                          <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
                            <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                              {s.label}
                            </Typography>
                            <Chip
                              size="small"
                              label={s.detail === "full" ? "Shows titles" : "Busy only"}
                              variant="outlined"
                            />
                            {FORMAT_CHIP[s.format] && (
                              <Chip size="small" label={FORMAT_CHIP[s.format]} variant="outlined" />
                            )}
                          </Stack>
                          <Typography variant="body2" color="text.secondary" sx={{ wordBreak: "break-all" }}>
                            {s.host ?? "Calendar link"} · {s.timezone}
                          </Typography>
                          {status.kind === "waiting" && (
                            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mt: 0.5 }}>
                              <CircularProgress size={12} />
                              <Typography variant="caption" color="text.secondary">
                                Waiting for the first sync…
                              </Typography>
                            </Stack>
                          )}
                          {status.kind === "ok" && (
                            <Typography variant="caption" color="text.secondary">
                              {status.text}
                            </Typography>
                          )}
                          {status.kind === "warning" && (
                            <Alert severity="warning" sx={{ mt: 1 }}>
                              {status.text}
                            </Alert>
                          )}
                        </Box>
                        <Tooltip title="Remove">
                          <IconButton
                            size="small"
                            aria-label={`Remove ${s.label}`}
                            onClick={() => {
                              setRemoveError(null);
                              setRemoving(s);
                            }}
                          >
                            <DeleteOutlinedIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </Stack>
                    </Box>
                  );
                })}
              </Stack>
            )}
          </Box>

          <Box component="form" onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <Typography sx={{ ...labelSx, mb: 1 }}>Add a calendar</Typography>
            <Stack spacing={2}>
              <TextField
                select
                size="small"
                label="Format"
                value={format}
                onChange={(e) => setFormat(e.target.value as CalendarFormat)}
              >
                <MenuItem value="ics">Calendar link (ICS): Google Calendar, Outlook</MenuItem>
                <MenuItem value="csv">Spreadsheet (CSV)</MenuItem>
                <MenuItem value="json">Appointment list (JSON)</MenuItem>
              </TextField>
              <TextField
                size="small"
                label="Calendar link"
                placeholder={LINK_HELP[format].placeholder}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
                fullWidth
                autoComplete="off"
                helperText={LINK_HELP[format].help}
              />
              <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
                <TextField
                  size="small"
                  label="Name (optional)"
                  placeholder="Calendar"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  slotProps={{ htmlInput: { maxLength: 60 } }}
                  sx={{ flex: 1 }}
                />
                <Autocomplete
                  size="small"
                  options={zones}
                  value={timezone}
                  onChange={(_, v) => v && setTimezone(v)}
                  disableClearable
                  sx={{ flex: 1 }}
                  renderInput={(params) => (
                    <TextField {...params} label="Time zone" helperText="Used for events that don't say their own" />
                  )}
                />
              </Stack>
              <TextField
                select
                size="small"
                label="What MoreInLaw keeps"
                value={detail}
                onChange={(e) => setDetail(e.target.value as "busy" | "full")}
                helperText={
                  detail === "full"
                    ? "Event titles and meeting links are shown only to you on your schedule. Clients only see that the time is taken."
                    : "Only the start and end of each event. Clients only see that the time is taken."
                }
              >
                <MenuItem value="busy">Busy times only</MenuItem>
                <MenuItem value="full">Titles and meeting links too</MenuItem>
              </TextField>
              {addError && <Alert severity="error">{addError}</Alert>}
              <Button
                type="submit"
                variant="contained"
                disabled={adding || !url.trim()}
                sx={{ alignSelf: "flex-start", textTransform: "none" }}
              >
                {adding ? "Connecting…" : "Connect calendar"}
              </Button>
            </Stack>
          </Box>
        </Stack>

      <Dialog open={removing !== null} onClose={() => !removeBusy && setRemoving(null)}>
        <DialogTitle>Remove {removing?.label}?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            MoreInLaw will stop reading this calendar, and its times will no longer {staff ? "show in My Calendar" : "block bookings"}.
            Your calendar itself is not changed.
          </DialogContentText>
          {removeError && <Alert severity="error" sx={{ mt: 2 }}>{removeError}</Alert>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemoving(null)} disabled={removeBusy} sx={{ textTransform: "none" }}>
            Cancel
          </Button>
          <Button color="error" variant="contained" onClick={confirmRemove} disabled={removeBusy} sx={{ textTransform: "none" }}>
            {removeBusy ? "Removing…" : "Remove"}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
