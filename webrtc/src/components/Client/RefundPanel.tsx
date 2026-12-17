// Shows a client where their refund stands, in three named steps, and lets them say where to
// send it: an address, or a Lightning invoice when they paid over Lightning. Once the lawyer says
// they paid, the refund shows as sent and an Okay hides it. This runs when the client opens a
// cancelled, paid consultation. They would report the refund form not saving, "Enter it without
// spaces, up to 512 characters.", a step that never moves on, or a sent refund that will not go away.

import { useId, useState } from 'react';
import { Alert, Box, Button, CircularProgress, InputAdornment, TextField, Typography } from '@mui/material';
import ContentPasteOutlinedIcon from '@mui/icons-material/ContentPasteOutlined';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import api, { extractApiError, extractApiErrorCode } from '../Utils/apiClient';
import { useAppNavigate } from '../../hooks/useAppNavigate';
import type { Consultation } from './Home';
import {
  acknowledgeRefund,
  isRefundAcknowledged,
  refundStep,
  shortHash,
  type RefundStep,
} from './refundProgress';

type Refund = NonNullable<Consultation['pendingRefund']>;

const INVALID_TEXT = 'Enter it without spaces, up to 512 characters.';
const MAX_DESTINATION = 512;
const MONO = '"DM Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const formatSats = (n: number) => n.toLocaleString('en-US');

function formatDay(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function StepNumber({ n, on }: { n: number; on: boolean }) {
  return (
    <Box
      aria-hidden
      sx={{
        width: 26,
        height: 26,
        flexShrink: 0,
        borderRadius: '50%',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '0.75rem',
        fontWeight: 700,
        boxSizing: 'border-box',
        ...(on
          ? { bgcolor: 'primary.main', color: 'primary.contrastText' }
          : { bgcolor: 'background.paper', color: 'primary.main', border: '1.5px solid', borderColor: 'primary.main' }),
      }}
    >
      {n}
    </Box>
  );
}

function Progress({ current, lawyer }: { current: number; lawyer: string }) {
  const steps = ['Where to send it', `${lawyer} sends it`, 'Refund sent'];
  return (
    <Box
      component="ol"
      aria-label="Refund progress"
      sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexWrap: 'wrap', gap: { xs: 1, sm: 2.5 } }}
    >
      {steps.map((label, i) => (
        <Box
          component="li"
          key={label}
          aria-current={i === current ? 'step' : undefined}
          sx={{ display: 'flex', alignItems: 'center', gap: 1, opacity: i > current ? 0.7 : 1 }}
        >
          <StepNumber n={i + 1} on={i <= current} />
          <Typography variant="body2" sx={{ fontWeight: i === current ? 700 : 500 }}>{label}</Typography>
        </Box>
      ))}
    </Box>
  );
}

function NextSteps({ lawyer, lightning }: { lawyer: string; lightning: boolean }) {
  const items: Array<[string, string]> = [
    [lawyer, lightning ? 'Pays the invoice you gave from their wallet.' : 'Pays the address you gave from their wallet.'],
    [lawyer, 'Marks the refund as paid.'],
    ['You', `You are told when ${lawyer} has sent it.`],
  ];
  const headingId = useId();
  return (
    <Box
      component="section"
      aria-labelledby={headingId}
      sx={{ display: 'flex', flexDirection: 'column', gap: 2, p: 2.5, bgcolor: 'brand.band', borderRadius: '10px' }}
    >
      <Box>
        <Typography variant="overline" color="text.secondary" sx={{ display: 'block', lineHeight: 1.6 }}>After you confirm</Typography>
        <Typography id={headingId} variant="h5" component="h4" sx={{ fontWeight: 600, lineHeight: 1.2 }}>What happens next</Typography>
      </Box>
      <Box component="ol" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column' }}>
        {items.map(([who, text], i) => (
          <Box component="li" key={text} sx={{ display: 'flex', gap: 1.5 }}>
            <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flex: '0 0 26px' }}>
              <StepNumber n={i + 1} on={i === 0} />
              {i < items.length - 1 && <Box aria-hidden sx={{ flex: 1, width: 2, my: 0.5, bgcolor: 'divider' }} />}
            </Box>
            <Box sx={{ pb: i < items.length - 1 ? 1.75 : 0, pt: 0.25, minWidth: 0 }}>
              <Typography variant="overline" sx={{ display: 'block', lineHeight: 1.6, color: 'primary.main' }}>{who}</Typography>
              <Typography variant="body2">{text}</Typography>
            </Box>
          </Box>
        ))}
      </Box>
      <Box sx={{ display: 'flex', gap: 1, pt: 1.75, borderTop: '1px solid', borderColor: 'divider', color: 'text.secondary' }}>
        <InfoOutlinedIcon sx={{ fontSize: 16, mt: '2px' }} />
        <Typography variant="body2" color="inherit">
          MoreInLaw only carries messages between you. It doesn't watch the payment. Anything missing is sorted out in your conversation.
        </Typography>
      </Box>
    </Box>
  );
}

