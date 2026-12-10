// The bar across the top of every lawyer page, with the Dashboard, Schedule, Clients, Chat,
// Counsel and Gain tabs. When it misbehaves, the highlighted tab sits on the wrong page or a
// count is missing. This runs when the lawyer switches tabs, opens alerts or the account
// menu; they would report the highlight not moving or a missing chat or referral badge. The
// alerts menu lists what waits on the lawyer, with times and a link to each; they would report
// an alert with no time or a link that opens the wrong page. An alert stays until the lawyer
// dismisses it with its × or Clear updates; opening it does not remove it.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AppBar,
  Toolbar,
  Box,
  Typography,
  Button,
  IconButton,
  Tooltip,
  Badge,
  Popover,
  Drawer,
  List,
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
import CalendarMonthOutlinedIcon from '@mui/icons-material/CalendarMonthOutlined';
import PeopleAltOutlinedIcon from '@mui/icons-material/PeopleAltOutlined';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutlined';
import ConnectWithoutContactOutlinedIcon from '@mui/icons-material/ConnectWithoutContactOutlined';
import PaidOutlinedIcon from '@mui/icons-material/PaidOutlined';
import NotificationsOutlinedIcon from '@mui/icons-material/NotificationsOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import PersonOutlineIcon from '@mui/icons-material/PersonOutlined';
import LogoutIcon from '@mui/icons-material/Logout';
import PrivacyTipOutlinedIcon from '@mui/icons-material/PrivacyTipOutlined';
import api from '../Utils/apiClient';
import { convertToHex, fetchMetadata } from '../Utils/NostrUtilsGlobal';
import { showAlert } from '../Utils/AlertContext';
import { useThemeState } from '../States/ThemeState';
import { useLawyerNotifications, type LawyerNotification } from './useLawyerNotifications';
import { lawyerActivityRow } from './lawyerActivity';
import ActivityPanel from '../Client/ActivityPanel';
import ProBonoExpiryChip from '../Screening/ProBonoExpiryChip';
import { useLoginState, useOwnPictureState, useTokenState } from '../States/AuthStates';
import { clearNamespacedAccountInfo } from '../Utils/AuthContext';
import { clearChatCache } from '../Utils/chatCache';
import { clearMlsStateCache } from '../Utils/mlsStateCache';
import { clearLastReadCache } from '../Utils/chatLastRead';
import { resetSharedMlsEngine, retireThisDevice } from '../Utils/mlsEngineShared';
import { currentChatSigner, resetChatSigner } from '../Utils/chatSignerAccount';
import { prepareChatForLogout } from '../Chat/chatTabLock';
import { useUnreadInTitle } from '../Chat/unreadTitle';
import { resetIceServers } from '../Utils/iceServers';
import { InitialsAvatar } from '../Utils/LawyerPrimitives';
import VerifiedBadge from '../Utils/VerifiedBadge';
import { useUnreadMessages } from '../../hooks/useUnreadMessages';
import BrandGlyph from '../Misc/BrandGlyph';
import AccountMenu, { AccountIdentity, logoutColor, logoutHint } from '../Misc/AccountMenu';
import { useProductName } from '../States/BrandingState';
import { confirmLogoutClearsChat } from '../Chat/chatLogoutGuard';
import { TAB_EASE, TAB_PILL_HEIGHT, TAB_PILL_LIGHTEN, TAB_PILL_RADIUS } from '../Client/AppTopBar';

export type LawyerTab = 'home' | 'schedule' | 'clients' | 'chat' | 'counsel' | 'gain';

/**
 * Route for each tab. Every `LawyerTab` now has a real page (Gain was the
 * last one wired up), so no entry is `null` today — the type stays
 * `string | null` and `goToTab`'s toast fallback stays in place for any
 * future tab added ahead of its page, matching the brief's "inert tabs fire
 * a toast" spec rather than a dead link.
 */
const TAB_ROUTES: Record<LawyerTab, string | null> = {
  home: '/admin/dashboard',
  schedule: '/admin/calendar',
  clients: '/admin/clients',
  chat: '/admin/messages',
  counsel: '/admin/counsel',
  gain: '/admin/gain',
};

const TAB_ITEMS: { tab: LawyerTab; label: string; icon: React.ReactNode }[] = [
  { tab: 'home', label: 'Dashboard', icon: <HomeOutlinedIcon sx={{ fontSize: 20 }} /> },
  { tab: 'schedule', label: 'Schedule', icon: <CalendarMonthOutlinedIcon sx={{ fontSize: 20 }} /> },
  { tab: 'clients', label: 'Clients', icon: <PeopleAltOutlinedIcon sx={{ fontSize: 20 }} /> },
  { tab: 'chat', label: 'Chat', icon: <ChatBubbleOutlineIcon sx={{ fontSize: 20 }} /> },
  { tab: 'counsel', label: 'Counsel', icon: <ConnectWithoutContactOutlinedIcon sx={{ fontSize: 20 }} /> },
  { tab: 'gain', label: 'Gain', icon: <PaidOutlinedIcon sx={{ fontSize: 20 }} /> },
];

