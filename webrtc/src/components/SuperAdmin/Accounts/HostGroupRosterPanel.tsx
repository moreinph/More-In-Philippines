import { useCallback, useEffect, useState } from "react";
import { Box, Button, Card, CircularProgress, Typography } from "@mui/material";
import api, { extractApiError } from "../../Utils/apiClient";
import { showAlert } from "../../Utils/AlertContext";

/** `GET /api/host/organization/roster`. `member_count` is what the last publish listed. */
interface HostGroupRosterResponse {
  current_member_count: number;
  /** Absent from servers older than the roster cap notice. */
  listed_member_count?: number;
  last_event_id: string | null;
  last_published_at: string | null;
  member_count: number;
}

const members = (n: number) => `${n} member${n === 1 ? "" : "s"}`;

/**
 * Super-Admin panel for the NIP-51 kind-30000 host-group roster (see
 * `src-rust/src/components/services/nostr_roster.rs`) -- a Host-signed, publicly-readable list
 * of this Host's non-deactivated staff and lawyers (clients excluded), published as discovery/
 * membership metadata for a future MLS-based host-group chat feature (not built yet; this
 * panel only covers the roster). Membership is derived automatically from Postgres -- there is
 * nothing to add/remove here. Republishing also happens automatically, debounced to once a
 * minute, on lawyer approval or claim, paralegal invite redemption, and
 * deactivation/reactivation -- the "Republish now"
 * button here is a manual backfill/force-refresh, not the primary mechanism.
 */
function HostGroupRosterPanel() {
  const [data, setData] = useState<HostGroupRosterResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const fetchRoster = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await api.get<HostGroupRosterResponse>("/api/host/organization/roster");
      setData(resp.data);
    } catch (err) {
      showAlert(extractApiError(err), "danger");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchRoster(); }, [fetchRoster]);

  const republish = useCallback(async () => {
    setPublishing(true);
    try {
      await api.post("/api/host/organization/roster/republish");
      showAlert("Host group roster republished to Nostr", "success");
      fetchRoster();
    } catch (err) {
      showAlert(extractApiError(err), "danger");
    } finally {
      setPublishing(false);
    }
  }, [fetchRoster]);

  return (
    <Card sx={{ p: 2.5, display: "flex", flexDirection: "column", gap: 1.5 }}>
      <Typography component="h2" sx={{ fontFamily: '"Cormorant Garamond", Georgia, serif', fontSize: "1.45rem" }}>
        Host group roster
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Your staff and lawyers (not clients), published to Nostr and signed by this Host. It updates
        by itself within about a minute when a lawyer is approved, a paralegal joins, or an account
        is deactivated or reactivated, so Republish is only for forcing a refresh.
      </Typography>

      {loading && <CircularProgress size={20} />}

      {!loading && data && (
        <>
          <Box sx={{ display: "flex", alignItems: "baseline", gap: 1, flexWrap: "wrap" }}>
            <Typography sx={{ fontFamily: '"Cormorant Garamond", Georgia, serif', fontSize: "2.2rem", lineHeight: 1 }}>
              {data.current_member_count}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              {data.current_member_count === 1 ? "member" : "members"} ·{" "}
              {data.last_published_at
                ? `last published ${new Date(data.last_published_at).toLocaleString()}`
                : "never published"}
            </Typography>
          </Box>
          {data.listed_member_count !== undefined && data.listed_member_count < data.current_member_count && (
            <Typography variant="body2" color="warning.main">
              The roster lists {data.listed_member_count.toLocaleString("en-US")} of{" "}
              {data.current_member_count.toLocaleString("en-US")} members.
            </Typography>
          )}
          {data.last_published_at && data.member_count !== data.current_member_count && (
            <Typography variant="body2" color="text.secondary">
              The last publish listed {members(data.member_count)}.
            </Typography>
          )}
          <div>
            <Button
              variant="outlined"
              onClick={republish}
              disabled={publishing}
              sx={{ textTransform: "none", minHeight: 44, px: 2.5 }}
            >
              {publishing ? "Publishing…" : "Republish now"}
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

export default HostGroupRosterPanel;
