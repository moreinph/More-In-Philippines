// Shows the Host whether this server runs the newest MoreInLaw, what changed since, and how to update.
// When the check fails it says so. This runs when the Host opens Updates or taps a new-version alert.
// They would report "Not checked yet" for days, a check that keeps failing, or missing release notes.
import { useEffect, useRef, useState } from "react";
import { Alert, Box, Button, Card, Collapse, Skeleton, Typography, useMediaQuery } from "@mui/material";
import { alpha, keyframes } from "@mui/material/styles";
import type { Theme } from "@mui/material/styles";
import CheckIcon from "@mui/icons-material/Check";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ContentCopyOutlinedIcon from "@mui/icons-material/ContentCopyOutlined";
import SystemUpdateAltOutlinedIcon from "@mui/icons-material/SystemUpdateAltOutlined";
import { extractApiError } from "../../Utils/apiClient";
import { getUpdates, UpdatesSnapshot } from "../../Utils/updatesApi";
import { HostPageHeader } from "../hostChrome";

// theme.ts keeps its own copy private. Every movement sits inside it so reduced motion keeps
// only the opacity change.
const MOTION_OK = "@media (prefers-reduced-motion: no-preference)";
const UPDATE_COMMAND = "sudo /opt/moreinlaw/scripts/standard-setup/update.sh --web";
const COPIED_MS = 1500;

const fadeIn = keyframes({ from: { opacity: 0 } });
// Without this the card pops in when the data lands.
const riseIn = keyframes({ from: { opacity: 0, transform: "translateY(8px)" } });

const OFF_REASON: Record<string, string> = {
  no_registry: "No place to look for new versions is set up on this server.",
  private_registry: "The release list for this server needs a sign-in, and update checks cannot sign in.",
};

function checkedLabel(iso: string | null): string {
  if (!iso) return "";
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const daysAgo = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000);
  if (daysAgo === 0) return ` Checked today at ${time}.`;
  if (daysAgo === 1) return ` Checked yesterday at ${time}.`;
  return ` Checked on ${at.toLocaleDateString()}.`;
}

/** A leading **scope:** is the only inline markup the release notes use. */
function Line({ text }: { text: string }) {
  const m = /^\*\*([^*]+)\*\*\s*(.*)$/.exec(text);
  return m ? (
    <>
      <strong>{m[1]}</strong> {m[2]}
    </>
  ) : (
    <>{text}</>
  );
}

