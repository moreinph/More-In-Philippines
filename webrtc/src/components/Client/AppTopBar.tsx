// The bar across the top of every client page, with the Dashboard, My Consultations and
// Messages tabs. When it misbehaves, the highlighted tab lags behind a click or sits on the
// wrong page. This runs when the user switches tabs, opens alerts or the account menu; they
// would report the highlight not moving, text flickering, or a missing unread badge. The
// alerts menu lists updates by day with their times and has a Mark all as read button, and a new
// alert shows at once; a user would report an alert with no time, a new alert that only appears
// after a reload, or a badge that does not clear after marking all read.
import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AppBar,
  Toolbar,
  Box,
  Typography,
  Button,
  Avatar,
  IconButton,
  Tooltip,
  Badge,
  Popover,
  Drawer,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  ListItemIcon,
  Divider,
  useTheme,
  useMediaQuery,
} from '@mui/material';
import { lighten } from '@mui/material/styles';
import MenuIcon from '@mui/icons-material/Menu';
import HomeOutlinedIcon from '@mui/icons-material/HomeOutlined';
import EventAvailableOutlinedIcon from '@mui/icons-material/EventAvailableOutlined';
import PersonOutlineIcon from '@mui/icons-material/PersonOutlined';
import NotificationsOutlinedIcon from '@mui/icons-material/NotificationsOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import LogoutIcon from '@mui/icons-material/Logout';
import PrivacyTipOutlinedIcon from '@mui/icons-material/PrivacyTipOutlined';
import KeyboardArrowDownRoundedIcon from '@mui/icons-material/KeyboardArrowDownRounded';
import api from '../Utils/apiClient';
import { convertToHex, fetchMetadata } from '../Utils/NostrUtilsGlobal';
import { useOwnPictureState, useTokenState } from '../States/AuthStates';
import { clearNamespacedAccountInfo } from '../Utils/AuthContext';
import { clearChatCache } from '../Utils/chatCache';
import { clearMlsStateCache } from '../Utils/mlsStateCache';
import { clearLastReadCache } from '../Utils/chatLastRead';
import { resetSharedMlsEngine, retireThisDevice } from '../Utils/mlsEngineShared';
import { currentChatSigner, resetChatSigner } from '../Utils/chatSignerAccount';
import { prepareChatForLogout } from '../Chat/chatTabLock';
import { useUnreadInTitle } from '../Chat/unreadTitle';
import { resetIceServers } from '../Utils/iceServers';
import { useThemeState } from '../States/ThemeState';
import { useUnreadMessages } from '../../hooks/useUnreadMessages';
import { useActivityRevision } from '../Utils/realtime/useLiveRevision';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutlined';
import {
  fetchNotifications,
  fetchUnreadCount,
  markAllNotificationsRead,
  markNotificationRead,
  parseNotificationBody,
  NotificationItem,
} from '../Utils/notificationsApi';
import NotificationList from './NotificationList';
import { clientNotificationAction } from './notificationPresentation';
import BrandGlyph from '../Misc/BrandGlyph';
import AccountMenu, { AccountIdentity, logoutColor, logoutHint } from '../Misc/AccountMenu';
import { useProductName } from '../States/BrandingState';
import { confirmLogoutClearsChat } from '../Chat/chatLogoutGuard';

export type ClientTab = 'home' | 'consultations' | 'messages';

const TAB_ROUTES: Record<ClientTab, string> = {
  home: '/home',
  consultations: '/consultations',
  messages: '/messages',
};

const TAB_ITEMS: { tab: ClientTab; label: string; icon: React.ReactNode }[] = [
  { tab: 'home', label: 'Dashboard', icon: <HomeOutlinedIcon sx={{ fontSize: 20 }} /> },
  { tab: 'consultations', label: 'My Consultations', icon: <EventAvailableOutlinedIcon sx={{ fontSize: 20 }} /> },
  { tab: 'messages', label: 'Messages', icon: <ChatBubbleOutlineIcon sx={{ fontSize: 20 }} /> },
];