function DestinationForm({
  refund,
  lawyer,
  compact,
  initial,
  onSaved,
}: {
  refund: Refund;
  lawyer: string;
  compact: boolean;
  initial: string;
  onSaved: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();
  const warnId = useId();
  const noteId = useId();
  const lightning = refund.originalRail === 'lightning';
  const canPaste = typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';

  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setValue(text.trim());
    } catch {
      // The browser refused clipboard access; the field still takes a typed or pasted value.
    }
  };

  const save = async () => {
    // Edges only: a copied address often carries a trailing newline. Spaces inside mean a
    // broken copy, which the server would refuse anyway.
    const destination = value.trim();
    if (!destination || /\s/.test(destination) || destination.length > MAX_DESTINATION) {
      setError(INVALID_TEXT);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.post(`/db_api/refund/${refund.id}/destination`, { destination });
      onSaved();
    } catch (e) {
      const code = extractApiErrorCode(e);
      if (code === 'REFUND_DESTINATION_LOCKED') {
        onSaved();
      } else {
        setError(code === 'INVALID_DESTINATION' ? INVALID_TEXT : extractApiError(e));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : { xs: '1fr', md: 'minmax(0, 1fr) minmax(0, 1fr)' }, gap: compact ? 2 : 4 }}>
      <Box sx={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 2.5, minWidth: 0 }}>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Typography variant="h4" component="p" sx={{ fontWeight: 400, fontSize: compact ? '1.5rem' : '1.75rem' }}>
            Refund of <Box component="b" sx={{ fontWeight: 700 }}>{formatSats(refund.amountSats)}</Box> sats
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {lawyer} will send it from their own wallet; MoreInLaw never holds it. Paste where it should go.
          </Typography>
        </Box>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <TextField
            id={fieldId}
            label={lightning ? 'Lightning invoice' : 'Refund address'}
            value={value}
            onChange={(e) => { setValue(e.target.value); setError(null); }}
            error={Boolean(error)}
            helperText={error ?? (lightning ? `An invoice for exactly ${formatSats(refund.amountSats)} sats.` : undefined)}
            fullWidth
            autoComplete="off"
            slotProps={{
              htmlInput: { maxLength: MAX_DESTINATION, spellCheck: false, 'aria-describedby': warnId, style: { fontFamily: MONO, fontSize: '0.8rem' } },
              input: canPaste
                ? {
                    endAdornment: (
                      <InputAdornment position="end">
                        <Button size="small" variant="outlined" startIcon={<ContentPasteOutlinedIcon />} onClick={paste} sx={{ textTransform: 'none', fontWeight: 600 }}>
                          Paste
                        </Button>
                      </InputAdornment>
                    ),
                  }
                : undefined,
            }}
          />
          <Alert id={warnId} severity="warning" icon={<WarningAmberOutlinedIcon fontSize="small" />} sx={{ mt: 1 }}>
            Check it carefully. MoreInLaw only catches typos; your lawyer sends to exactly what you paste.
          </Alert>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.5, pt: 2, borderTop: '1px solid', borderColor: 'divider' }}>
          <Button
            variant="contained"
            onClick={save}
            disabled={saving || !value.trim()}
            aria-describedby={noteId}
            startIcon={saving ? <CircularProgress size={16} color="inherit" /> : undefined}
            sx={{ textTransform: 'none', fontWeight: 700, minHeight: 44 }}
          >
            Send to {lawyer}
          </Button>
          <Typography id={noteId} variant="caption" color="text.secondary">{lawyer} will be notified to send your refund.</Typography>
        </Box>
      </Box>
      <NextSteps lawyer={lawyer} lightning={lightning} />
    </Box>
  );
}

