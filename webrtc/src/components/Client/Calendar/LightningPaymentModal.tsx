// The client's Lightning payment step when booking: an invoice to pay with a QR code, checked by
// itself, or a box for the payment preimage when the lawyer's wallet cannot be checked. This runs
// when a client chooses Lightning. They would report "Generating invoice…" that never ends, the
// lawyer's "hasn't set up Lightning payments" message, or a preimage that will not confirm.
import { useState, useEffect, useRef, useCallback } from "react";
import {
  Box, Typography, Button, Stack, Alert, TextField,
  CircularProgress, Divider, InputAdornment
} from "@mui/material";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import RefreshIcon from "@mui/icons-material/Refresh";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import { paywallFetch } from "../../Utils/paywallClient";

export interface LightningInvoiceResponse {
  id: number;
  checkout_url: string,
  bolt11: string,
  qr_svg: string,
  // "lud21_direct": paid straight to the lawyer's Lightning wallet, auto-confirmed via
  // LUD-21 verify.
  // "lud16_manual_confirm": the lawyer's wallet minted a real BOLT11 but has no LUD-21
  // verify, so there's nothing to auto-poll — the client pastes the preimage, which the
  // paywall checks against the invoice's payment hash.
  // "lawyer_btcpay_lightning_fallback": the wallet couldn't even mint an invoice, so this
  // is a Lightning invoice minted on the lawyer's OWN BTCPay store instead (still BOLT11 +
  // QR, auto-confirmed by polling that store).
  // "lawyer_onchain_fallback": the lawyer's BTCPay store has no Lightning node either, so
  // this is an on-chain invoice on that same store. Never the platform's, in any case.
  payment_method: string,
  address: string,
  lightning_payment_hash: string;
  total_amount_sats: number;
}



export interface Props {
  lawyerId: string;
  // When set, reopens directly into this cached invoice (from a prior generate-invoice
  // call) instead of minting a new one — generate-invoice has no lookup-by-id, so a
  // page reload must resume from what was already persisted, not re-fetch.
  resumeInvoice?: { invoice: LightningInvoiceResponse };
  onInvoiceCreated: (invoiceId: number, paymentMethod: string, lightningPaymentHash: string, invoice: LightningInvoiceResponse) => void, // parent persists pendingPayment with this id
  onPaid: (invoiceId: number) => void;            // → parent switches to 'return' view
  onError: (msg: string) => void;
  onBack: () => void;
}

const POLL_MS = 4000;