/**
 * Per-tab page background ("PAGE_THEME" in the brief) — Chat sits on
 * background.paper (a slightly raised surface for the two-pane layout);
 * every other tab sits on the plain page ground. Exported so each tab's
 * page component can read its own background from one place, not hunt.
 */
export const LAWYER_PAGE_THEME: Record<LawyerTab, 'background.default' | 'background.paper'> = {
  home: 'background.default',
  schedule: 'background.default',
  clients: 'background.default',
  chat: 'background.paper',
  counsel: 'background.default',
  gain: 'background.default',
};

/**
 * Shared shell for every Lawyer View (Attorney Portal) tab — 74px fixed-teal
 * bar (does not invert in dark mode, same brand color as Client View's own
 * top bar/ribbon), folder-style tabs (active tab's background matches the
 * page ground below it, per LAWYER_PAGE_THEME), notifications bell, avatar,
 * and a theme-toggle FAB wired to the existing persisted useThemeState store
 * (not a new toggle mechanism — Account.tsx already uses the same store).
 *
 * Kept as its own component rather than sharing Client/AppTopBar.tsx: the
 * two specs genuinely diverge (folder vs underline tabs, 74 vs 64px, no
 * "Hi, {name}" greeting text here, theme FAB + notifications popover only
 * here) — forcing both through one component would mean either regressing
 * AppTopBar's tested Client View behavior or a conditional-heavy component
 * for two distinct designs. See plan doc for a list of lower-risk Client
 * View consolidation opportunities deferred to after Lawyer View ships.
 *
 * Per the brief's own "known gaps" list: the top bar's decorative search
 * pill is intentionally omitted rather than shipped non-functional — no
 * confirmed client-search endpoint to wire it to yet.
 */
