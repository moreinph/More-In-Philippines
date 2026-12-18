// Shows a lawyer a refund they pay by hand: how much is owed, where the client asked for it to go
// with a Copy button, and "I have paid this refund" to say it was sent, which closes the refund.
// This runs when the lawyer opens a refund notification, which lands on the cancelled booking's
// page. They would report the address missing, Copy doing nothing, or "This refund can't be marked
// as paid right now".

import { useState } from 'react';
import { Alert, Box, Button, CircularProgress, Typography } from '@mui/material';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import api, { extractApiError, extractApiErrorCode } from '../Utils/apiClient';
import { shortHash } from '../Client/refundProgress';

/** The refund summary the refund routes answer with (`RefundSummary`, refund_actions.rs). The
 *  chain-watch fields are absent from a server older than migration 136. */
export interface RelayedRefund {
  id: number;
  slot_id: number;
  status: string;
  amount_sats: number;
  original_rail?: string;
  refund_destination: string | null;
  settled_at?: string | null;
  destination_given_at?: string | null;
  marked_paid_at?: string | null;
  refund_txid?: string | null;
  refund_received_sats?: number | null;
  refund_confirmations?: number;
  refund_confirmations_required?: number | null;
  relayed: boolean;
}

const MONO = '"DM Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const NOT_PAYABLE = "This refund can't be marked as paid right now. Reopen it to see where it stands.";

function formatWhen(iso: string | null | undefined, withTime: boolean): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return withTime
    ? d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function StepRail({ n, on, last }: { n: number; on: boolean; last: boolean }) {
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flex: '0 0 26px' }}>
      <Box
        aria-hidden
        sx={{
          width: 26,
          height: 26,
          boxSizing: 'border-box',
          borderRadius: '50%',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: '0.8rem',
          fontWeight: 700,
          ...(on
            ? { bgcolor: 'primary.main', color: 'primary.contrastText' }
            : { bgcolor: 'background.paper', color: 'primary.main', border: '1.5px solid', borderColor: 'primary.main' }),
        }}
      >
        {n}
      </Box>
      {!last && <Box aria-hidden sx={{ flex: 1, width: 2, my: 0.5, bgcolor: 'divider' }} />}
    </Box>
  );
}

/**
 * The lawyer's side of a hand-paid refund (`relayed: true`), shown on the booking page. Any rail
 * closes on the lawyer's word: MoreInLaw does not check the payment.
 */
