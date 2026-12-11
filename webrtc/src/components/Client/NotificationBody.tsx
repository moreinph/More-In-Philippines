// Writes the sentence under each bell entry, such as who sent a refund, when a consultation starts,
// or that a newer MoreInLaw version is out and how to update. Missing details give plainer wording.
// This runs when the user opens the bell. They would report a vague sentence or a wrong name.

import { Box, Typography } from '@mui/material';
import { NotificationItem, parseNotificationBody } from '../Utils/notificationsApi';
import { READY_WINDOW_MS } from './consultationCardTime';
import { reminderWhen } from './notificationPresentation';
import { useLawyerDisplayName } from './useLawyerDisplayName';
import ProBonoNotificationBody from './ProBonoNotificationBody';

/**
 * Shared word-break so a legacy plain-prose body — or, in principle, any string this
 * component didn't compose itself — can never force the popover to overflow
 * horizontally, regardless of how long an unbroken run of characters it contains.
 */
const NO_OVERFLOW_SX = { overflowWrap: 'anywhere', wordBreak: 'break-word' } as const;

/** The attorney's own words, set apart from app copy so it reads as a quote, not a status. */
function ReasonQuote({ reason }: { reason?: string | null }) {
  if (!reason) return null;
  return (
    <Box sx={{ mt: 0.5, pl: 1, borderLeft: '2px solid', borderColor: 'divider', minWidth: 0 }}>
      <Typography variant="caption" color="text.secondary" sx={{ fontStyle: 'italic', ...NO_OVERFLOW_SX }}>
        {reason}
      </Typography>
    </Box>
  );
}

function Caption({ children }: { children: React.ReactNode }) {
  return (
    <Typography variant="caption" color="text.secondary" sx={NO_OVERFLOW_SX}>
      {children}
    </Typography>
  );
}

/**
 * Renders the body of any notification, switching on `notif_type`.
 *
 * Parsing and lawyer-name resolution live here rather than in per-type components so the
 * Nostr lookup happens once per row — it's the only non-trivial logic in the render path,
 * and duplicating it across five siblings was the reason for centralizing.
 *
 * Two fallbacks, both load-bearing:
 *  - Unparseable body → render it raw. Rows created before the structured-JSON convention
 *    hold plain prose, and there's deliberately no backfill for them.
 *  - `lawyerName === null` → generic copy that names no one. The name legitimately fails to
 *    resolve (unreachable relay, no kind-0 profile), and "Atty. undefined" is worse than
 *    a sentence that simply doesn't mention them.
 */