export default function LawyerTopBar({ activeTab }: { activeTab: LawyerTab | null }) {
  const productName = useProductName();
  const navigate = useNavigate();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)', { noSsr: true });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [notifAnchor, setNotifAnchor] = useState<HTMLElement | null>(null);
  const [avatarAnchor, setAvatarAnchor] = useState<HTMLElement | null>(null);
  const [isApproved, setIsApproved] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const picture = useOwnPictureState((s) => s.picture);
  const accountNpub = useTokenState((s) => s.npub);
  const logoutNote = logoutHint();
  // One source for the bell and both badges — the bar used to poll approvals on its own,
  // which could disagree with the Requests rail about what was outstanding.
  const notifications = useLawyerNotifications();
  const { unread: unreadMessages, clearUnread } = useUnreadMessages('lawyer_unread_messages');
  useUnreadInTitle(unreadMessages);
  const mode = useThemeState((s) => s.mode);
  const toggleMode = useThemeState((s) => s.toggleMode);

  // Sliding active-tab indicator — same approach as Client/AppTopBar.tsx.
  // activeTab can be null (Profile isn't one of the folder tabs), in which
  // case no button is measured and the indicator simply doesn't render.
  const tabRefs = useRef<Partial<Record<LawyerTab, HTMLButtonElement | null>>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const el = activeTab ? tabRefs.current[activeTab] : null;
      setIndicator(el ? { left: el.offsetLeft, width: el.offsetWidth } : null);
    };
    measure();
    const rafId = requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', measure);
    };
  }, [activeTab]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const res = await api.get('/db_api/user');
        const npub = res.data.user?.npub;
        if (mounted) setIsApproved(Boolean(res.data.user?.is_lawyer) && res.data.user?.approval_status === 'approved');
        if (npub) {
          const meta = await fetchMetadata(convertToHex(npub) as string).catch(() => null);
          const name = (meta as { display_name?: string; name?: string } | null)?.display_name
            || (meta as { display_name?: string; name?: string } | null)?.name
            || res.data.user?.verified_name
            || npub;
          if (mounted) {
            setDisplayName(name);
            useOwnPictureState.getState().setPicture((meta as { picture?: string } | null)?.picture || null);
          }
        }
      } catch {
        if (mounted) setDisplayName('Attorney');
      }
    })();
    return () => { mounted = false; };
  }, []);

  const openNotifications = (e: React.MouseEvent<HTMLElement>) => {
    setNotifAnchor(e.currentTarget);
  };

  const handleNotificationClick = (n: LawyerNotification) => {
    setNotifAnchor(null);
    navigate(n.href);
  };

  const handleLogout = async () => {
    if (!(await confirmLogoutClearsChat())) return;
    // The tab with chat saves its keys and stops before they're cleared below.
    await prepareChatForLogout();
    const npub = useTokenState.getState().npub;
    const chatSigner = currentChatSigner();
    if (npub && chatSigner) await retireThisDevice(npub, chatSigner);
    try {
      await api.post('/api/logout', {}, { withCredentials: true });
    } catch (error) {
      console.error('Logout failed:', error);
    } finally {
      useLoginState.getState().clearFormData();
      useTokenState.getState().clearAccessToken();
      clearNamespacedAccountInfo('lawyer');
      localStorage.removeItem('accountInfo');
      if (npub) void clearChatCache(npub);
      if (npub) void clearMlsStateCache(npub);
      if (npub) void clearLastReadCache(npub);
      resetSharedMlsEngine();
      resetChatSigner();
      resetIceServers();
      navigate('/admin');
    }
  };

  const goToTab = (tab: LawyerTab) => {
    const route = TAB_ROUTES[tab];
    if (route) {
      if (tab === 'chat') clearUnread();
      navigate(route);
    } else {
      const label = TAB_ITEMS.find((t) => t.tab === tab)?.label ?? tab;
      showAlert(`${label} isn't built yet.`, 'info');
    }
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
          {/* Shrinkable: an unshrinkable brand block plus the icon buttons beside it does not
              fit a 320px phone, and nothing clips horizontal overflow globally. */}
          <Box sx={{ minWidth: 0, lineHeight: 1 }}>
            <Typography noWrap sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: '1.05rem', letterSpacing: '0.12em' }}>
              {productName.toUpperCase()}
            </Typography>
            <Typography noWrap sx={{ fontSize: '0.58rem', letterSpacing: '0.22em', color: 'rgba(247,237,228,0.55)', mt: 0.3 }}>
              ATTORNEY PORTAL
            </Typography>
          </Box>

          {!isMobile && (
            <Box sx={{ flex: 1, position: 'relative', display: 'flex', alignItems: 'center', gap: 0.5, height: '100%', overflowX: 'auto', ml: 2 }}>
              {/* Sliding active-tab pill — see Client/AppTopBar.tsx for the
                  rationale. It floats inside the bar in one cream for every tab, so
                  it no longer follows the page ground (LAWYER_PAGE_THEME): Chat's
                  white page would otherwise give it a different colour. */}
              {indicator && activeTab && (
                <Box
                  data-testid="tab-indicator"
                  style={{
                    left: indicator.left,
                    width: indicator.width,
                    transition: reduceMotion ? 'none' : `left ${TAB_EASE}, width ${TAB_EASE}`,
                  }}
                  sx={{
                    position: 'absolute',
                    top: '50%',
                    height: TAB_PILL_HEIGHT,
                    mt: `-${TAB_PILL_HEIGHT / 2}px`,
                    bgcolor: lighten(theme.palette.brand.onDark, TAB_PILL_LIGHTEN),
                    borderRadius: `${TAB_PILL_RADIUS}px`,
                    zIndex: 0,
                  }}
                />
              )}
              {TAB_ITEMS.map(({ tab, label, icon }) => {
                const isActive = activeTab === tab;
                return (
                  <Button
                    key={tab}
                    data-tour={`lawyer-tab-${tab}`}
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
                    {tab === 'chat' && unreadMessages > 0 ? (
                      <Badge badgeContent={unreadMessages} color="error">
                        {icon}
                      </Badge>
                    ) : tab === 'counsel' && notifications.referrals > 0 ? (
                      // A referral needs an answer from this lawyer, so it gets a count on the
                      // tab rather than only living in the bell.
                      <Badge badgeContent={notifications.referrals} color="error">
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

          {!isMobile && (
            <>
              <ProBonoExpiryChip variant="desktop" />

              {/* One icon: approvals and certificate screening are now the same queue. */}
              <IconButton
                sx={{ color: 'brand.onDark', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '10px' }}
                onClick={() => navigate('/lawyer/screening')}
                aria-label="Eligibility review"
              >
                <Badge badgeContent={notifications.proBono > 0 ? notifications.proBono : null} color="error">
                  <FactCheckOutlinedIcon sx={{ fontSize: 20 }} />
                </Badge>
              </IconButton>
            </>
          )}

          {/* Theme toggle. Lives in the bar rather than floating over the page: as a
              bottom-right FAB it sat on top of the chat composer's send button, and any
              fixed corner is someone's content on some page. */}
          <Tooltip title={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
            <IconButton
              onClick={toggleMode}
              aria-label={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              sx={{ color: 'brand.onDark', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '10px' }}
            >
              {mode === 'dark' ? <LightModeOutlinedIcon sx={{ fontSize: 20 }} /> : <DarkModeOutlinedIcon sx={{ fontSize: 20 }} />}
            </IconButton>
          </Tooltip>

          <IconButton
            sx={{ color: 'brand.onDark', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '10px' }}
            onClick={openNotifications}
            data-tour="tour-notifications"
            aria-label="Notifications"
          >
            <Badge badgeContent={notifications.total} color="error" invisible={notifications.total === 0}>
              <NotificationsOutlinedIcon sx={{ fontSize: 20 }} />
            </Badge>
          </IconButton>

          <IconButton
            onClick={(e) => setAvatarAnchor(e.currentTarget)}
            sx={{ p: 0 }}
            aria-label={displayName || 'Attorney'}
            aria-haspopup="menu"
            aria-controls={avatarAnchor ? 'lawyer-account-menu' : undefined}
            aria-expanded={Boolean(avatarAnchor)}
          >
            <VerifiedBadge verified={isApproved} avatarSize={36}>
              <InitialsAvatar
                name={displayName || 'Attorney'}
                size={36}
                src={picture ?? undefined}
                sx={{ fontSize: '0.9rem', border: '1px solid rgba(255,255,255,0.2)' }}
              />
            </VerifiedBadge>
          </IconButton>

          <AccountMenu
            id="lawyer-account-menu"
            anchorEl={avatarAnchor}
            onClose={() => setAvatarAnchor(null)}
            name={displayName || 'Attorney'}
            roleLabel="Attorney"
            npub={accountNpub}
            verified={isApproved}
            picture={picture}
            profilePath="/admin/profile"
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
        <ActivityPanel
          width={400}
          rows={notifications.items.map((n) =>
            lawyerActivityRow(n, () => handleNotificationClick(n), () => void notifications.dismiss(n)),
          )}
          onDismissAll={() => void notifications.dismissAll()}
          emptyText={notifications.loading ? 'Checking…' : 'Nothing needs your decision.'}
        />
      </Popover>

      {/* Above the AppBar, which sits at `drawer + 1` — right for a permanent drawer, wrong for
          this temporary one, which was rendering beneath it with its first 74px covered. */}
      <Drawer
        anchor="left"
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        sx={{ zIndex: (t) => t.zIndex.drawer + 2 }}
      >
        <List sx={{ width: 250 }}>
          {/* Same mark and wordmark as the bar, so the drawer reads as the same product. */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, px: 2, py: 2, bgcolor: 'brand.sidebar', color: 'brand.onDark' }}>
            <BrandGlyph size={22} surface="dark" />
            <Box sx={{ minWidth: 0, lineHeight: 1 }}>
              <Typography noWrap sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: '1.05rem', letterSpacing: '0.12em' }}>
                {productName.toUpperCase()}
              </Typography>
              <Typography noWrap sx={{ fontSize: '0.58rem', letterSpacing: '0.22em', color: 'rgba(247,237,228,0.55)', mt: 0.3 }}>
                ATTORNEY PORTAL
              </Typography>
            </Box>
          </Box>
          <AccountIdentity name={displayName || 'Attorney'} roleLabel="Attorney" npub={accountNpub} verified={isApproved} picture={picture} />
          <Divider />
          {TAB_ITEMS.map(({ tab, label, icon }) => (
            <ListItemButton key={tab} selected={activeTab === tab} onClick={() => goToTab(tab)}>
              <ListItemIcon sx={{ minWidth: 36, color: 'inherit' }}>{icon}</ListItemIcon>
              <ListItemText primary={label} />
            </ListItemButton>
          ))}
          {/* Not a 7th tab — it would add a folder tab on desktop. Listed here because the
              desktop icon that reaches it is hidden on phones, leaving the page unreachable. */}
          <Divider />
          <ListItemButton
            onClick={() => {
              setDrawerOpen(false);
              navigate('/lawyer/screening');
            }}
          >
            <ListItemText primary="Eligibility Review" />
          </ListItemButton>
          {/* Profile and Logout live in the avatar menu, which is desktop-only — so on a phone
              there was no way to reach either. */}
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
            aria-describedby={logoutNote ? 'lawyer-drawer-logout-hint' : undefined}
            onClick={handleLogout}
            sx={{ color: logoutColor }}
          >
            <ListItemIcon sx={{ minWidth: 36, color: 'inherit' }}><LogoutIcon fontSize="small" /></ListItemIcon>
            <ListItemText
              primary="Logout"
              secondary={logoutNote}
              slotProps={{ secondary: { id: 'lawyer-drawer-logout-hint' } }}
            />
          </ListItemButton>
        </List>
      </Drawer>

    </>
  );
}
