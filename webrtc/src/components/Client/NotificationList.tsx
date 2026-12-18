// The Activity list inside the client and Host bell menus, turning stored notifications into
// rows with a coloured icon, the update's own words, and a link saying where a click goes. This
// runs when the user opens the bell; they would report the wrong icon or colour for an update,
// or words under it that do not match what it says happened.

import type { SvgIconComponent } from '@mui/icons-material';
import AssignmentIndOutlinedIcon from '@mui/icons-material/AssignmentIndOutlined';
import CancelOutlinedIcon from '@mui/icons-material/CancelOutlined';
import CheckCircleOutlinedIcon from '@mui/icons-material/CheckCircleOutlined';
import CreditCardOutlinedIcon from '@mui/icons-material/CreditCardOutlined';
import CurrencyBitcoinOutlinedIcon from '@mui/icons-material/CurrencyBitcoinOutlined';
import EventAvailableIcon from '@mui/icons-material/EventAvailable';
import EventBusyOutlinedIcon from '@mui/icons-material/EventBusyOutlined';
import EventOutlinedIcon from '@mui/icons-material/EventOutlined';
import EventRepeatIcon from '@mui/icons-material/EventRepeat';
import MeetingRoomOutlinedIcon from '@mui/icons-material/MeetingRoomOutlined';
import PaidOutlinedIcon from '@mui/icons-material/PaidOutlined';
import PaymentsOutlinedIcon from '@mui/icons-material/PaymentsOutlined';
import PersonAddAltOutlinedIcon from '@mui/icons-material/PersonAddAltOutlined';
import PersonOffOutlinedIcon from '@mui/icons-material/PersonOffOutlined';
import SyncProblemOutlinedIcon from '@mui/icons-material/SyncProblemOutlined';
import SystemUpdateAltOutlinedIcon from '@mui/icons-material/SystemUpdateAltOutlined';
import VpnKeyOffOutlinedIcon from '@mui/icons-material/VpnKeyOffOutlined';
import VpnKeyOutlinedIcon from '@mui/icons-material/VpnKeyOutlined';
import { NotificationItem, NotificationType } from '../Utils/notificationsApi';
import ActivityPanel from './ActivityPanel';
import NotificationBody from './NotificationBody';
import { NOTIFICATION_TONE } from './notificationPresentation';

const NOTIFICATION_ICON: Record<NotificationType, SvgIconComponent> = {
  probono_approved: CheckCircleOutlinedIcon,
  probono_rejected: CancelOutlinedIcon,
  payment_verified: CreditCardOutlinedIcon,
  manual_verified: CreditCardOutlinedIcon,
  manual_rejected: CreditCardOutlinedIcon,
  onchain_success: CurrencyBitcoinOutlinedIcon,
  reschedule_requested: EventRepeatIcon,
  reschedule_accepted: EventRepeatIcon,
  reschedule_declined: EventRepeatIcon,
  booking_cancelled: EventBusyOutlinedIcon,
  refund_pending: PaidOutlinedIcon,
  booking_created: EventAvailableIcon,
  refund_settled: PaidOutlinedIcon,
  refund_marked_paid: PaidOutlinedIcon,
  refund_seen: PaidOutlinedIcon,
  refund_confirmed: PaidOutlinedIcon,
  refund_requested: PaidOutlinedIcon,
  booking_reminder: EventOutlinedIcon,
  booking_reminder_soon: EventOutlinedIcon,
  booking_rescheduled: EventRepeatIcon,
  lost_key_reported: VpnKeyOffOutlinedIcon,
  lost_key_decided: VpnKeyOutlinedIcon,
  referral_accepted: PersonAddAltOutlinedIcon,
  referral_declined: PersonOffOutlinedIcon,
  probono_requested: AssignmentIndOutlinedIcon,
  payment_received: PaymentsOutlinedIcon,
  room_knock: MeetingRoomOutlinedIcon,
  room_paid_client: MeetingRoomOutlinedIcon,
  release_available: SystemUpdateAltOutlinedIcon,
  calendar_event_removed: EventBusyOutlinedIcon,
  payment_stray: PaidOutlinedIcon,
  payment_unmatched: PaymentsOutlinedIcon,
  calendar_write_paused: SyncProblemOutlinedIcon,
  calendar_conflict: EventRepeatIcon,
};

interface NotificationListProps {
  items: NotificationItem[];
  /** Menu width in px; the client bar is wider than the Host shell's. */
  width: number;
  onItemClick: (n: NotificationItem) => void;
  onMarkAllRead: () => void;
  /** Text of the link under a row, or null for a row whose click goes nowhere. */
  actionLabel: (n: NotificationItem) => string | null;
  emptyText?: string;
}

export default function NotificationList({
  items,
  width,
  onItemClick,
  onMarkAllRead,
  actionLabel,
  emptyText = 'No activity yet.',
}: NotificationListProps) {
  return (
    <ActivityPanel
      width={width}
      onMarkAllRead={onMarkAllRead}
      emptyText={emptyText}
      rows={items.map((n) => ({
        key: n.id,
        title: n.title,
        body: <NotificationBody n={n} />,
        at: n.created_at,
        tone: NOTIFICATION_TONE[n.notif_type] ?? 'info',
        Icon: NOTIFICATION_ICON[n.notif_type] ?? EventOutlinedIcon,
        unread: !n.read_at,
        action: actionLabel(n),
        onClick: () => onItemClick(n),
      }))}
    />
  );
}
