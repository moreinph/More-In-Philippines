// The phone (MIL - Offline /app) consultation card: lawyer, date, time and a status pill, and
// tapping it opens the details in place (matter, duration, Reschedule, Cancel, and the refund
// panel for a cancelled booking the lawyer refunds by hand). There is no Join here: inside the app
// the call is joined from its Dashboard, whose room has the camera, the background call and the
// notifications; this frame has none of them, so a Join here opened a room with no video.
import { useState } from 'react';
import { Box, Button, ButtonBase, Chip, Collapse, Typography } from '@mui/material';
import { InitialsAvatar } from '../Utils/LawyerPrimitives';
import { STATUS_META, type Consultation } from './Home';
import { cancelledLabel } from './cancelledLabel';
import RescheduleDialog from './Calendar/RescheduleDialog';
import { currentBookingWindow } from './Calendar/bookingAvailability';
import CancelBookingDialog from './Calendar/CancelBookingDialog';
import RefundPanel from './RefundPanel';
import { refundChipLabel } from './refundProgress';
import CancelNote from './CancelNote';
import { cancelClosed } from './consultationCardTime';

export default function EmbedConsultationCard({ consultation, onChanged }: { consultation: Consultation; onChanged?: () => void }) {
  const [open, setOpen] = useState(false);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const meta = STATUS_META[consultation.status];
  const canManage = consultation.status === 'ready' || consultation.status === 'upcoming';
  const cancelIsClosed = cancelClosed(consultation.startTime);
  const refund = consultation.pendingRefund;
  const refundLabel = refund ? refundChipLabel(refund.status) : null;

  return (
    <Box sx={{ bgcolor: 'background.paper', borderRadius: '18px' }}>
      <ButtonBase
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={`${consultation.lawyerName}, ${consultation.date} ${consultation.time}`}
        sx={{ display: 'flex', width: '100%', textAlign: 'left', gap: 1.5, p: 2, alignItems: 'center', minHeight: 44, borderRadius: '18px' }}
      >
        <InitialsAvatar name={consultation.lawyerName} size={38} />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography sx={{ fontSize: 15, fontWeight: 600 }} noWrap>
            {consultation.lawyerName}
          </Typography>
          <Typography variant="body2" color="text.secondary">{consultation.date} · {consultation.time}</Typography>
        </Box>
        <Chip
          label={consultation.status === 'cancelled' ? cancelledLabel(consultation) : meta.label}
          size="small"
          variant="outlined"
          color={meta.color === 'default' ? undefined : meta.color}
        />
      </ButtonBase>

      <Collapse in={open} unmountOnExit>
        <Box sx={{ display: 'grid', gap: 1.25, px: 2, pb: 2, pt: 0.5 }}>
          {consultation.matter && <Typography variant="body2" color="text.secondary">§ {consultation.matter}</Typography>}
          {(consultation.pendingReschedule || refundLabel) && (
            <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
              {consultation.pendingReschedule && <Chip size="small" color="warning" label="Reschedule requested" />}
              {refundLabel && <Chip size="small" color={refundLabel === 'Refunded' ? 'success' : 'info'} label={refundLabel} />}
            </Box>
          )}
          {refund && (
            <RefundPanel refund={refund} lawyerName={consultation.lawyerName} lawyerNpub={consultation.lawyerNpub ?? null} compact onChanged={onChanged} />
          )}
          <Typography variant="body2">{consultation.duration} min · Virtual Room</Typography>

          {consultation.status !== 'completed' && (
            <Box sx={{ display: 'grid', gap: 1 }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {/* The Dashboard's Join opens 15 minutes before the start, earlier than 'ready'. */}
                {(consultation.status === 'ready' || consultation.status === 'upcoming') &&
                  'Join from your Dashboard, from 15 minutes before the start.'}
                {consultation.status === 'pending_verification' && 'Waiting for your payment to confirm'}
                {consultation.status === 'cancelled' && cancelledLabel(consultation)}
              </Typography>
              {canManage && (
                <Box sx={{ display: 'flex', gap: 1 }}>
                  <Button fullWidth variant="outlined" disabled={Boolean(consultation.pendingReschedule)} onClick={() => setRescheduleOpen(true)} sx={{ minHeight: 44, textTransform: 'none' }}>
                    {consultation.pendingReschedule ? 'Reschedule pending' : 'Reschedule'}
                  </Button>
                  <Button fullWidth variant="outlined" color="error" disabled={cancelIsClosed} onClick={() => setCancelOpen(true)} sx={{ minHeight: 44, textTransform: 'none' }}>
                    Cancel
                  </Button>
                </Box>
              )}
              {canManage && <CancelNote startTime={consultation.startTime} sx={{ justifySelf: 'end', textAlign: 'right' }} />}
            </Box>
          )}
        </Box>
      </Collapse>

      {rescheduleOpen && (
        <RescheduleDialog
          open={rescheduleOpen}
          onClose={() => setRescheduleOpen(false)}
          slotId={consultation.slotId}
          lawyerId={Number(consultation.lawyerId)}
          current={currentBookingWindow(consultation.startTime, consultation.duration, consultation.lawyerName)}
          onSubmitted={() => onChanged?.()}
        />
      )}
      {cancelOpen && (
        <CancelBookingDialog
          open={cancelOpen}
          onClose={() => setCancelOpen(false)}
          slotId={consultation.slotId}
          onCancelled={() => onChanged?.()}
        />
      )}
    </Box>
  );
}