export default function NotificationBody({ n }: { n: NotificationItem }) {
  const parsed = parseNotificationBody(n.body);
  const lawyerName = useLawyerDisplayName(parsed?.lawyer_npub);
  // Same lookup, just keyed off the client's npub — used by the reverse-direction
  // notifications (a lawyer being told about something a client did).
  const clientName = useLawyerDisplayName(parsed?.client_npub);

  if (!parsed) {
    return <Caption>{n.body}</Caption>;
  }

  switch (n.notif_type) {
    case 'probono_approved':
      return (
        <ProBonoNotificationBody
          lawyerName={lawyerName}
          // Same condition AppTopBar's handler routes on, so the caption always describes
          // what the tap will actually do.
          canBook={typeof parsed.lawyer_id === 'number'}
        />
      );

    case 'probono_rejected':
      return (
        <Box>
          <Caption>
            {lawyerName
              ? `Atty. ${lawyerName} could not approve your pro bono request.`
              : 'Your pro bono request was declined.'}
          </Caption>
          <ReasonQuote reason={parsed.reason} />
        </Box>
      );

    case 'payment_verified':
    case 'manual_verified':
      return (
        <Caption>
          {lawyerName
            ? `Atty. ${lawyerName} has verified your payment.`
            : 'Your payment has been verified.'}
        </Caption>
      );

    case 'manual_rejected':
      return (
        <Box>
          <Caption>
            {lawyerName
              ? `Atty. ${lawyerName} could not verify your payment.`
              : 'Your payment could not be verified.'}
          </Caption>
          <ReasonQuote reason={parsed.reason} />
        </Box>
      );

    case 'onchain_success':
      return (
        <Box>
          <Caption>
            {lawyerName
              ? `Your payment to Atty. ${lawyerName} has been confirmed`
              : 'Your onchain payment has been confirmed.'}
          </Caption>
          {typeof parsed.amount_sats === 'number' ? (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', mt: 0.25, opacity: 0.6, ...NO_OVERFLOW_SX }}
            >
              {parsed.amount_sats.toLocaleString()} sats
            </Typography>
          ) : null}
        </Box>
      );

    case 'reschedule_requested':
      return (
        <Caption>
          {clientName
            ? `${clientName} requested a new time for their booking.`
            : 'A client requested a new time for their booking.'}
        </Caption>
      );

    case 'reschedule_accepted':
      return (
        <Caption>
          {lawyerName
            ? `Atty. ${lawyerName} accepted your reschedule request.`
            : 'Your reschedule request was accepted.'}
        </Caption>
      );

    case 'reschedule_declined':
      return (
        <Caption>
          {lawyerName
            ? `Atty. ${lawyerName} declined your reschedule request.`
            : 'Your reschedule request was declined.'}
        </Caption>
      );

    case 'booking_cancelled':
      return (
        <Caption>
          {clientName
            ? `${clientName} cancelled their booking.`
            : 'A client cancelled their booking.'}
        </Caption>
      );

    case 'refund_pending':
      return (
        <Caption>
          {clientName
            ? `A refund is owed to ${clientName} for their cancelled booking.`
            : 'A refund is owed for a cancelled booking.'}
        </Caption>
      );

    case 'refund_requested': {
      const amount = typeof parsed.amount_sats === 'number' ? ` of ${parsed.amount_sats.toLocaleString('en-US')} sats` : '';
      return <Caption>{`${clientName ?? 'A client'} asked for their refund${amount}.`}</Caption>;
    }

    case 'booking_created':
      return (
        <Caption>
          {clientName
            ? `${clientName} booked a consultation with you.`
            : 'A client booked a consultation with you.'}
        </Caption>
      );

    case 'booking_reminder':
    case 'booking_reminder_soon': {
      const start = parsed.start_time ? new Date(parsed.start_time) : null;
      const who = clientName ?? (lawyerName ? `Atty. ${lawyerName}` : null);
      if (!start || Number.isNaN(start.getTime())) {
        return <Caption>{`Your consultation${who ? ` with ${who}` : ''} starts soon.`}</Caption>;
      }
      const opens = new Date(start.getTime() - READY_WINDOW_MS).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      const when = reminderWhen(start);
      return (
        <Caption>
          {`${who ? `With ${who}, ${when}` : `${when[0].toUpperCase()}${when.slice(1)}`}. The room opens at ${opens}.`}
        </Caption>
      );
    }

    case 'booking_rescheduled': {
      const at = parsed.start_time ? new Date(parsed.start_time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : null;
      return (
        <Caption>
          {`${lawyerName ? `Atty. ${lawyerName}` : 'Your lawyer'} moved your consultation${at ? ` to ${at}` : ''}.`}
        </Caption>
      );
    }

    case 'refund_settled':
      return (
        <Box>
          <Caption>
            {lawyerName
              ? `Atty. ${lawyerName} sent your refund.`
              : 'Your refund has been sent.'}
          </Caption>
          {typeof parsed.amount_sats === 'number' ? (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', mt: 0.25, opacity: 0.6, ...NO_OVERFLOW_SX }}
            >
              {parsed.amount_sats.toLocaleString()} sats
            </Typography>
          ) : null}
        </Box>
      );

    case 'refund_marked_paid':
      return (
        <Caption>
          {`${lawyerName ? `Atty. ${lawyerName}` : 'Your lawyer'} marked your refund as paid.`}
        </Caption>
      );

    case 'refund_seen':
      return (
        <Caption>
          {`${lawyerName ? `Atty. ${lawyerName}'s` : 'Your'} refund payment has been seen on the network. It is confirming.`}
        </Caption>
      );

    case 'refund_confirmed':
      return (
        <Box>
          <Caption>
            {typeof parsed.amount_sats === 'number'
              ? `Your refund of ${parsed.amount_sats.toLocaleString('en-US')} sats has confirmed.`
              : 'Your refund has confirmed.'}
          </Caption>
        </Box>
      );

    case 'lost_key_reported': {
      const at = parsed.reported_at ? new Date(parsed.reported_at).toLocaleString() : null;
      return (
        <Box>
          <Caption>
            {`${parsed.lawyer_name ?? 'A lawyer'} (${parsed.role ?? 'lawyer'}) reported a lost key${at ? ` on ${at}` : ''}.`}
          </Caption>
          {parsed.lawyer_npub ? (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', mt: 0.25, opacity: 0.6, ...NO_OVERFLOW_SX }}
            >
              {parsed.lawyer_npub}
            </Typography>
          ) : null}
        </Box>
      );
    }

    case 'lost_key_decided':
      return (
        <Caption>
          {parsed.decision === 'reinstated'
            ? 'Your key was reinstated. Verify again in VD to use your lawyer account.'
            : parsed.decision === 'moved'
              ? 'Your account was moved to your new key. Your history is kept and the old key stays refused.'
              : 'Your lost-key report was reviewed and the key stays marked as lost. Verify with a new key to continue.'}
        </Caption>
      );

    case 'release_available':
      return (
        <Box>
          <Caption>
            {`MoreInLaw ${parsed.version ?? 'has a new version'} is available. This server runs ${parsed.running ?? 'an older version'}.`}
          </Caption>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: 'block', mt: 0.25, fontFamily: 'monospace', ...NO_OVERFLOW_SX }}
          >
            To update, run on the server: sudo /opt/moreinlaw/scripts/standard-setup/update.sh --web
          </Typography>        </Box>
      );

    default:
      return <Caption>{n.body}</Caption>;
  }
}