/** Modal for booking a slot: Lightning invoice (QR/verify) or Pro Bono code; fetches user, invoice, validates and books. */
export default function LightningPaymentModal({
  lawyerId, resumeInvoice, onInvoiceCreated, onPaid, onError, onBack,
}: Props ) {
  const [inv, setInv] = useState<LightningInvoiceResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [checking, setChecking] = useState(false);
  const [preimage, setPreimage] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const paidRef = useRef(false);
  // Caches the in-flight generate-invoice request so StrictMode's double-invoked
  // effect (dev) reuses ONE request instead of firing a duplicate that trips the
  // paywall's per-wallet cooldown (429).
  const invoiceReqRef = useRef<Promise<LightningInvoiceResponse> | null>(null);
  const stopPoll = () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };

  const checkOnce = useCallback(async (invoiceId: number) => {
    const res = await paywallFetch(`/check-payment?invoice_id=${invoiceId}`);
    const data = await res.json();
    if (data.paid === true && !paidRef.current) { paidRef.current = true; stopPoll(); onPaid(invoiceId); }
    else if (data.expired === true) { stopPoll(); onError("This Lightning invoice expired. Please start again."); }
    else if (data.code === "LEGACY_INVOICE_UNSUPPORTED") { stopPoll(); onError(data.error); }
  }, [onPaid, onError]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Resuming a reload: reopen against the invoice already cached in pendingPayment,
        // never re-mint one — generate-invoice has no lookup-by-id, so calling it again
        // here would create a brand-new, unrelated invoice.
        if (resumeInvoice) {
          const data = resumeInvoice.invoice;
          setInv(data);
          if (data.bolt11 || data.address) {
            pollRef.current = setInterval(() => checkOnce(data.id).catch(() => {}), POLL_MS);
          }
          return;
        }
        // Dedupe: create the request once; both StrictMode invocations await it.
        if (!invoiceReqRef.current) {
          invoiceReqRef.current = (async () => {
            const res = await paywallFetch(`/generate-invoice?lawyer_id=${lawyerId}`);
            if (!res.ok) throw new Error((await res.json()).error || "Failed to create invoice");
            return res.json() as Promise<LightningInvoiceResponse>;
          })();
        }
        const data = await invoiceReqRef.current;
        if (cancelled) return;
        setInv(data);
        onInvoiceCreated(data.id, data.payment_method, data.lightning_payment_hash, data);   // let parent persist booking context + this id
        if (data.bolt11 || data.address) {
          pollRef.current = setInterval(() => checkOnce(data.id).catch(() => {}), POLL_MS);
        }
      } catch (e) {
        invoiceReqRef.current = null;   // genuine failure — allow a fresh retry next mount
        if (!cancelled) onError(e instanceof Error ? e.message : "Failed to create invoice");
      }
    })();
    return () => { cancelled = true; stopPoll(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lawyerId, checkOnce, onError, onInvoiceCreated]);

  const manualCheck = async () => {
    if (!inv) return;
    setChecking(true);
    try { await checkOnce(inv.id); } catch { /* transient */ } finally { setChecking(false); }
  };

  // Tier "lud16_manual_confirm": the lawyer's wallet has no LUD-21 verify and no BTCPay
  // invoice exists, so there's nothing the server can auto-poll. The paywall marks the
  // invoice paid only when the preimage hashes to its payment hash, and a paid invoice books
  // without the lawyer, so this check is the whole proof.
  const confirmManualPayment = async () => {
    if (!inv || !preimage.trim()) return;
    setChecking(true);
    setConfirmError(null);
    try {
      const res = await paywallFetch("/confirm-manual-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invoice_id: inv.id, preimage: preimage.trim() }),
      });
      const data = await res.json();
      if (res.ok && data.paid === true && !paidRef.current) {
        paidRef.current = true; stopPoll(); onPaid(inv.id);
      } else if (!res.ok) {
        setConfirmError(data.error || "Could not confirm payment. Check your preimage and try again.");
      }
    } catch {
      setConfirmError("Network error — please try again.");
    } finally {
      setChecking(false);
    }
  };

  if (!inv) {
    return (
      <Box sx={{ textAlign: "center", py: 6 }}>
        <CircularProgress sx={{ mb: 2 }} />
        <Typography color="text.secondary">Generating invoice…</Typography>
      </Box>
    );
  }

  const isOnchainFallback = inv.payment_method === "lawyer_onchain_fallback";

  if (isOnchainFallback) {
    // The lawyer's Lightning wallet doesn't support LUD-21, so this settles on-chain on
    // the LAWYER'S OWN BTCPay store instead — never a platform-custodied invoice.
    return (
      <Stack spacing={2}>
        <Alert severity="info">
          This lawyer's wallet doesn't support instant Lightning confirmation, so pay this on-chain
          Bitcoin address instead — it goes directly to the lawyer, not through MoreInLaw.
        </Alert>
        <Typography variant="subtitle2" align="center">
          Consultation fee: {inv.total_amount_sats.toLocaleString()} sats
        </Typography>
        <Box sx={{ border: 1, borderColor: "divider", borderRadius: 1, p: 2, textAlign: "center" }}>
          {inv.qr_svg
            ? <div dangerouslySetInnerHTML={{ __html: inv.qr_svg }} />
            : <Alert severity="warning">QR unavailable — use the address below.</Alert>}
        </Box>
        <TextField
          label="Bitcoin Address — click to copy" value={inv.address} fullWidth size="small"
          onClick={() => { navigator.clipboard.writeText(inv.address); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
          title="Click to copy"
          sx={{ cursor: "pointer", "& .MuiInputBase-root, & input": { cursor: "pointer" } }}
          slotProps={{
            htmlInput: {
              readOnly: true, style: { fontFamily: "monospace", fontSize: "0.72rem", cursor: "pointer" },
            },
            input: {
              readOnly: true,
              endAdornment: (
                <InputAdornment position="end">
                  {copied ? <CheckCircleIcon color="success" /> : <ContentCopyIcon fontSize="small" color="action" />}
                </InputAdornment>
              ),
            },
          }}
        />
        <Stack spacing={1}>
          {inv.checkout_url && (
            <Button variant="outlined" startIcon={<OpenInNewIcon />} component="a" href={inv.checkout_url} target="_blank" rel="noopener noreferrer" sx={{ textTransform: "none" }}>
              Open payment page
            </Button>
          )}
          <Button variant="contained" onClick={manualCheck} disabled={checking}
            startIcon={checking ? <CircularProgress size={16} color="inherit" /> : <RefreshIcon />}
            sx={{ textTransform: "none", fontWeight: 600 }}>
            {checking ? "Checking…" : "I've paid — check now"}
          </Button>
          <Button onClick={() => { stopPoll(); onBack(); }} sx={{ textTransform: "none" }}>← Back</Button>
        </Stack>
      </Stack>
    );
  }

  const isManualConfirm = inv.payment_method === "lud16_manual_confirm";
  // nip57_zap_verify auto-confirms via a relay-published zap receipt, but that receipt
  // can be slow/flaky to arrive from a custodial wallet's backend. Some wallets (e.g.
  // Wallet of Satoshi, under an "advanced" section) expose the payment preimage even
  // without full manual-confirm-tier support, so offer it here as a supplementary
  // alternative alongside the auto-check — not a replacement for it. Reuses the same
  // /confirm-manual-payment endpoint and confirmManualPayment() as lud16_manual_confirm:
  // that endpoint only checks verify_url/lawyer_invoice/user_payment_hash shape (which a
  // nip57_zap row already satisfies) and validates against lawyer_payment_hash, which
  // nip57_zap rows also set — no backend change needed.
  const isNip57Zap = inv.payment_method === "nip57_zap_verify";

  return (
      <Stack spacing={2}>
      {isManualConfirm ? (
        <Alert severity="warning">
          Pay the invoice below, then paste the payment preimage from your wallet to confirm.
          Most wallets show it after a payment completes (e.g. LND's "payment details" screen,
          or an "advanced" view in Alby/Zeus). A wallet that never shows one, such as Wallet of
          Satoshi, can&apos;t confirm this payment.
        </Alert>
      ) : (
        <Alert severity="info">Scan with any Lightning wallet, or open the invoice in your wallet.</Alert>
      )}

      <Typography variant="subtitle2">
        Consultation fee: <strong>{inv.total_amount_sats.toLocaleString()} sats</strong>
      </Typography>

      <Box sx={{ border: 1, borderColor: "divider", borderRadius: 1, p: 2, textAlign: "center" }}>
        {inv.qr_svg
          ? <div dangerouslySetInnerHTML={{ __html: inv.qr_svg }} />
          : <Alert severity="warning">QR unavailable — use the invoice string or "Open in wallet".</Alert>}
      </Box>
        <TextField
          label="Lightning Invoice — click to copy" value={inv.bolt11} fullWidth size="small"
          onClick={() => { navigator.clipboard.writeText(inv.bolt11); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
          title="Click to copy"
          sx={{ cursor: "pointer", "& .MuiInputBase-root, & input": { cursor: "pointer" } }}
          slotProps={{
            htmlInput: {
              readOnly: true, style: { fontFamily: "monospace", fontSize: "0.72rem", cursor: "pointer" },
            },
            input: {
              readOnly: true,
              endAdornment: (
                <InputAdornment position="end">
                  {copied ? <CheckCircleIcon color="success" /> : <ContentCopyIcon fontSize="small" color="action" />}
                </InputAdornment>
              ),
            },
          }}
        />
      <Stack spacing={1}>
        <Button variant="outlined" startIcon={<OpenInNewIcon />} component="a" href={`lightning:${inv.bolt11}`}>
          Open in wallet
        </Button>
        {isManualConfirm ? (
          <>
            <TextField
              label="Payment preimage (hex)" value={preimage} fullWidth size="small"
              onChange={(e) => setPreimage(e.target.value)}
              placeholder="64-character hex string from your wallet"
              sx={{ "& input": { fontFamily: "monospace", fontSize: "0.8rem" } }}
            />
            {confirmError && <Alert severity="error">{confirmError}</Alert>}
            <Button variant="contained" color="warning" onClick={confirmManualPayment}
              disabled={checking || !preimage.trim()}
              startIcon={checking ? <CircularProgress size={16} color="inherit" /> : <CheckCircleIcon />}>
              {checking ? "Confirming…" : "I've paid — confirm"}
            </Button>
          </>
        ) : (
          <>
            <Button variant="contained" onClick={manualCheck} disabled={checking}
              startIcon={checking ? <CircularProgress size={16} color="inherit" /> : <RefreshIcon />}>
              {checking ? "Checking…" : "I've paid — check now"}
            </Button>

            {isNip57Zap && (
              <>
                <Divider>or</Divider>
                <Alert severity="info" sx={{ fontSize: "0.85rem" }}>
                  Verification runs automatically in the background, but if it's slow to
                  pick up your payment, some wallets (e.g. Wallet of Satoshi, under the
                  payment's "advanced" details) show a preimage you can paste here instead.
                </Alert>
                <TextField
                  label="Payment preimage (hex)" value={preimage} fullWidth size="small"
                  onChange={(e) => setPreimage(e.target.value)}
                  placeholder="64-character hex string from your wallet"
                  sx={{ "& input": { fontFamily: "monospace", fontSize: "0.8rem" } }}
                />
                {confirmError && <Alert severity="error">{confirmError}</Alert>}
                <Button variant="outlined" color="warning" onClick={confirmManualPayment}
                  disabled={checking || !preimage.trim()}
                  startIcon={checking ? <CircularProgress size={16} color="inherit" /> : <CheckCircleIcon />}>
                  {checking ? "Confirming…" : "I've paid — confirm with preimage"}
                </Button>
              </>
            )}
          </>
        )}

        <Button variant="text" color="inherit" onClick={() => { stopPoll(); onBack(); }}>Back</Button>
      </Stack>
    </Stack>
  );
}
