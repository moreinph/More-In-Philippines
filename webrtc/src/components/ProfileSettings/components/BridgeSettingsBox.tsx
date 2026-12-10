// Lets a lawyer accept Bitcoin (BTC) from clients through their own bridge, which pays the lawyer
// in XBT. When it fails, the card says the code, address, fingerprint or key is wrong, the bridge
// didn't answer, or the key could spend. This runs when the user opens Profile, then Wallet,
// presses "Test bridge", or saves; a lawyer would report the card missing or the save refused.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from "react";
import { Box, Typography, TextField, Button, Stack, InputAdornment, Chip, Divider, FormControlLabel, Switch } from "@mui/material";
import { alpha } from "@mui/material/styles";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutlined";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import KeyIcon from "@mui/icons-material/Key";
import LinkIcon from "@mui/icons-material/Link";
import FingerprintIcon from "@mui/icons-material/Fingerprint";
import SwapHorizIcon from "@mui/icons-material/SwapHoriz";
import { paywallFetch } from "../../Utils/paywallClient";
import { useIsEmbedded } from "../../../hooks/useAppNavigate";

// A key the node refused, or one that could spend, can never be used safely, so Save stops on
// these. A bridge that is offline or closed may only be down for a moment: Save goes ahead.
const BLOCKING_NODE_CODES = ["RECV_KEY_REFUSED", "RECV_MACAROON_TOO_POWERFUL", "RECV_MACAROON_INVALID", "RECV_PIN_INVALID"];
const NOT_CHECKED = "The bridge couldn't be checked. Try again.";
const OFFLINE = "Your bridge didn't answer. Check that it's online and synced.";

type Saved = {
  enabled: boolean;
  label: string | null;
  bridge_url: string | null;
  recv_node_url: string;
  recv_tls_cert_sha256: string | null;
};

type Check =
  | null
  | { ok: true; spread: number; minSats: number; maxSats: number; seconds: string }
  | { ok: false; reason: string; blocking: boolean };

export type BridgeSettingsHandle = {
  /** Called by the Wallet tab's Save. False means the bridge was refused and nothing else may be saved. */
  save: () => Promise<boolean>;
};

function Panel({ tone, role, children }: { tone: "success" | "warning"; role: string; children: ReactNode }) {
  const Icon = tone === "success" ? CheckCircleOutlineIcon : WarningAmberIcon;
  return (
    <Stack
      role={role}
      direction="row"
      spacing={1.5}
      useFlexGap
      sx={(theme) => ({
        flexWrap: "wrap",
        alignItems: "center",
        p: "12px 16px",
        borderRadius: 1,
        bgcolor: alpha(theme.palette[tone].main, 0.12),
      })}
    >
      <Icon fontSize="small" color={tone} aria-hidden />
      {children}
    </Stack>
  );
}

const sats = (n: number) => n.toLocaleString("en-US");

/** Reads `/probe-bridge` into one line for the card: what passed, or the first thing that didn't. */
type ProbePart = { ok?: boolean; code?: string | null; reason?: string | null };
type ProbeBody = {
  error?: string;
  node?: ProbePart;
  bridge?: ProbePart & { spread?: number; min_sats?: number; max_sats?: number };
  fee?: ProbePart | null;
};

function readProbe(status: number, body: ProbeBody, seconds: string): Exclude<Check, null> {
  if (status >= 400) return { ok: false, reason: body?.error || NOT_CHECKED, blocking: status === 400 };
  const node = body?.node ?? {};
  if (node.ok === false) {
    return { ok: false, reason: node.reason || NOT_CHECKED, blocking: BLOCKING_NODE_CODES.includes(node.code ?? "") };
  }
  const bridge = body?.bridge ?? {};
  if (bridge.ok !== true) {
    const reason = bridge.code === "BRIDGE_UNREACHABLE" ? OFFLINE : bridge.reason || OFFLINE;
    return { ok: false, reason, blocking: bridge.code === "BRIDGE_CODE_INVALID" };
  }
  if (body?.fee && body.fee.ok === false) return { ok: false, reason: body.fee.reason || NOT_CHECKED, blocking: false };
  return { ok: true, spread: Number(bridge.spread) || 0, minSats: Number(bridge.min_sats) || 0, maxSats: Number(bridge.max_sats) || 0, seconds };
}