// Shared with the lawyer bar (`Admin/LawyerTopBar.tsx`), so one tweak restyles both.
export const TAB_PILL_HEIGHT = 56;
export const TAB_PILL_RADIUS = 12;
export const TAB_PILL_LIGHTEN = 0.25;
// One curve for the highlight slide and the label colour, so a label turns dark as the
// highlight arrives under it rather than before.
export const TAB_EASE = '260ms cubic-bezier(0.4,0,0.2,1)';

/**
 * Persistent top bar shared by every logged-in Client View screen (Dashboard,
 * Bookings, Profile) — same 74px fixed-teal bar, folder-style tabs,
 * notifications popover, and avatar menu as the Lawyer View's `LawyerTopBar`,
 * so switching between roles (e.g. a client-turned-lawyer, or just visually
 * moving between the two portals) reads as one consistent app rather than
 * two different ones. Kept as its own component rather than importing
 * `LawyerTopBar` directly: the tab sets, page-theme mapping, and display-name
 * fetch are genuinely different, and this component's exact `Hi, {name}`
 * text is asserted by existing tests (`HomeRoomsState.test.tsx`) — that text
 * stays directly visible (not hidden behind a menu open) so those tests
 * keep working unmodified. Owns display-name fetch and logout so pages using
 * it don't duplicate that logic.
 */
