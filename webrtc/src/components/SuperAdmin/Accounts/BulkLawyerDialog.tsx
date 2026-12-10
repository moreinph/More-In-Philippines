// Lets the Host upload a list of lawyers and create an account waiting for each to claim.
// A file that will not load, rows skipped for no clear reason or a stalled upload point here.
// This runs when the Host presses Add lawyers in bulk under Lawyer accounts in the Accounts tab.

import { useState } from "react";
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  LinearProgress,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import api, { extractApiError } from "../../Utils/apiClient";
import type { ClaimCodeRow, SplitMode } from "../../Utils/claimZip";
import { parseCsv } from "../../Utils/csv";
import { safeFileName } from "../../Utils/downloadFile";
import ClaimCodesResult from "./ClaimCodesResult";

interface Props {
  open: boolean;
  onClose: () => void;
}

interface UploadRow {
  line: number;
  full_name: string;
  group: string | null;
  email: string | null;
}

interface Rejected {
  line: number;
  message: string;
}

interface AddAccountsResponse {
  created: { row: number; account_id: number; code: string; expires_at: string }[];
  rejected: { row: number; code: string; message: string }[];
}

// The server's limits (structs/lawyer_batches.rs): checked here too so the Host sees every problem
// before any account exists, and so duplicates across 1,000-row chunks, which the server cannot
// see, are caught.
const CHUNK = 1_000;
const MAX_ROWS = 10_000;
const MAX_NAME_LEN = 200;
const SHOWN_REJECTS = 100;

const NAME_HEADERS = ["full_name", "full name", "name"];
const GROUP_HEADERS = ["group", "group_label", "chapter"];
const EMAIL_HEADERS = ["email", "e-mail", "email address"];

const n = (x: number) => x.toLocaleString("en-US");
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;
const blankToNull = (s: string | undefined) => s?.trim() || null;

function looksLikeEmail(e: string) {
  const at = e.indexOf("@");
  if (at < 1 || e.length > 254 || /\s/.test(e)) return false;
  const domain = e.slice(at + 1).split(".");
  return !domain.join(".").includes("@") && domain.length >= 2 && domain.every(Boolean);
}