/** Notes are text from the release tag, so they are drawn as React text and never as HTML. */
function Notes({ notes }: { notes: string | null }) {
  if (!notes?.trim()) {
    return <Typography variant="body2" color="text.secondary">No release notes to show.</Typography>;
  }
  const blocks: React.ReactNode[] = [];
  let items: string[] = [];
  const flush = () => {
    if (!items.length) return;
    blocks.push(
      <Box component="ul" key={`ul${blocks.length}`} sx={{ m: 0, pl: 2.5 }}>
        {items.map((t, i) => (
          <Typography component="li" variant="body2" key={i} sx={{ lineHeight: 1.6 }}>
            <Line text={t} />
          </Typography>
        ))}
      </Box>
    );
    items = [];
  };
  for (const raw of notes.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("- ")) {
      items.push(line.slice(2));
      continue;
    }
    flush();
    if (!line) continue;
    if (line.startsWith("#")) {
      blocks.push(
        <Typography component="h3" variant="subtitle2" key={`h${blocks.length}`} sx={{ mt: blocks.length ? 1 : 0 }}>
          {line.replace(/^#+\s*/, "")}
        </Typography>
      );
    } else {
      blocks.push(
        <Typography variant="body2" key={`p${blocks.length}`} sx={{ lineHeight: 1.6 }}>
          <Line text={line} />
        </Typography>
      );
    }
  }
  flush();
  return <Box sx={{ display: "flex", flexDirection: "column", gap: 0.5 }}>{blocks}</Box>;
}

const iconSwap = (shown: boolean) => (t: Theme) => ({
  position: "absolute" as const,
  inset: 0,
  opacity: shown ? 1 : 0,
  transition: `opacity 150ms ${t.transitions.easing.easeOut}`,
  [MOTION_OK]: {
    transform: shown ? "scale(1)" : "scale(0.9)",
    transition: `opacity 150ms ${t.transitions.easing.easeOut}, transform 150ms ${t.transitions.easing.easeOut}`,
  },
});

function CommandBox() {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(UPDATE_COMMAND);
      setFailed(false);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      setFailed(true);
    }
  };

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
      <Typography variant="body2">To update, run this on the server and follow the page it opens:</Typography>
      <Box
        sx={{
          display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1,
          bgcolor: (t) => alpha(t.palette.text.primary, 0.06), borderRadius: 2, py: 1, pr: 1, pl: 2,
        }}
      >
        <Typography component="code" sx={{ flex: "1 1 320px", minWidth: 0, fontFamily: "monospace", fontSize: "0.8rem", overflowWrap: "anywhere" }}>
          {UPDATE_COMMAND}
        </Typography>
        <Button
          variant="contained"
          onClick={copy}
          startIcon={
            <Box component="span" sx={{ position: "relative", width: 18, height: 18, display: "inline-block" }}>
              <ContentCopyOutlinedIcon fontSize="small" sx={iconSwap(!copied)} />
              <CheckIcon fontSize="small" sx={iconSwap(copied)} />
            </Box>
          }
        >
          Copy
        </Button>
        <Box component="span" role="status" sx={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
          {copied ? "Copied" : ""}
        </Box>
      </Box>
      {failed && (
        <Typography variant="caption" color="error">
          Copy failed: select the command and copy it
        </Typography>
      )}
    </Box>
  );
}

