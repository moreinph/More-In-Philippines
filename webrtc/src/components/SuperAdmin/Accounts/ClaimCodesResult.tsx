// Shows the new claim codes once, right after the Host creates or reissues lawyer accounts.
// A link that will not copy, a ZIP that never downloads or codes lost on closing point here.
// This runs when the Host finishes the bulk upload, or reissues unclaimed accounts.

import { useEffect, useMemo, useState } from "react";
import { Alert, Box, Button, CircularProgress, Stack, Typography } from "@mui/material";
import { showAlert } from "../../Utils/AlertContext";
import { buildClaimZip, claimLink, splitParts, type ClaimCodeRow, type SplitMode } from "../../Utils/claimZip";
import { slipsBuilder } from "../../Utils/claimSlips";
import { copyTextToClipboard } from "../../Utils/clipboard";
import { downloadBlob } from "../../Utils/downloadFile";

interface Props {
  rows: ClaimCodeRow[];
  mode: SplitMode;
  zipName: string;
  onDone: () => void;
}

const lawyers = (n: number) => `${n.toLocaleString("en-US")} lawyer${n === 1 ? "" : "s"}`;

function ClaimCodesResult({ rows, mode, zipName, onDone }: Props) {
  const origin = window.location.origin;
  const parts = useMemo(() => splitParts(rows, mode), [rows, mode]);
  const [partIndex, setPartIndex] = useState(0);
  const [building, setBuilding] = useState(false);
  const [saved, setSaved] = useState(false);
  const part = parts[Math.min(partIndex, parts.length - 1)];

  // The server keeps only fingerprints, so closing the tab before saving loses the codes for good;
  // the only way back is reissuing every account.
  useEffect(() => {
    if (saved) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saved]);

  const copy = async (text: string, done: string) => {
    if (await copyTextToClipboard(text)) showAlert(done, "success");
    else showAlert("The browser would not copy. Download the ZIP instead.", "warning");
  };

  const download = async () => {
    setBuilding(true);
    try {
      const zip = await buildClaimZip(rows, mode, origin, slipsBuilder(origin));
      downloadBlob(new Blob([zip as BlobPart], { type: "application/zip" }), zipName);
      setSaved(true);
    } catch {
      showAlert("The ZIP could not be built. Keep this page open and try again.", "danger");
    } finally {
      setBuilding(false);
    }
  };

  const done = () => {
    if (saved || window.confirm("The codes are not saved, and they cannot be shown again. Close anyway?")) onDone();
  };

  return (
    <Stack spacing={2}>
      <Alert severity="warning">
        These codes are shown only now. Keep this page open until the ZIP is saved.
      </Alert>

      <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
        <Button variant="contained" onClick={download} disabled={building}>
          {building ? <CircularProgress size={18} sx={{ mr: 1 }} /> : null}
          Download ZIP
        </Button>
        <Typography variant="body2" color="text.secondary">
          {building
            ? "Building the ZIP. The printed slips take a few seconds per 1,000 lawyers."
            : `${lawyers(rows.length)} in ${parts.length} part${parts.length === 1 ? "" : "s"}. Each part has a mail-merge CSV and printable QR slips.`}
        </Typography>
      </Stack>

      {parts.length > 1 && (
        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap" }} role="group" aria-label="Parts">
          {parts.map((p, i) => (
            <Button
              key={p.name}
              size="small"
              variant={p === part ? "contained" : "outlined"}
              aria-pressed={p === part}
              onClick={() => setPartIndex(i)}
            >
              {p.label} · {p.rows.length.toLocaleString("en-US")}
            </Button>
          ))}
        </Stack>
      )}

      {part && (
        <Box sx={{ border: 1, borderColor: "divider", borderRadius: 1 }}>
          <Stack
            direction="row"
            sx={{ justifyContent: "space-between", alignItems: "center", px: 1.5, py: 1, borderBottom: 1, borderColor: "divider" }}
          >
            <Typography variant="subtitle2">
              {part.label} · {lawyers(part.rows.length)}
            </Typography>
            <Button
              size="small"
              onClick={() =>
                copy(
                  part.rows.map((r) => `${r.full_name}\t${claimLink(origin, r.code)}`).join("\n"),
                  `Copied ${part.rows.length.toLocaleString("en-US")} links.`,
                )
              }
            >
              Copy all links in this part
            </Button>
          </Stack>
          <Box sx={{ maxHeight: 420, overflowY: "auto" }}>
            {part.rows.map((r) => (
              <Stack
                key={r.code}
                direction="row"
                spacing={1}
                sx={{ alignItems: "center", px: 1.5, py: 0.5, borderBottom: 1, borderColor: "divider" }}
              >
                <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }} noWrap>
                  {r.full_name}
                  {r.group_label ? (
                    <Typography component="span" variant="body2" color="text.secondary">
                      {" "}
                      · {r.group_label}
                    </Typography>
                  ) : null}
                </Typography>
                <Button
                  size="small"
                  aria-label={`Copy link for ${r.full_name}`}
                  onClick={() => copy(claimLink(origin, r.code), `Copied the link for ${r.full_name}.`)}
                >
                  Copy link
                </Button>
              </Stack>
            ))}
          </Box>
        </Box>
      )}

      <Box>
        <Button variant="outlined" onClick={done}>
          Done
        </Button>
      </Box>
    </Stack>
  );
}

export default ClaimCodesResult;