function readUpload(text: string): { rows: UploadRow[]; rejected: Rejected[] } | { error: string } {
  const [header, ...body] = parseCsv(text).filter((r) => r.some((c) => c.trim()));
  if (!header) return { error: "The file is empty." };
  const cols = header.map((h) => h.trim().toLowerCase());
  const col = (names: string[]) => cols.findIndex((c) => names.includes(c));
  const [ni, gi, ei] = [col(NAME_HEADERS), col(GROUP_HEADERS), col(EMAIL_HEADERS)];
  if (ni < 0) return { error: "The file needs a column named full_name. The group and email columns are optional." };
  if (body.length > MAX_ROWS) {
    return { error: `A batch holds at most 10,000 accounts and this file has ${n(body.length)}. Split it into several files.` };
  }

  const rows: UploadRow[] = [];
  const rejected: Rejected[] = [];
  const seen = new Set<string>();
  body.forEach((cells, i) => {
    const line = i + 2;
    const full_name = (cells[ni] ?? "").split(/\s+/).filter(Boolean).join(" ");
    const email = blankToNull(cells[ei]);
    const key = `${full_name.toLowerCase()}\n${email?.toLowerCase() ?? ""}`;
    if (!full_name) rejected.push({ line, message: "The name is empty." });
    else if ([...full_name].length > MAX_NAME_LEN) rejected.push({ line, message: "The name is longer than 200 characters." });
    else if (email && !looksLikeEmail(email)) rejected.push({ line, message: "The email address is not valid." });
    else if (seen.has(key)) rejected.push({ line, message: "The same name and email appear earlier in this upload." });
    else {
      seen.add(key);
      rows.push({ line, full_name, group: blankToNull(cells[gi]), email });
    }
  });
  return { rows, rejected };
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

function BulkLawyerDialog({ open, onClose }: Props) {
  const [label, setLabel] = useState("");
  const [fileName, setFileName] = useState("");
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [rejected, setRejected] = useState<Rejected[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [splitBy, setSplitBy] = useState<"rows" | "group">("rows");
  const [partSize, setPartSize] = useState("500");
  const [creating, setCreating] = useState(false);
  const [done, setDone] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [codes, setCodes] = useState<ClaimCodeRow[] | null>(null);

  const mode: SplitMode = splitBy === "group" ? { by: "group" } : { by: "rows", size: Math.max(1, Number(partSize) || 500) };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name);
    setFailure(null);
    let result: ReturnType<typeof readUpload>;
    try {
      result = readUpload(await readFile(file));
    } catch {
      result = { error: "The file could not be read. Save it as CSV and try again." };
    }
    if ("error" in result) {
      setFileError(result.error);
      setRows([]);
      setRejected([]);
    } else {
      setFileError(null);
      setRows(result.rows);
      setRejected(result.rejected);
    }
  };

  const create = async () => {
    setCreating(true);
    setFailure(null);
    setDone(0);
    const made: ClaimCodeRow[] = [];
    let error: string | null = null;
    try {
      const { data } = await api.post<{ batch_id: number }>("/api/host/lawyer_batches", { label: label.trim() });
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const resp = await api.post<AddAccountsResponse>(`/api/host/lawyer_batches/${data.batch_id}/accounts`, {
          rows: chunk.map(({ full_name, group, email }) => ({ full_name, group, email })),
        });
        for (const c of resp.data.created) {
          const r = chunk[c.row];
          made.push({ full_name: r.full_name, group_label: r.group, email: r.email, code: c.code, expires_at: c.expires_at });
        }
        setDone(made.length);
      }
    } catch (err) {
      error = extractApiError(err);
    }
    setCreating(false);
    if (error && made.length === 0) {
      setFailure(error);
      return;
    }
    if (error) {
      const next = rows[made.length];
      setFailure(
        `Only ${n(made.length)} of ${n(rows.length)} accounts were created: ${error} ` +
          `Rows from line ${next ? n(next.line) : "?"} of the file on were not created; upload those as a new batch.`,
      );
    }
    setCodes(made);
  };

  if (codes) {
    return (
      <Dialog open={open} maxWidth="md" fullWidth>
        <DialogTitle>Claim codes for {label.trim()}</DialogTitle>
        <DialogContent>
          {failure && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {failure}
            </Alert>
          )}
          <ClaimCodesResult rows={codes} mode={mode} zipName={`claim-codes-${safeFileName(label)}.zip`} onDone={onClose} />
        </DialogContent>
      </Dialog>
    );
  }

  const canCreate = !creating && rows.length > 0 && label.trim().length > 0 && !fileError;

  return (
    <Dialog open={open} onClose={creating ? undefined : onClose} maxWidth="md" fullWidth>
      <DialogTitle>Add lawyers in bulk</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField
            label="Batch name"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            helperText="For example the chapter or event. Shown in the list of batches."
            slotProps={{ htmlInput: { maxLength: MAX_NAME_LEN } }}
            disabled={creating}
          />

          <Box>
            <Button variant="outlined" component="label" disabled={creating}>
              Choose CSV file
              <input
                hidden
                type="file"
                accept=".csv,text/csv"
                aria-label="CSV file"
                onChange={(e) => onFile(e.target.files?.[0])}
              />
            </Button>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
              {fileName || "Columns: full_name (required), group and email (optional). Up to 10,000 rows."}
            </Typography>
          </Box>

          {fileError && <Alert severity="error">{fileError}</Alert>}

          {!fileError && fileName && (
            <Box>
              <Typography>
                {plural(rows.length, "account")} ready to create.
                {rejected.length > 0 && ` ${plural(rejected.length, "row")} will be skipped:`}
              </Typography>
              {rejected.length > 0 && (
                <Box sx={{ maxHeight: 200, overflowY: "auto", mt: 1, border: 1, borderColor: "divider", borderRadius: 1 }}>
                  {rejected.slice(0, SHOWN_REJECTS).map((r) => (
                    <Stack key={r.line} direction="row" spacing={1} sx={{ px: 1.5, py: 0.5 }}>
                      <Typography variant="body2" color="text.secondary" sx={{ minWidth: 72 }}>
                        Line {n(r.line)}
                      </Typography>
                      <Typography variant="body2">{r.message}</Typography>
                    </Stack>
                  ))}
                  {rejected.length > SHOWN_REJECTS && (
                    <Typography variant="body2" color="text.secondary" sx={{ px: 1.5, py: 0.5 }}>
                      and {plural(rejected.length - SHOWN_REJECTS, "more row")}.
                    </Typography>
                  )}
                </Box>
              )}
            </Box>
          )}

          {rows.length > 0 && (
            <Box>
              <Typography variant="subtitle2">Split the download</Typography>
              <RadioGroup value={splitBy} onChange={(e) => setSplitBy(e.target.value as "rows" | "group")}>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                  <FormControlLabel value="rows" control={<Radio />} label="Lawyers per part" disabled={creating} />
                  <TextField
                    size="small"
                    type="number"
                    value={partSize}
                    onChange={(e) => setPartSize(e.target.value)}
                    slotProps={{ htmlInput: { min: 1, "aria-label": "Lawyers per part" } }}
                    disabled={creating || splitBy !== "rows"}
                    sx={{ width: 110 }}
                  />
                </Stack>
                <FormControlLabel value="group" control={<Radio />} label="One part per group" disabled={creating} />
              </RadioGroup>
            </Box>
          )}

          {creating && (
            <Box>
              <LinearProgress variant="determinate" value={(done / rows.length) * 100} />
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                Created {n(done)} of {n(rows.length)}. Keep this page open.
              </Typography>
            </Box>
          )}

          {failure && <Alert severity="error">{failure}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={creating}>
          Cancel
        </Button>
        {rows.length > 0 && !fileError && (
          <Button variant="contained" onClick={create} disabled={!canCreate}>
            Create {plural(rows.length, "account")}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

export default BulkLawyerDialog;