export default function AppTopBar({ activeTab }: { activeTab: ClientTab }) {
  const productName = useProductName();
  const navigate = useNavigate();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)', { noSsr: true });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [notifAnchor, setNotifAnchor] = useState<HTMLElement | null>(null);
  const [avatarAnchor, setAvatarAnchor] = useState<HTMLElement | null>(null);
  const [displayName, setDisplayName] = useState('');
  const picture = useOwnPictureState((s) => s.picture);
  const accountNpub = useTokenState((s) => s.npub);
  const logoutNote = logoutHint();
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);

  const { unread: unreadMessages, clearUnread } = useUnreadMessages('client_unread_messages');
  useUnreadInTitle(unreadMessages);
  const mode = useThemeState((s) => s.mode);
  const toggleMode = useThemeState((s) => s.toggleMode);

  // Sliding active-tab indicator — measures the active button's real position/
  // width (tabs vary in width, e.g. "My Consultations" vs "Profile", so a
  // fixed-fraction slide wouldn't line up) and animates a pill behind the
  // tabs to it. This only visibly slides because AppTopBar persists across
  // navigation (Routes.tsx's ClientLayout).
  //
  // The pill follows `shownTab`, set on the click, not `activeTab`, which comes from the URL:
  // the router applies a navigation as a low-priority update, so the pill waited for the whole
  // Dashboard to render before it started moving. It slides by transform, which the browser can
  // run off the main thread, so it keeps moving while the new page renders; animating `left`
  // froze it whenever React was busy. Labels follow `shownTab` too: keyed to the URL, a label
  // turned dark on the dark bar before the pill had slid under it.
  const tabRefs = useRef<Partial<Record<ClientTab, HTMLButtonElement | null>>>({});
  const [shownTab, setShownTab] = useState<ClientTab>(activeTab);
  useEffect(() => setShownTab(activeTab), [activeTab]);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);


  useLayoutEffect(() => {
    const measure = () => {
      const el = tabRefs.current[shownTab];
      if (el) setIndicator({ left: el.offsetLeft, width: el.offsetWidth });
    };
    measure();
    const rafId = requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', measure);
    };
  }, [shownTab]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const res = await api.get('/db_api/user');
        const npub = res.data.user?.npub;
        let name = res.data.user?.display_name || npub?.slice(0, 8) || 'User';
        let metaPicture: string | null = null;
        if (npub) {
          const meta = await fetchMetadata(convertToHex(npub) as string).catch(() => null);
          const metaName = (meta as { display_name?: string; name?: string } | null)?.display_name
            || (meta as { display_name?: string; name?: string } | null)?.name;
          if (metaName) name = metaName;
          metaPicture = (meta as { picture?: string } | null)?.picture || null;
        }
        if (mounted) {
          setDisplayName(name);
          useOwnPictureState.getState().setPicture(metaPicture);
        }
      } catch {
        if (mounted) setDisplayName('User');
      }
    })();
    return () => { mounted = false; };
  }, []);

  // Read through a ref so opening and closing the menu does not refetch the count.
  const notifMenuOpen = useRef(false);
  useEffect(() => { notifMenuOpen.current = notifAnchor !== null; }, [notifAnchor]);
  const activityRevision = useActivityRevision();
  useEffect(() => {
    let mounted = true;
    const refresh = async () => {
      try {
        const count = await fetchUnreadCount();
        if (mounted) setUnreadNotifications(count);
      } catch (err) {
        console.warn('Could not fetch unread notification count', err);
      }
      if (activityRevision === 0 || !notifMenuOpen.current) return;
      try {
        const list = await fetchNotifications();
        if (mounted) setNotifications(list);
      } catch (err) {
        console.warn('Could not fetch notifications', err);
      }
    };
    refresh();
    return () => { mounted = false; };
  }, [activityRevision]);

  const openNotifications = async (e: React.MouseEvent<HTMLElement>) => {
    setNotifAnchor(e.currentTarget);
    try {
      const list = await fetchNotifications();
      setNotifications(list);
    } catch (err) {
      console.warn('Could not fetch notifications', err);
    }
  };

  const handleMarkAllRead = async () => {
    const markedAt = new Date().toISOString();
    setNotifications((prev) => prev.map((item) => (item.read_at ? item : { ...item, read_at: markedAt })));
    setUnreadNotifications(0);
    try {
      await markAllNotificationsRead();
    } catch (err) {
      console.warn('Could not mark all notifications read', err);
      // Put the list and badge back to what the server holds rather than showing a cleared
      // badge that returns on the next poll.
      try {
        const [count, list] = await Promise.all([fetchUnreadCount(), fetchNotifications()]);
        setUnreadNotifications(count);
        setNotifications(list);
      } catch (resyncErr) {
        console.warn('Could not refresh notifications', resyncErr);
      }
    }
  };

  const handleNotificationClick = async (n: NotificationItem) => {
    if (!n.read_at) {
      setNotifications((prev) => prev.map((item) => (item.id === n.id ? { ...item, read_at: new Date().toISOString() } : item)));
      setUnreadNotifications((prev) => Math.max(0, prev - 1));
      try {
        await markNotificationRead(n.id);
      } catch (err) {
        console.warn('Could not mark notification read', err);
      }
    }
    switch (n.notif_type) {
      case 'probono_approved': {
        const payload = parseNotificationBody(n.body);
        // The tap takes the client to booking; BookingPage fetches the code the approval
        // reserved (GET /probono/codes) and redeems it on Continue, skipping the payment
        // step and the code input. The code is never carried in the notification.
        if (payload?.lawyer_id) {
          setNotifAnchor(null);
          navigate(`/book/${payload.lawyer_id}`, { state: { proBonoApproved: true } });
        }
        break;
      }
      case 'payment_verified':
      case 'manual_verified':
      case 'onchain_success':
      case 'manual_rejected':
      case 'reschedule_accepted':
      case 'reschedule_declined':
      case 'booking_reminder':
      case 'booking_reminder_soon':
      case 'booking_rescheduled':
        // Rejections/reschedule decisions land here too: /consultations is where the
        // client sees the booking's current state (new time, or that it's unchanged) and
        // can act further. Deliberately no clipboard write — nothing actionable to copy.
        setNotifAnchor(null);
        navigate('/consultations');
        break;
      case 'probono_rejected':
        // Mark-read only. The reason IS the payload and is already fully visible in the
        // popover, and there's no client-facing screening-status route to land on — the
        // only screening route is the blank submission form, and dumping a just-rejected
        // client back into it reads as the app not having registered the rejection.
        break;
      case 'refund_pending':
      case 'payment_stray':
      case 'refund_settled':
      case 'refund_marked_paid':
      case 'refund_seen':
      case 'refund_confirmed':
        // My Consultations shows the refund's progress and the Okay that closes it; its
        // Message button is the way to the chat if the money did not arrive.
        setNotifAnchor(null);
        navigate('/consultations');
        break;
    }
  };

  // Logout clears server session, local auth state, and the client-side encrypted
  // chat/MLS caches — this must run even if the API call fails, so a user can never
  // get stuck signed in locally after clicking logout.
  const handleLogout = async () => {
    if (!(await confirmLogoutClearsChat())) return;
    // The tab with chat saves its keys and stops before they're cleared below.
    await prepareChatForLogout();
    const npub = useTokenState.getState().npub;
    const chatSigner = currentChatSigner();
    if (npub && chatSigner) await retireThisDevice(npub, chatSigner);
    const cleanup = () => {
      useTokenState.getState().clearAccessToken();
      clearNamespacedAccountInfo('client');
      localStorage.removeItem('accountInfo');
      if (npub) void clearChatCache(npub);
      if (npub) void clearMlsStateCache(npub);
      if (npub) void clearLastReadCache(npub);
      resetSharedMlsEngine();
      resetChatSigner();
      resetIceServers();
      navigate('/login');
    };
    try {
      await api.post('/api/logout', {}, { withCredentials: true });
      cleanup();
    } catch (e) {
      console.error('Logout failed:', e);
      cleanup();
    }
  };

  const goToTab = (tab: ClientTab) => {
    if (tab === 'messages') clearUnread();
    setShownTab(tab);
    navigate(TAB_ROUTES[tab]);
    setDrawerOpen(false);
  };

  return (
    <>
      <AppBar
        position="sticky"
        sx={{ bgcolor: 'brand.sidebar', color: 'brand.onDark', height: 74, justifyContent: 'center', zIndex: (t) => t.zIndex.drawer + 1 }}
      >
        <Toolbar sx={{ height: 74, minHeight: '74px !important', gap: 1.5 }}>
          <BrandGlyph size={22} surface="dark" />
          {/* Shrinkable, unlike the tab row and the icon buttons either side of it. An
              unshrinkable brand block plus two icon buttons does not fit a 320px phone, and
              nothing clips horizontal overflow globally, so the whole page scrolled sideways. */}
          <Box sx={{ minWidth: 0, lineHeight: 1 }}>
            <Typography noWrap sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: '1.05rem', letterSpacing: '0.12em' }}>
              {productName.toUpperCase()}
            </Typography>
            <Typography noWrap sx={{ fontSize: '0.58rem', letterSpacing: '0.22em', color: 'rgba(247,237,228,0.55)', mt: 0.3 }}>
              CLIENT PORTAL
            </Typography>
          </Box>

          {!isMobile && (
            <Box sx={{ flex: 1, position: 'relative', display: 'flex', alignItems: 'center', gap: 0.5, height: '100%', overflowX: 'auto', ml: 2 }}>
              {/* Sliding active-tab pill — a real element behind the tab
                  buttons rather than each button toggling its own bgcolor,
                  so switching tabs animates a smooth slide instead of an
                  instant snap. Rendered only once measured, so it doesn't
                  flash at (0,0) before the first layout pass. */}
              {indicator && (
                <Box
                  data-testid="tab-indicator"
                  style={{
                    transform: `translateX(${indicator.left}px)`,
                    width: indicator.width,
                    transition: reduceMotion ? 'none' : `transform ${TAB_EASE}, width ${TAB_EASE}`,
                  }}
                  sx={{
                    position: 'absolute',
                    top: '50%',
                    left: 0,
                    height: TAB_PILL_HEIGHT,
                    mt: `-${TAB_PILL_HEIGHT / 2}px`,
                    // Built from `onDark`, not `background.default`: in dark mode the page colour is
                    // almost the bar's own, so a floating pill in it would vanish.
                    bgcolor: lighten(theme.palette.brand.onDark, TAB_PILL_LIGHTEN),
                    borderRadius: `${TAB_PILL_RADIUS}px`,
                    zIndex: 0,
                  }}
                />
              )}
              {TAB_ITEMS.map(({ tab, label, icon }) => {
                const isActive = shownTab === tab;
                return (
                  <Button
                    key={tab}
                    data-tour={`client-tab-${tab}`}
                    ref={(el: HTMLButtonElement | null) => { tabRefs.current[tab] = el; }}
                    onClick={() => goToTab(tab)}
                    style={{ transition: reduceMotion ? 'none' : `color ${TAB_EASE}` }}
                    sx={{
                      position: 'relative',
                      zIndex: 1,
                      flexDirection: 'column',
                      justifyContent: 'center',
                      gap: 0.5,
                      minWidth: 0,
                      height: TAB_PILL_HEIGHT,
                      px: 1.5,
                      py: 0,
                      borderRadius: `${TAB_PILL_RADIUS}px`,
                      fontSize: '0.72rem',
                      letterSpacing: '0.05em',
                      textTransform: 'none',
                      whiteSpace: 'nowrap',
                      color: isActive ? 'brand.sidebar' : 'rgba(247,237,228,0.72)',
                      bgcolor: 'transparent',
                      '&:hover': { color: isActive ? 'brand.sidebar' : 'brand.onDark', bgcolor: isActive ? 'transparent' : 'rgba(255,255,255,0.06)' },
                      '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: '2px', outlineColor: theme.palette.brand.onDark },
                    }}
                  >
                    {tab === 'messages' && unreadMessages > 0 ? (
                      <Badge badgeContent={unreadMessages} color="error">
                        {icon}
                      </Badge>
                    ) : icon}
                    {label}
                  </Button>
                );
              })}
            </Box>
          )}
          {isMobile && <Box sx={{ flex: 1 }} />}

          {isMobile && (
            <IconButton sx={{ color: 'brand.onDark' }} onClick={() => setDrawerOpen(true)}>
              <MenuIcon />
            </IconButton>
          )}

          {/* Theme toggle. Lives in the bar rather than floating over the page: as a
              bottom-right FAB it sat on top of the chat composer's send button, and any
              fixed corner is someone's content on some page. */}
          <Tooltip title={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
            <IconButton
              onClick={toggleMode}
              aria-label={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              sx={{ color: '#F7EDE4', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '10px' }}
            >
              {mode === 'dark' ? <LightModeOutlinedIcon sx={{ fontSize: 20 }} /> : <DarkModeOutlinedIcon sx={{ fontSize: 20 }} />}
            </IconButton>
          </Tooltip>

          <IconButton
            sx={{ color: '#F7EDE4', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '10px' }}
            onClick={openNotifications}
            data-tour="tour-notifications"
            aria-label="Notifications"
          >
            <Badge badgeContent={unreadNotifications > 0 ? unreadNotifications : null} color="primary">
              <NotificationsOutlinedIcon sx={{ fontSize: 20 }} />
            </Badge>
          </IconButton>

          {!isMobile && (
            <Button
              onClick={(e) => setAvatarAnchor(e.currentTarget)}
              aria-haspopup="menu"
              aria-controls={avatarAnchor ? 'client-account-menu' : undefined}
              aria-expanded={Boolean(avatarAnchor)}
              sx={{
                ml: 1,
                textTransform: 'none',
                color: 'brand.onDark',
                bgcolor: avatarAnchor ? 'rgba(255,255,255,0.12)' : undefined,
              }}
              endIcon={
                <KeyboardArrowDownRoundedIcon
                  sx={{
                    transform: avatarAnchor ? 'rotate(180deg)' : 'none',
                    transition: reduceMotion ? 'none' : 'transform 160ms',
                  }}
                />
              }
              startIcon={
                <Avatar
                  data-testid="user-avatar"
                  src={picture || undefined}
                  sx={{ width: 32, height: 32, fontSize: '0.9rem', border: '1px solid rgba(255,255,255,0.2)' }}
                >
                  {displayName[0]}
                </Avatar>
              }
            >
              Hi, {displayName}
            </Button>
          )}

          <AccountMenu
            id="client-account-menu"
            anchorEl={avatarAnchor}
            onClose={() => setAvatarAnchor(null)}
            name={displayName || 'User'}
            roleLabel="Client"
            npub={accountNpub}
            picture={picture}
            profilePath="/profile"
            onLogout={handleLogout}
          />
        </Toolbar>
      </AppBar>

      <Popover
        open={Boolean(notifAnchor)}
        anchorEl={notifAnchor}
        onClose={() => setNotifAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        <NotificationList
          width={400}
          items={notifications}
          onItemClick={handleNotificationClick}
          onMarkAllRead={handleMarkAllRead}
          actionLabel={clientNotificationAction}
        />
      </Popover>

      {/* Above the AppBar, not under it. The AppBar sits at `drawer + 1` — right for a
          permanent drawer, wrong for this temporary one, which was rendering beneath it so
          its first 74px were covered: the brand never showed and the first tabs looked
          cropped against the top edge. */}
      <Drawer
        anchor="left"
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        sx={{ zIndex: (t) => t.zIndex.drawer + 2 }}
      >
        <List sx={{ width: 250 }}>
          {/* Same mark and wordmark as the AppBar, so the drawer reads as the same product
              rather than an unlabelled list of links. */}
          <ListItem sx={{ gap: 1.5, bgcolor: 'brand.sidebar', color: 'brand.onDark', py: 2 }}>
            <BrandGlyph size={22} surface="dark" />
            <Box sx={{ minWidth: 0, lineHeight: 1 }}>
              <Typography noWrap sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: '1.05rem', letterSpacing: '0.12em' }}>
                {productName.toUpperCase()}
              </Typography>
              <Typography noWrap sx={{ fontSize: '0.58rem', letterSpacing: '0.22em', color: 'rgba(247,237,228,0.55)', mt: 0.3 }}>
                CLIENT PORTAL
              </Typography>
            </Box>
          </ListItem>
          <AccountIdentity name={displayName || 'User'} roleLabel="Client" npub={accountNpub} picture={picture} />
          <Divider />
          {TAB_ITEMS.map(({ tab, label, icon }) => (
            <ListItemButton
              key={tab}
              selected={activeTab === tab}
              onClick={() => goToTab(tab)}
            >
              {/* The tab icons the top bar shows; the drawer was text-only. */}
              <ListItemIcon sx={{ minWidth: 36, color: 'inherit' }}>{icon}</ListItemIcon>
              <ListItemText
                primary={
                  tab === 'messages' && unreadMessages > 0 ? (
                    <Badge badgeContent={unreadMessages} color="error" sx={{ '& .MuiBadge-badge': { right: -12 } }}>
                      {label}
                    </Badge>
                  ) : (
                    label
                  )
                }
              />
            </ListItemButton>
          ))}
          <Divider />
          <ListItemButton onClick={() => { setDrawerOpen(false); navigate('/profile'); }}>
            <ListItemIcon sx={{ minWidth: 36, color: 'inherit' }}><PersonOutlineIcon fontSize="small" /></ListItemIcon>
            <ListItemText primary="Profile" />
          </ListItemButton>
          <ListItemButton onClick={() => { setDrawerOpen(false); navigate('/privacy'); }}>
            <ListItemIcon sx={{ minWidth: 36, color: 'inherit' }}><PrivacyTipOutlinedIcon fontSize="small" /></ListItemIcon>
            <ListItemText primary="Privacy Notice" />
          </ListItemButton>
          <Divider />
          <ListItemButton
            aria-label="Logout"
            aria-describedby={logoutNote ? 'client-drawer-logout-hint' : undefined}
            onClick={handleLogout}
            sx={{ color: logoutColor }}
          >
            <ListItemIcon sx={{ minWidth: 36, color: 'inherit' }}><LogoutIcon fontSize="small" /></ListItemIcon>
            <ListItemText
              primary="Logout"
              secondary={logoutNote}
              slotProps={{ secondary: { id: 'client-drawer-logout-hint' } }}
            />
          </ListItemButton>
        </List>
      </Drawer>

    </>
  );
}