export default function RefundPayPanel({
  refund,
  clientName,
  startTime,
  onSettled,
  onClose,
}: {
  refund: RelayedRefund;
  clientName: string;
  startTime?: string | null;
  onSettled: (summary: RelayedRefund) => void;
  onClose?: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const destination = refund.refund_destination;
  const settled = refund.status === 'settled';
  // The server refuses mark-paid until the client's own payment has confirmed.
  const waitingOnPayment = refund.status === 'awaiting_original_confirmation';
  const cancelledOn = formatWhen(startTime, true);
  const txid = refund.refund_txid ?? null;
  const received = refund.refund_received_sats ?? null;
  const shortfall = received != null && received < refund.amount_sats
    ? `Received ${received.toLocaleString('en-US')} of ${refund.amount_sats.toLocaleString('en-US')} sats.`
    : null;

  const copy = async () => {
    if (!destination) return;
    try {
      await navigator.clipboard.writeText(destination);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard refused: the address is on screen to select by hand.
    }
  };

  const markPaid = async () => {
    setSending(true);
    setError(null);
    try {
      const { data } = await api.post<RelayedRefund>(`/db_api/refund/${refund.id}/mark-paid`);
      onSettled(data);
    } catch (e) {
      setError(extractApiErrorCode(e) === 'REFUND_NOT_PAYABLE' ? NOT_PAYABLE : extractApiError(e));
    } finally {
      setSending(false);
    }
  };

  const closeButton = onClose && (
    <Button variant="text" onClick={onClose} sx={{ textTransform: 'none', fontWeight: 600 }}>Close</Button>
  );

  const record = [
    [`Destination given by ${clientName}`, refund.destination_given_at],
    ['Marked paid by you', refund.marked_paid_at],
    ['Confirmed on the network', txid ? refund.settled_at : null],
  ].flatMap(([label, at]) => {
    const when = formatWhen(at, true);
    return when ? [`${label} · ${when}`] : [];
  });

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      {cancelledOn && (
        <Typography variant="body2" color="text.secondary">
          Cancelled consultation, <Box component="b" sx={{ color: 'text.primary' }}>{cancelledOn}</Box>.
        </Typography>
      )}
      <Box>
        <Typography variant="overline" color="text.secondary" sx={{ display: 'block', lineHeight: 1.6 }}>{settled ? 'Refund sent' : 'Refund owed'}</Typography>
        <Typography variant="h4" component="p" sx={{ fontWeight: 600, lineHeight: 1 }}>
          {refund.amount_sats.toLocaleString('en-US')} sats
        </Typography>
      </Box>

      {settled && (
        <Alert severity="success">
          {txid
            ? 'Refunded.'
            : `You marked this refund as sent${formatWhen(refund.settled_at, false) ? ` on ${formatWhen(refund.settled_at, false)}` : ''}.`}
        </Alert>
      )}

      {!settled && !destination && (
        <Alert severity="info">{clientName} has not said where to send it yet. You will be told when they do.</Alert>
      )}

      {!settled && destination && (
        <Box component="ol" aria-label="Refund steps" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column' }}>
          <Box component="li" sx={{ display: 'flex', gap: 1.5 }}>
            <StepRail n={1} on last={false} />
            <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1, pb: 2, pt: 0.25 }}>
              <Typography variant="body2">Copy what {clientName} gave and pay it from your own wallet or node.</Typography>
              <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: '6px', px: 1.5, py: 1.25, display: 'flex', alignItems: 'center', gap: 1 }}>
                <Box component="code" sx={{ flex: 1, minWidth: 0, fontFamily: MONO, fontSize: '0.75rem', wordBreak: 'break-all', color: 'text.secondary' }}>
                  {destination}
                </Box>
                {copied ? <CheckCircleIcon color="success" fontSize="small" /> : <ContentCopyIcon fontSize="small" color="action" aria-hidden />}
              </Box>
              <Button variant="outlined" fullWidth onClick={copy} startIcon={<ContentCopyIcon fontSize="small" />} sx={{ textTransform: 'none', fontWeight: 600, minHeight: 44 }}>
                Copy
              </Button>
            </Box>
          </Box>
          <Box component="li" sx={{ display: 'flex', gap: 1.5 }}>
            <StepRail n={2} on={false} last />
            <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1, pt: 0.25 }}>
              <Typography variant="body2">Once the payment has left your wallet, tell {clientName}.</Typography>
              <Button
                variant="contained"
                fullWidth
                onClick={markPaid}
                disabled={sending || waitingOnPayment}
                startIcon={sending ? <CircularProgress size={16} color="inherit" /> : undefined}
                sx={{ textTransform: 'none', fontWeight: 600, minHeight: 44 }}
              >
                I have paid this refund
              </Button>
              <Typography variant="body2" color="text.secondary">
                {`MoreInLaw does not check the payment. Pressing this tells ${clientName} you paid.`}
              </Typography>
              {waitingOnPayment && (
                <Alert severity="info">{clientName}'s own payment has not confirmed yet. You can mark this as paid once it has.</Alert>
              )}
            </Box>
          </Box>
        </Box>
      )}

      {settled && txid && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          {shortfall && <Typography variant="body2" sx={{ fontWeight: 600 }}>{shortfall}</Typography>}
          <Typography variant="body2" color="text.secondary">Transaction</Typography>
          <Box component="code" sx={{ fontFamily: MONO, fontSize: '0.8rem' }}>{shortHash(txid)}</Box>
        </Box>
      )}

      {error && <Alert severity="error">{error}</Alert>}

      {record.length > 0 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, pt: 1.5, borderTop: '1px solid', borderColor: 'divider' }}>
          <Typography variant="overline" color="text.secondary" sx={{ lineHeight: 1.6 }}>Record</Typography>
          {record.map((line) => (
            <Typography key={line} variant="body2" color="text.secondary">{line}</Typography>
          ))}
        </Box>
      )}

      {closeButton && <Box sx={{ display: 'flex', justifyContent: 'flex-end', pt: 0.5 }}>{closeButton}</Box>}
    </Box>
  );
}
