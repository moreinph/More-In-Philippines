// Lists the lawyer accounts the Host created in bulk, and who has claimed theirs.
// A missing lawyer, a wrong status or a code that will not reissue or revoke points here.
// This runs when the Host opens Lawyer accounts in the Accounts tab.

import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogContent,
  DialogTitle,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import type { Theme } from "@mui/material/styles";
import api, { extractApiError } from "../../Utils/apiClient";
import { showAlert } from "../../Utils/AlertContext";
import type { ClaimCodeRow } from "../../Utils/claimZip";
import { downloadBlob } from "../../Utils/downloadFile";
import { Pager, SectionRule } from "../hostChrome";
import BulkLawyerDialog from "./BulkLawyerDialog";
import ClaimCodesResult from "./ClaimCodesResult";

interface Batch {
  id: number;
  label: string;
  total: number;
}

interface Account {
  id: number;
  batch_id: number;
  full_name: string;
  group_label: string | null;
  status: "awaiting" | "claimed" | "expired" | "revoked";
  roll_conflict: boolean;
  roll_source: "ibp" | "typed" | null;
  ibp_name_mismatch: string | null;
  code_expires_at: string;
  claimed_at: string | null;
}

interface AccountPage {
  items: Account[];
  total: number;
}

interface Outbox {
  pending: number;
  in_flight: number;
  partial: number;
  relay_retries: number;
}

interface Reissued {
  full_name: string;
  group_label: string | null;
  email: string | null;
  code: string;
  expires_at: string;
}

const BASE = "/api/host/lawyer_batches";
const PAGE_SIZES = [10, 50, 100];
const STATUSES: [string, string][] = [
  ["", "All"],
  ["awaiting", "Awaiting"],
  ["claimed", "Claimed"],
  ["expired", "Expired"],
  ["revoked", "Revoked"],
  ["roll_conflict", "Roll conflict"],
  ["roll_unverified", "Roll number not verified"],
  ["name_mismatch", "Name differs from IBP"],
];
const STATUS_LABEL: Record<Account["status"], string> = {
  awaiting: "Awaiting",
  claimed: "Claimed",
  expired: "Expired",
  revoked: "Revoked",
};
const STATUS_COLOR = { awaiting: "info", claimed: "success", expired: "warning", revoked: "default" } as const;
const SEARCH_DELAY_MS = 300;

// Below sm the table would scroll sideways and hide Reissue/Revoke, so each row stacks as a card.
// A media query, not { xs: … } values: an xs-only value applies at every width and strips the table's padding.
const phoneCards = (theme: Theme) => ({
  [theme.breakpoints.down("sm")]: {
    "& thead, & td.lawyer-unclaimed, & td.lawyer-no-actions": { display: "none" },
    "& tbody tr": { display: "block", py: 1, borderBottom: 1, borderColor: "divider" },
    "& tbody td": { display: "block", border: 0, py: 0.25, px: 0 },
    "& td.lawyer-name": { fontWeight: 600 },
    "& td.lawyer-claimed::before": { content: '"Claimed "' },
    "& td.lawyer-actions": { textAlign: "left" },
  },
});

const n = (x: number) => x.toLocaleString("en-US");
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "—");

