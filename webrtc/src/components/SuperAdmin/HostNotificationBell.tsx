// The bell in the Host Dashboard header, listing alerts with their times and a Mark all as read button.
// A new alert shows at once. This runs when the Host opens the bell. They would report a badge that
// never clears, an alert that only appears after a reload, or an alert that does not open its page.
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Badge, IconButton, Popover } from "@mui/material";
import { keyframes } from "@mui/material/styles";
import NotificationsOutlinedIcon from "@mui/icons-material/NotificationsOutlined";
import {
  fetchNotifications, fetchUnreadCount, markAllNotificationsRead, markNotificationRead, NotificationItem,
} from "../Utils/notificationsApi";
import NotificationList from "../Client/NotificationList";
import { hostNotificationAction } from "../Client/notificationPresentation";
import { LOST_KEYS_PATH } from "./LostKeyReports/lostKeyReportsApi";
import { useActivityRevision } from "../Utils/realtime/useLiveRevision";

// theme.ts keeps its own copy private.
const MOTION_OK = "@media (prefers-reduced-motion: no-preference)";
// The badge's resting transform carries the translate that pins it to the corner, so the
// keyframes repeat it; animating a bare scale() would slide the badge off the bell.
const badgeFade = keyframes({ from: { opacity: 0.5 } });
const badgeRise = keyframes({
  from: { opacity: 0.5, transform: "scale(0.85) translate(50%, -50%)" },
  to: { transform: "scale(1) translate(50%, -50%)" },
});

/**
 * Notification bell for the Host Dashboard shell (Host and paralegals), on the same
 * `/api/notifications` feed as the client bell. A lost-key report opens its review page.
 */
export default function HostNotificationBell({ color }: { color?: string }) {
  const navigate = useNavigate();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<NotificationItem[]>([]);
  // Null until the first count arrives, so opening the dashboard with unread alerts does not
  // flash the badge: it signals that something new came in, not that something is there.
  const lastUnread = useRef<number | null>(null);
  const [badgeKey, setBadgeKey] = useState(0);

  // Read through a ref so opening and closing the menu does not refetch the count.
  const menuOpen = useRef(false);
  useEffect(() => { menuOpen.current = anchor !== null; }, [anchor]);
  const activityRevision = useActivityRevision();
  useEffect(() => {
    let mounted = true;
    const refresh = async () => {
      try {
        const count = await fetchUnreadCount();
        if (mounted) {
          if (lastUnread.current === null) lastUnread.current = count;
          setUnread(count);
        }
      } catch (err) {
        console.warn("Could not fetch unread notification count", err);
      }
      if (activityRevision === 0 || !menuOpen.current) return;
      try {
        const list = await fetchNotifications();
        if (mounted) setItems(list);
      } catch (err) {
        console.warn("Could not fetch notifications", err);
      }
    };
    void refresh();
    return () => { mounted = false; };
  }, [activityRevision]);

  useEffect(() => {
    if (lastUnread.current === null) return;
    if (unread > lastUnread.current) setBadgeKey((k) => k + 1);
    lastUnread.current = unread;
  }, [unread]);

  const open = async (e: React.MouseEvent<HTMLElement>) => {
    setAnchor(e.currentTarget);
    try {
      setItems(await fetchNotifications());
    } catch (err) {
      console.warn("Could not fetch notifications", err);
    }
  };

  const onMarkAllRead = async () => {
    const markedAt = new Date().toISOString();
    setItems((prev) => prev.map((i) => (i.read_at ? i : { ...i, read_at: markedAt })));
    setUnread(0);
    try {
      await markAllNotificationsRead();
    } catch (err) {
      console.warn("Could not mark all notifications read", err);
      try {
        const [count, list] = await Promise.all([fetchUnreadCount(), fetchNotifications()]);
        setUnread(count);
        setItems(list);
      } catch (resyncErr) {
        console.warn("Could not refresh notifications", resyncErr);
      }
    }
  };

  const onItem = async (n: NotificationItem) => {
    if (!n.read_at) {
      setItems((prev) => prev.map((i) => (i.id === n.id ? { ...i, read_at: new Date().toISOString() } : i)));
      setUnread((prev) => Math.max(0, prev - 1));
      try {
        await markNotificationRead(n.id);
      } catch (err) {
        console.warn("Could not mark notification read", err);
      }
    }
    if (n.notif_type === "lost_key_reported" && n.reference_id != null) {
      setAnchor(null);
      navigate(`${LOST_KEYS_PATH}/${n.reference_id}`);
    }
    if (n.notif_type === "release_available") {
      setAnchor(null);
      navigate("/host/updates");
    }
  };

  return (
    <>
      <IconButton
        size="small"
        onClick={open}
        aria-label="Notifications"
        sx={{ color: color ?? "inherit" }}
      >
        <Badge
          key={badgeKey}
          badgeContent={unread > 0 ? unread : null}
          color="primary"
          sx={
            badgeKey > 0
              ? {
                  "& .MuiBadge-badge": {
                    animation: `${badgeFade} 200ms ease-out`,
                    [MOTION_OK]: (t) => ({ animation: `${badgeRise} 200ms ${t.transitions.easing.easeOut}` }),
                  },
                }
              : undefined
          }
        >
          <NotificationsOutlinedIcon sx={{ fontSize: 20 }} />
        </Badge>
      </IconButton>
      <Popover
        open={Boolean(anchor)}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
        transformOrigin={{ vertical: "top", horizontal: "left" }}
      >
        <NotificationList
          width={360}
          items={items}
          onItemClick={onItem}
          onMarkAllRead={onMarkAllRead}
          actionLabel={hostNotificationAction}
        />
      </Popover>
    </>
  );
}