/**
 * The client's side of a hand-paid refund. Renders nothing for the old Lightning rail
 * (`relayed: false`), which keeps its own verified flow, or once the client pressed Okay.
 */
export default function RefundPanel({
  refund,
  lawyerName,
  lawyerNpub,
  compact = false,
  onChanged,
  onAcknowledged,
}: {
  refund: Refund;
  lawyerName: string;
  lawyerNpub: string | null;
  compact?: boolean;
  onChanged?: () => void;
  /** After Okay, so a parent can drop the frame it drew around the panel. */
  onAcknowledged?: () => void;
}) {
  const navigate = useAppNavigate();
  const [editing, setEditing] = useState(false);
  const [hidden, setHidden] = useState(() => isRefundAcknowledged(refund.id));

  const step: RefundStep | null = refundStep(refund);
  if (!refund.relayed || step === null || hidden) return null;

  const lawyer = `Atty. ${lawyerName}`;
  const awaitingPayment = step === 'awaiting_payment';
  const showForm = editing || step === 'destination' || (awaitingPayment && !refund.refundDestination);
  const current = step === 'sent' ? 2 : showForm ? 0 : 1;
  const watched = Boolean(refund.refundTxid);

  const saved = () => {
    setEditing(false);
    onChanged?.();
  };

  const messageButton = lawyerNpub && (
    <Button
      variant="outlined"
      onClick={() => navigate(`/messages?peer=${encodeURIComponent(lawyerNpub)}`)}
      sx={{ textTransform: 'none', fontWeight: 600, minHeight: 44 }}
    >
      Message
    </Button>
  );

  const received = refund.receivedSats;
  const shortfall = received != null && received < refund.amountSats
    ? `Received ${formatSats(received)} of ${formatSats(refund.amountSats)} sats.`
    : null;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Progress current={current} lawyer={lawyer} />

      {awaitingPayment && (
        <Alert severity="info">Waiting for your payment to confirm.</Alert>
      )}

      {showForm && (
        <DestinationForm
          refund={refund}
          lawyer={lawyer}
          compact={compact}
          initial={editing ? refund.refundDestination ?? '' : ''}
          onSaved={saved}
        />
      )}

      {!showForm && step === 'waiting_lawyer' && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>Waiting for {lawyer} to send it.</Typography>
          <Typography variant="body2" color="text.secondary">
            Refund of {formatSats(refund.amountSats)} sats, to:
          </Typography>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Box
              component="code"
              sx={{ fontFamily: MONO, fontSize: '0.8rem', wordBreak: 'break-all', px: 1.5, py: 1, borderRadius: '6px', bgcolor: 'action.hover', flex: 1, minWidth: 0 }}
            >
              {refund.refundDestination}
            </Box>
            <Button variant="text" onClick={() => setEditing(true)} sx={{ textTransform: 'none', fontWeight: 600 }}>Change</Button>
          </Box>
        </Box>
      )}

      {step === 'sent' && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          {watched ? (
            <>
              <Typography variant="body2">{`${lawyer}'s refund of ${formatSats(refund.amountSats)} sats has confirmed.`}</Typography>
              {shortfall && <Typography variant="body2" sx={{ fontWeight: 600 }}>{shortfall}</Typography>}
              <Typography variant="body2" color="text.secondary">Transaction</Typography>
              <Box component="code" sx={{ fontFamily: MONO, fontSize: '0.8rem' }}>{shortHash(refund.refundTxid ?? '')}</Box>
            </>
          ) : (
            <>
              <Typography variant="body2">
                {`${lawyer} marked your refund of ${formatSats(refund.amountSats)} sats as sent${formatDay(refund.settledAt) ? ` on ${formatDay(refund.settledAt)}` : ''}.`}
              </Typography>
              <Typography variant="body2" color="text.secondary">
                MoreInLaw does not check the payment. If it has not reached you, message {lawyer}.
              </Typography>
            </>
          )}
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            <Button
              variant="contained"
              onClick={() => { acknowledgeRefund(refund.id); setHidden(true); onAcknowledged?.(); }}
              sx={{ textTransform: 'none', fontWeight: 700, minHeight: 44 }}
            >
              Okay
            </Button>
            {messageButton}
          </Box>
        </Box>
      )}
    </Box>
  );
}
