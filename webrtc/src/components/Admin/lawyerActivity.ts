// How a lawyer's to-do alerts look in the bell menu: the colour and icon for each kind, and the
// link under it ("View booking", "Open Counsel"). This runs when the lawyer opens the bell; they
// would report an alert with the wrong colour or icon, or a link that names a page the click
// does not open.

import type { SvgIconComponent } from '@mui/icons-material';
import ConnectWithoutContactOutlinedIcon from '@mui/icons-material/ConnectWithoutContactOutlined';
import EventAvailableIcon from '@mui/icons-material/EventAvailable';
import EventBusyOutlinedIcon from '@mui/icons-material/EventBusyOutlined';
import EventOutlinedIcon from '@mui/icons-material/EventOutlined';
import EventRepeatIcon from '@mui/icons-material/EventRepeat';
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import MeetingRoomOutlinedIcon from '@mui/icons-material/MeetingRoomOutlined';
import PaidOutlinedIcon from '@mui/icons-material/PaidOutlined';
import PaymentsOutlinedIcon from '@mui/icons-material/PaymentsOutlined';
import SyncProblemOutlinedIcon from '@mui/icons-material/SyncProblemOutlined';
import type { ActivityRowModel } from '../Client/ActivityPanel';
import type { NotificationTone } from '../Client/notificationPresentation';
import type { LawyerNotification, LawyerNotificationKind } from './useLawyerNotifications';

// Records, so a new kind without a colour and icon fails to compile.
export const LAWYER_KIND_TONE: Record<LawyerNotificationKind, NotificationTone> = {
  booking: 'info',
  pro_bono: 'warning',
  referral: 'info',
  reschedule: 'info',
  cancellation: 'error',
  refund: 'warning',
  reminder: 'warning',
  payment: 'success',
  room: 'warning',
  calendar: 'warning',
};

export const LAWYER_KIND_ICON: Record<LawyerNotificationKind, SvgIconComponent> = {
  booking: EventAvailableIcon,
  pro_bono: FactCheckOutlinedIcon,
  referral: ConnectWithoutContactOutlinedIcon,
  reschedule: EventRepeatIcon,
  cancellation: EventBusyOutlinedIcon,
  refund: PaidOutlinedIcon,
  reminder: EventOutlinedIcon,
  payment: PaymentsOutlinedIcon,
  room: MeetingRoomOutlinedIcon,
  calendar: SyncProblemOutlinedIcon,
};

/**
 * The link text comes from where the click goes, because `LawyerTopBar` always opens `href`:
 * labelling from the kind instead could promise a page the click does not reach. The tab names
 * match the bar's own (Counsel, Chat, Gain).
 */
export function lawyerNotificationAction(href: string): string | null {
  if (href.startsWith('/admin/bookings/')) return 'View booking';
  if (href === '/lawyer/screening') return 'Review request';
  if (href === '/admin/counsel') return 'Open Counsel';
  if (href.startsWith('/admin/messages')) return 'Open chat';
  if (href === '/admin/gain') return 'Open Gain';
  if (href === '/admin/dashboard') return 'Open dashboard';
  return null;
}

/** Never unread: these are things waiting on the lawyer. A decision item leaves once handled;
 *  an alert backed by a notification row stays until dismissed, so only it gets a ×. */
export function lawyerActivityRow(
  n: LawyerNotification,
  onClick: () => void,
  onDismiss?: () => void,
): ActivityRowModel {
  return {
    key: n.id,
    title: n.title,
    body: n.detail,
    at: n.at,
    tone: LAWYER_KIND_TONE[n.kind],
    Icon: LAWYER_KIND_ICON[n.kind],
    unread: false,
    action: lawyerNotificationAction(n.href),
    onClick,
    onDismiss: n.sourceNotificationId != null ? onDismiss : undefined,
  };
}