function LawyerAccountsPanel() {
  const isPhone = useMediaQuery(useTheme().breakpoints.down("sm"));
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [outbox, setOutbox] = useState<Outbox | null>(null);
  const [data, setData] = useState<AccountPage | null>(null);
  const [page, setPage] = useState(0);
  const [limit, setLimit] = useState(50);
  const [status, setStatus] = useState("");
  const [batch, setBatch] = useState("");
  const [group, setGroup] = useState("");
  const [name, setName] = useState("");
  const [query, setQuery] = useState({ name: "", group: "" });
  const [sort, setSort] = useState("name");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [reissued, setReissued] = useState<ClaimCodeRow[] | null>(null);

  // Typing a name or group searches once the Host pauses, not on every key.
  useEffect(() => {
    const t = setTimeout(() => setQuery({ name: name.trim(), group: group.trim() }), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [name, group]);

  const params = useCallback(
    () => ({
      page: page + 1,
      limit,
      sort,
      ...(status && { status }),
      ...(batch && { batch: Number(batch) }),
      ...(query.name && { q: query.name }),
      ...(query.group && { group: query.group }),
    }),
    [page, limit, sort, status, batch, query],
  );

  const loadSummary = useCallback(async () => {
    try {
      const [b, o] = await Promise.all([
        api.get<{ enabled: boolean; batches: Batch[] }>(BASE),
        api.get<Outbox>(`${BASE}/outbox`),
      ]);
      setEnabled(b.data.enabled);
      setBatches(b.data.batches);
      setOutbox(o.data);
    } catch (err) {
      showAlert(extractApiError(err), "danger");
    }
  }, []);

  const loadPage = useCallback(async () => {
    try {
      const resp = await api.get<AccountPage>(`${BASE}/accounts`, { params: params() });
      setData(resp.data);
    } catch (err) {
      showAlert(extractApiError(err), "danger");
    }
  }, [params]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    loadPage();
  }, [loadPage]);

  const filterChange = (set: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    setPage(0);
  };

  const showReissued = (rows: Reissued[]) =>
    setReissued(
      rows.map((r) => ({ full_name: r.full_name, group_label: r.group_label, email: r.email, code: r.code, expires_at: r.expires_at })),
    );

  const reissue = async (body: object) => {
    try {
      const resp = await api.post<{ reissued: Reissued[]; skipped: number[] }>(`${BASE}/accounts/reissue`, body);
      if (resp.data.reissued.length === 0) {
        showAlert("Nothing to reissue: those accounts are already claimed or revoked.", "info");
        return;
      }
      showReissued(resp.data.reissued);
    } catch (err) {
      showAlert(extractApiError(err), "danger");
    }
  };

  const reissueBatch = () => {
    const label = batches.find((b) => String(b.id) === batch)?.label ?? "this batch";
    if (window.confirm(`Give every unclaimed account in ${label} a new code? Their old codes stop working.`)) {
      reissue({ batch: Number(batch), all_unclaimed: true });
    }
  };

  const revoke = async (a: Account) => {
    if (!window.confirm(`Revoke ${a.full_name}'s code for good? It cannot be reissued afterwards.`)) return;
    try {
      await api.post(`${BASE}/accounts/${a.id}/revoke`);
      showAlert(`${a.full_name}'s code is revoked.`, "success");
      loadPage();
      loadSummary();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
    }
  };

  const exportCsv = async () => {
    try {
      const filters: Record<string, unknown> = { ...params() };
      delete filters.page;
      delete filters.limit;
      const resp = await api.get<Blob>(`${BASE}/accounts/export`, { params: filters, responseType: "blob" });
      downloadBlob(resp.data, "lawyer-accounts.csv");
    } catch (err) {
      showAlert(extractApiError(err), "danger");
    }
  };

  const pageCount = data ? Math.ceil(data.total / limit) : 0;
  const waiting = outbox ? outbox.pending + outbox.in_flight : 0;

  return (
    <Box>
      <SectionRule
        label="Lawyer accounts"
        right={
          enabled ? (
            <Button
              variant="contained"
              onClick={() => setUploadOpen(true)}
              aria-label={isPhone ? "Add lawyers in bulk" : undefined}
              sx={{ textTransform: "none", minHeight: 44, whiteSpace: "nowrap" }}
            >
              {isPhone ? "+ Add in bulk" : "+ Add lawyers in bulk"}
            </Button>
          ) : undefined
        }
      />

      {enabled === false && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Bulk lawyer accounts are switched off on this server. Whoever runs it must set the claim code key first.
        </Alert>
      )}

      {outbox && (
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          {waiting === 0
            ? "No badges waiting to publish. The next wave of codes can go out."
            : `${n(waiting)} badge${waiting === 1 ? "" : "s"} waiting to publish. Hand out the next wave once this reads 0.`}
          {outbox.relay_retries > 0 && ` ${n(outbox.relay_retries)} relay deliveries will be retried.`}
        </Typography>
      )}

      <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5} useFlexGap sx={{ mb: 2, flexWrap: "wrap" }}>
        <TextField size="small" label="Name starts with" value={name} onChange={filterChange(setName)} sx={{ width: { sm: 170 } }} />
        <TextField size="small" label="Group" value={group} onChange={filterChange(setGroup)} sx={{ width: { sm: 170 } }} />
        <TextField id="lawyer-batch" size="small" select label="Batch" value={batch} onChange={filterChange(setBatch)} slotProps={{ select: { native: true }, inputLabel: { shrink: true } }} sx={{ minWidth: 160 }}>
          <option value="">All batches</option>
          {batches.map((b) => (
            <option key={b.id} value={String(b.id)}>
              {b.label} ({n(b.total)})
            </option>
          ))}
        </TextField>
        <TextField id="lawyer-status" size="small" select label="Status" value={status} onChange={filterChange(setStatus)} slotProps={{ select: { native: true }, inputLabel: { shrink: true } }} sx={{ minWidth: 160 }}>
          {STATUSES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </TextField>
        <TextField id="lawyer-sort" size="small" select label="Sort" value={sort} onChange={filterChange(setSort)} slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}>
          <option value="name">Name</option>
          <option value="created">Newest</option>
        </TextField>
        <TextField
          id="lawyer-page-size"
          size="small"
          select
          label="Rows per page"
          value={String(limit)}
          onChange={(e) => {
            setLimit(Number(e.target.value));
            setPage(0);
          }}
          slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
          sx={{ minWidth: 130 }}
        >
          {PAGE_SIZES.map((s) => (
            <option key={s} value={String(s)}>
              {s}
            </option>
          ))}
        </TextField>
      </Stack>

      <Stack direction="row" spacing={1} sx={{ mb: 1 }}>
        <Button size="small" onClick={exportCsv} sx={{ textTransform: "none" }}>
          Export list (CSV, no codes)
        </Button>
        {batch && enabled && (
          <Button size="small" onClick={reissueBatch} sx={{ textTransform: "none" }}>
            Reissue all unclaimed in this batch
          </Button>
        )}
      </Stack>

      <Box sx={{ overflowX: "auto" }}>
        <Table size="small" sx={phoneCards}>
          <TableHead>
            <TableRow>
              <TableCell>Name</TableCell>
              <TableCell>Group</TableCell>
              <TableCell>Status</TableCell>
              <TableCell>Claimed</TableCell>
              <TableCell />
            </TableRow>
          </TableHead>
          <TableBody>
            {data?.items.map((a) => {
              const actionable = a.status === "awaiting" || a.status === "expired";
              return (
                <TableRow key={a.id}>
                  <TableCell className="lawyer-name">{a.full_name}</TableCell>
                  <TableCell>{a.group_label ?? "—"}</TableCell>
                  <TableCell>
                    <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: "wrap" }}>
                      <Chip size="small" label={STATUS_LABEL[a.status] ?? a.status} color={STATUS_COLOR[a.status] ?? "default"} />
                      {a.roll_conflict && <Chip size="small" color="error" label="Roll conflict" />}
                      {a.roll_source === "typed" && <Chip size="small" color="warning" label="Roll number not verified" />}
                      {a.ibp_name_mismatch && (
                        <Chip size="small" color="warning" label="Name differs from IBP" title={`IBP lists ${a.ibp_name_mismatch}`} />
                      )}
                    </Stack>
                    {a.status === "awaiting" && (
                      <Typography variant="caption" color="text.secondary">
                        Code valid until {day(a.code_expires_at)}
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell className={a.claimed_at ? "lawyer-claimed" : "lawyer-unclaimed"} sx={{ whiteSpace: "nowrap" }}>
                    {day(a.claimed_at)}
                  </TableCell>
                  <TableCell align="right" className={actionable ? "lawyer-actions" : "lawyer-no-actions"} sx={{ whiteSpace: "nowrap" }}>
                    {actionable && enabled && (
                      <Button size="small" aria-label={`Reissue ${a.full_name}`} onClick={() => reissue({ account_ids: [a.id] })}>
                        Reissue
                      </Button>
                    )}
                    {actionable && (
                      <Button size="small" color="error" aria-label={`Revoke ${a.full_name}`} onClick={() => revoke(a)}>
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
            {data && data.items.length === 0 && (
              <TableRow>
                <TableCell colSpan={5}>No lawyer accounts match.</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Box>

      {data && data.total > 0 && (
        <Stack direction="row" useFlexGap sx={{ justifyContent: "space-between", alignItems: "center", mt: 1.5, flexWrap: "wrap" }}>
          <Typography variant="body2" color="text.secondary">
            {n(page * limit + 1)}–{n(Math.min(data.total, (page + 1) * limit))} of {n(data.total)}
          </Typography>
          <Pager page={page} pageCount={pageCount} onChange={setPage} ellipsis />
        </Stack>
      )}

      {uploadOpen && (
        <BulkLawyerDialog
          open
          onClose={() => {
            setUploadOpen(false);
            loadSummary();
            loadPage();
          }}
        />
      )}

      {reissued && (
        <Dialog open maxWidth="md" fullWidth>
          <DialogTitle>New claim codes</DialogTitle>
          <DialogContent>
            <ClaimCodesResult
              rows={reissued}
              mode={{ by: "rows", size: 500 }}
              zipName="reissued-claim-codes.zip"
              onDone={() => {
                setReissued(null);
                loadPage();
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </Box>
  );
}

export default LawyerAccountsPanel;