function ReleaseRow({ version, notes, newest, defaultOpen }: { version: string; notes: string | null; newest: boolean; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  return (
    <Box sx={{ borderTop: 1, borderColor: "divider" }}>
      <Box
        component="button"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        sx={{
          width: "100%", display: "flex", alignItems: "center", gap: 1.5, minHeight: 48, p: 0,
          border: 0, bgcolor: "transparent", color: "text.primary", font: "inherit", fontWeight: 600,
          textAlign: "left", cursor: "pointer",
        }}
      >
        <ChevronRightIcon
          fontSize="small"
          sx={(t) => ({
            transform: open ? "rotate(90deg)" : "none",
            [MOTION_OK]: { transition: `transform 200ms ${t.transitions.easing.easeOut}` },
          })}
        />
        <Box component="span" sx={{ flex: 1 }}>{version}</Box>
        {newest && (
          <Typography component="span" variant="caption" color="text.secondary" sx={{ fontWeight: 400 }}>
            Newest
          </Typography>
        )}
      </Box>
      <Collapse in={open} timeout={reduceMotion ? 0 : 200}>
        <Box sx={{ pb: 1.5, pl: 4.5 }}>
          <Notes notes={notes} />
        </Box>
      </Collapse>
    </Box>
  );
}

function StatusCard({ s }: { s: UpdatesSnapshot }) {
  const when = checkedLabel(s.checked_at);
  const running = s.running ? `This server runs ${s.running}.` : "";
  const unreachableLast =
    s.latest && s.checked_at ? ` The last result was that ${s.latest} is the newest release.` : "";
  const view: { chip: string; tone: "warning" | "success" | "info"; title: string; detail: string; extra?: string } = (() => {
    switch (s.status) {
      case "available":
        return { chip: "Update available", tone: "warning", title: `MoreInLaw ${s.latest ?? "has a new version"} is ready`, detail: `${running}${when}` };
      case "up_to_date":
        return {
          chip: "Up to date", tone: "success", title: "You're on the latest version", detail: `${running}${when}`,
          extra: "MoreInLaw checks for a new version once a day. When one is out, the bell tells you.",
        };
      case "off":
        return {
          chip: "Checks are off", tone: "info", title: "This server can't check for updates",
          detail: s.off_reason === "not_a_release"
            ? `It runs a test build${s.running ? ` (${s.running})` : ""}, not a released version, so there is nothing to compare.`
            : (s.off_reason && OFF_REASON[s.off_reason]) || "Update checks are switched off on this server.",
          extra: s.off_reason === "not_a_release" ? "Install a released version and the checks start by themselves." : undefined,
        };
      case "unreachable":
        return {
          chip: "Check failed", tone: "warning", title: "Could not reach the release list",
          detail: `The last check could not reach the release list. It tries again tomorrow.${unreachableLast}${when.replace("Checked", "Last reached")}`,
        };
      default:
        return { chip: "Not checked yet", tone: "info", title: "Not checked yet", detail: "The first check runs a short while after the server starts. Look again in a few minutes." };
    }
  })();
  const showCommand =
    s.status === "available" ||
    (s.status === "unreachable" && s.newer.length > 0) ||
    (s.status === "off" && s.off_reason === "not_a_release");

  return (
    <Card
      variant="outlined"
      sx={{
        p: 3.5, display: "flex", flexDirection: "column", gap: 2,
        animation: `${fadeIn} 200ms ease-out`,
        [MOTION_OK]: (t: Theme) => ({ animation: `${riseIn} 200ms ${t.transitions.easing.easeOut}` }),
      }}
    >
      <Box
        component="span"
        sx={{
          display: "inline-flex", alignItems: "center", gap: 0.75, alignSelf: "flex-start", px: 1.25, py: 0.5,
          borderRadius: 999, fontSize: "0.8rem", fontWeight: 600,
          bgcolor: (t) => alpha(t.palette[view.tone].main, 0.14),
          color: (t) => (t.palette.mode === "dark" ? t.palette[view.tone].light : t.palette[view.tone].dark),
        }}
      >
        {s.status === "available" ? <SystemUpdateAltOutlinedIcon sx={{ fontSize: 16 }} /> : s.status === "up_to_date" ? <CheckIcon sx={{ fontSize: 16 }} /> : null}
        {view.chip}
      </Box>
      <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
        <Typography component="h2" variant="h2" sx={{ fontSize: "1.75rem", fontWeight: 500, lineHeight: 1.15 }}>
          {view.title}
        </Typography>
        <Typography variant="body2" color="text.secondary">{view.detail}</Typography>
      </Box>
      {view.extra && <Typography variant="body2">{view.extra}</Typography>}
      {showCommand && <CommandBox />}
    </Card>
  );
}

export default function UpdatesPage() {
  const [snapshot, setSnapshot] = useState<UpdatesSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    getUpdates()
      .then((s) => mounted && setSnapshot(s))
      .catch((err) => mounted && setError(extractApiError(err)));
    return () => { mounted = false; };
  }, []);

  return (
    <Box sx={{ maxWidth: 860, display: "flex", flexDirection: "column", gap: 3 }}>
      <HostPageHeader eyebrow="Server" title="Updates" inline={false} />
      {error && <Alert severity="error">{error}</Alert>}
      {!error && !snapshot && <Skeleton variant="rounded" height={160} />}
      {snapshot && (
        <>
          <StatusCard s={snapshot} />
          {snapshot.newer.length > 0 && (
            <Card variant="outlined" sx={{ p: 3.5, display: "flex", flexDirection: "column", gap: 1 }}>
              <Typography component="h2" variant="h2" sx={{ fontSize: "1.5rem", fontWeight: 500 }}>What's new</Typography>
              <Box>
                {snapshot.newer.map((r, i) => (
                  <ReleaseRow key={r.version} version={r.version} notes={r.notes} newest={i === 0} defaultOpen={i === 0} />
                ))}
                <Box sx={{ borderTop: 1, borderColor: "divider", minHeight: 48, display: "flex", alignItems: "center", pl: 4.5 }}>
                  <Typography variant="caption" color="text.secondary">Releases you already run are not listed.</Typography>
                </Box>
              </Box>
            </Card>
          )}
        </>
      )}
    </Box>
  );
}