const BridgeSettingsBox = forwardRef<BridgeSettingsHandle>(function BridgeSettingsBox(_props, ref) {
  const embedded = useIsEmbedded();
  const [available, setAvailable] = useState(false);
  const [approved, setApproved] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [enabled, setEnabled] = useState(false);
  // Write-only, like the XBTPay key: the server never sends them back, and blank means "keep".
  const [code, setCode] = useState("");
  const [mac, setMac] = useState("");
  const [url, setUrl] = useState("");
  const [fp, setFp] = useState("");
  const [check, setCheck] = useState<Check>(null);
  const [testing, setTesting] = useState(false);
  const live = useRef(true);

  const adopt = (s: Saved | null) => {
    setSaved(s);
    setEnabled(s?.enabled ?? false);
    setUrl(s?.recv_node_url ?? "");
    setFp(s?.recv_tls_cert_sha256 ?? "");
    setCode("");
    setMac("");
  };

  useEffect(() => {
    live.current = true;
    (async () => {
      try {
        const res = await paywallFetch("/bridge-settings");
        const body = await res.json();
        // Anything but a clear "on" hides the card: an older paywall, or bridges switched off.
        if (live.current && body?.available === true) {
          setAvailable(true);
          setApproved(body.approved === true);
          adopt(body.settings ?? null);
        }
      } catch {
        // Best-effort: without an answer the other ways to get paid still work.
      }
    })();
    return () => {
      live.current = false;
    };
  }, []);

  const fields = () => ({
    enabled,
    bridge_code: code.trim(),
    recv_node_url: url.trim(),
    recv_tls_cert_sha256: fp.trim(),
    recv_invoice_macaroon: mac.trim(),
  });

  const probe = async (): Promise<Exclude<Check, null>> => {
    const started = performance.now();
    try {
      const res = await paywallFetch("/probe-bridge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fields()),
      });
      const body = await res.json().catch(() => ({}));
      return readProbe(res.status, body, ((performance.now() - started) / 1000).toFixed(1));
    } catch {
      return { ok: false, reason: NOT_CHECKED, blocking: false };
    }
  };

  const test = async () => {
    setTesting(true);
    setCheck(await probe());
    setTesting(false);
  };

  useImperativeHandle(ref, () => ({
    save: async () => {
      if (!available || !approved) return true;
      const f = fields();
      const secretsTyped = Boolean(f.bridge_code || f.recv_invoice_macaroon);
      const changed =
        secretsTyped ||
        (saved
          ? f.enabled !== saved.enabled ||
            f.recv_node_url !== saved.recv_node_url ||
            f.recv_tls_cert_sha256 !== (saved.recv_tls_cert_sha256 ?? "")
          : Boolean(f.enabled || f.recv_node_url || f.recv_tls_cert_sha256));
      if (!changed) return true;

      // Switching off needs no check; anything else is tested first, as Save does for an offer.
      if (!(saved && !secretsTyped && !f.enabled && f.recv_node_url === saved.recv_node_url)) {
        const result = await probe();
        setCheck(result);
        if (!result.ok && result.blocking) return false;
      }
      try {
        const res = await paywallFetch("/bridge-settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(f),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          setCheck({ ok: false, reason: body?.error || NOT_CHECKED, blocking: true });
          return false;
        }
        adopt(body.settings ?? null);
        return true;
      } catch {
        setCheck({ ok: false, reason: "Your bridge settings couldn't be saved. Try again.", blocking: true });
        return false;
      }
    },
  }));

  if (!available) return null;

  const locked = !approved;
  const edited = () => setCheck(null);
  // The long form doesn't fit a phone-width field; the helper text below still says "keep".
  const storedHint = (what: string) => (embedded ? "•••••••• stored" : `•••••••• (${what} stored — leave blank to keep)`);
  const keepHint = (what: string) =>
    saved ? `A ${what} is already stored. Paste a new one only to replace it.` : undefined;

  // The divider lives here, not in the Wallet tab, so a hidden card leaves no empty section.
  return (
    <>
      <Divider sx={{ my: 1 }} />
      <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
        <SwapHorizIcon color="warning" aria-hidden />
        <Typography
          variant="caption"
          sx={{ fontWeight: 800, fontSize: 20, letterSpacing: 0.5, color: "text.primary", display: "block" }}
        >
          BTC → XBT bridge
        </Typography>
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
        {embedded
          ? "Clients pay BTC; your bridge pays you XBT. MoreInLaw can't spend from your nodes."
          : "Clients pay in BTC over Lightning. Your own bridge turns it into XBT and pays your receiving node. MoreInLaw only asks your bridge for a price and your node for an invoice. It never holds the money and can't spend from your nodes."}
      </Typography>

      {locked && (
        <Panel tone="warning" role="note">
          <Typography variant="body2">You can set up your bridge once your lawyer application is approved.</Typography>
        </Panel>
      )}
      {saved?.label && (
        <Typography variant="body2" color="text.secondary">
          Saved bridge: <b>{saved.label}</b>
          {saved.bridge_url && !embedded ? ` (${saved.bridge_url})` : ""}
        </Typography>
      )}

      <FormControlLabel
        control={
          <Switch
            checked={enabled}
            disabled={locked}
            onChange={(e) => {
              setEnabled(e.target.checked);
              edited();
            }}
          />
        }
        label="Accept BTC payments through my bridge"
      />

      <TextField
        label="Bridge code"
        type="password"
        value={code}
        onChange={(e) => {
          setCode(e.target.value);
          edited();
        }}
        disabled={locked}
        size="small"
        fullWidth
        placeholder={saved ? storedHint("code") : "lfbridge:…"}
        helperText={
          keepHint("code") ??
          (embedded
            ? "Made on your bridge node with lncli bridge code. Treat it like a password."
            : "Made on your bridge node with lncli bridge code. It can only ask for prices and quotes. Treat it like a password.")
        }
        slotProps={{ input: { startAdornment: <InputAdornment position="start"><KeyIcon fontSize="small" color="warning" /></InputAdornment> } }}
      />

      <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", md: embedded ? "1fr" : "1fr 1fr" }, gap: 2.5 }}>
        <TextField
          label="Receiving node address"
          placeholder="https://203.0.113.5:8080"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            edited();
          }}
          disabled={locked}
          size="small"
          fullWidth
          helperText="The REST address of the node that receives your XBT, the same node as your Lightning offer."
          slotProps={{ input: { startAdornment: <InputAdornment position="start"><LinkIcon fontSize="small" color="warning" /></InputAdornment> } }}
        />
        <TextField
          label="Certificate fingerprint"
          placeholder="AB:CD:…"
          value={fp}
          onChange={(e) => {
            setFp(e.target.value);
            edited();
          }}
          disabled={locked}
          size="small"
          fullWidth
          helperText="The SHA-256 fingerprint of that node's TLS certificate (32 pairs like AB:CD)."
          slotProps={{ input: { startAdornment: <InputAdornment position="start"><FingerprintIcon fontSize="small" color="warning" /></InputAdornment> } }}
        />
      </Box>

      <TextField
        label="Invoice key"
        type="password"
        value={mac}
        onChange={(e) => {
          setMac(e.target.value);
          edited();
        }}
        disabled={locked}
        size="small"
        fullWidth
        placeholder={saved ? storedHint("key") : "0201…"}
        helperText={
          keepHint("key") ??
          "A key that can only make invoices: lncli bakemacaroon invoices:read invoices:write. A key that can spend is refused."
        }
        slotProps={{ input: { startAdornment: <InputAdornment position="start"><KeyIcon fontSize="small" color="warning" /></InputAdornment> } }}
      />

      {check?.ok === true && (
        <Panel tone="success" role="status">
          <Typography variant="body2">
            {embedded ? "Bridge and node answered" : `Your bridge answered and your node took the key in ${check.seconds} s.`}
          </Typography>
          <Chip size="small" label={`Fee ${(check.spread * 100).toFixed(1).replace(/\.0$/, "")}%`} />
          <Chip size="small" label={`${sats(check.minSats)}–${sats(check.maxSats)} sats`} />
        </Panel>
      )}
      {check?.ok === false && (
        <Panel tone="warning" role="alert">
          <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }}>
            {check.reason}
          </Typography>
        </Panel>
      )}
      <Box>
        <Button
          variant="outlined"
          size="small"
          fullWidth={embedded}
          onClick={test}
          disabled={locked || testing || !url.trim()}
          sx={{ textTransform: "none" }}
        >
          {testing ? "Testing…" : "Test bridge"}
        </Button>
        {!embedded && (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            The test asks your bridge for its price and limits, and checks the key with your node. It makes no
            invoice and moves no money.
          </Typography>
        )}
      </Box>
    </>
  );
});

export default BridgeSettingsBox;
