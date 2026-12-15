import { useEffect, useState } from "react";
import { useNavigate, useLocation, useParams } from "react-router-dom";
import {
  Box, Typography, Button, Divider, Alert, Avatar, Popover, Switch,
  AppBar, Toolbar, Drawer, IconButton, useTheme, useMediaQuery, Skeleton, alpha,
} from "@mui/material";
import BrandMark from "../Misc/BrandMark";
import LogoutIcon from "@mui/icons-material/Logout";
import StatusPage from "../Misc/StatusPage";
import MenuIcon from "@mui/icons-material/Menu";
import CloseIcon from "@mui/icons-material/Close";
import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import DarkModeIcon from "@mui/icons-material/DarkMode";
import LightModeIcon from "@mui/icons-material/LightMode";
import MilitaryTechIcon from "@mui/icons-material/MilitaryTech";
import { useTokenState } from "../States/AuthStates";
import { useThemeState } from "../States/ThemeState";
import { useTabPermissionState } from "../States/TabPermissionStates";
import { clearNamespacedAccountInfo, getActiveAuthContext, AuthContextRole } from "../Utils/AuthContext";
import PendingLawyersList from "./LawyerOnboarding/PendingLawyersList";
import LawyerReviewDetail from "./LawyerOnboarding/LawyerReviewDetail";
import LostKeyReportsList from "./LostKeyReports/LostKeyReportsList";
import LostKeyReportDetail from "./LostKeyReports/LostKeyReportDetail";
import { LOST_KEYS_PATH } from "./LostKeyReports/lostKeyReportsApi";
import HostNotificationBell from "./HostNotificationBell";
import AdminCalendar from "../Admin/Calendar/AdminCalendar";
import AccountsPage from "./Accounts/AccountsPage";
import ServerLogsPage from "./ServerLogs/ServerLogsPage";
import TabPermissionsEditor from "./TabPermissions/TabPermissionsEditor";
import ProfileBadge from "../ProfileSettings/components/ProfileBadge";
import BrandingPanel from "./Branding/BrandingPanel";
import UpdatesPage from "./Updates/UpdatesPage";
import { TAB_ORDER, TAB_META, TabKey } from "./tabCatalog";
import { HostPageHeader, WIDE_SCREEN_ZOOM } from "./hostChrome";
import { hostPageTitle } from "./hostPageTitle";
import { usePageTitle } from "../Chat/unreadTitle";

/** Render closures for each tab's pane. Deliberately NOT part of `tabCatalog.tsx` (a leaf
 * module with no component imports) so that module can be shared with `TabPermissionsEditor`
 * and `Routes.tsx` without pulling in this whole component tree. */
/** One applicant's review, or the queue. `/host/lawyers/:npub` resolves to the
 *  `lawyers` tab, so both live behind one renderer and the sidebar stays put across the
 *  click — the detail used to render bare, dropping the shell entirely. */
function LawyerOnboardingPane() {
  const { npub, id } = useParams();
  const { pathname } = useLocation();
  // `lost-keys` is a fixed segment, not an npub.
  if (pathname === LOST_KEYS_PATH || pathname.startsWith(`${LOST_KEYS_PATH}/`)) {
    return id ? <LostKeyReportDetail /> : <LostKeyReportsList />;
  }
  return npub ? <LawyerReviewDetail /> : <PendingLawyersList />;
}

const TAB_RENDERERS: Record<TabKey, () => React.ReactNode> = {
  lawyers: () => <LawyerOnboardingPane />,
  schedule: () => <AdminCalendar />,
  // Invite creation + removal/deactivation live under the same tab: both are Super-Admin-only
  // privilege-delegation actions (creating an account vs. revoking one).
  accounts: () => <AccountsPage />,
  logs: () => <ServerLogsPage />,
  tab_permissions: () => <TabPermissionsEditor />,
  // ProfileBadge is shared with the lawyer's Profile page, which supplies its own heading,
  // so the page chrome lives here rather than inside the component.
  badge: () => (
    <>
      <HostPageHeader title="My badge" eyebrow="Identity" inline={false} />
      <ProfileBadge layout="page" />
    </>
  ),
  branding: () => <BrandingPanel />,
  updates: () => <UpdatesPage />,
};

const ROLE_LABELS: Record<string, string> = {
  super_admin: "Host Dashboard",
  paralegal: "Paralegal Dashboard",
};

/** Short form for the profile footer and its avatar disc. */
const ROLE_SHORT: Record<string, string> = {
  super_admin: "Host",
  paralegal: "Paralegal",
};

const SIDEBAR_WIDTH = 238;
/** Fallback for the ink used on the sidebar. `brand` is our own palette augmentation, so a
 *  consumer rendering outside the app's ThemeProvider (a test, typically) has none. */
const ON_DARK_FALLBACK = "#F7EDE4";

const ROLE_LOGOUT_PATH: Record<string, string> = {
  super_admin: "/host/login",
  paralegal: "/paralegal/login",
};

/** Resolves the current pathname to a tab key, tolerating a trailing-slash sub-path
 * (e.g. `/host/lawyers/some-npub` still matches the `lawyers` tab). */
function matchTabKey(pathname: string): TabKey | undefined {
  return TAB_ORDER.find((key) => {
    const p = TAB_META[key].path;
    return pathname === p || pathname.startsWith(`${p}/`);
  });
}

/**
 * Shared "Host Dashboard" shell for Super Admin and Paralegal. Reads the
 * `persona_tab_permissions` matrix (via the shared `useTabPermissionState` store) to decide
 * both which sidebar buttons render AND whether the current route's pane is granted — the
 * same array drives both, so they are structurally incapable of disagreeing. The matrix is a
 * REAL authorization boundary (bounded by a code-defined ceiling, see `tabCatalog.tsx`): the
 * backend enforces the same decision independently, this is not merely a UI convenience.
 */
function SuperAdminMain() {
  const { clearAccessToken, setAuthContext, npub } = useTokenState((state) => state);
  const { tabKeys, status, error, load } = useTabPermissionState((state) => state);
  const { mode, toggleMode } = useThemeState((state) => state);
  const navigate = useNavigate();
  const location = useLocation();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("md"));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [profileAnchor, setProfileAnchor] = useState<HTMLElement | null>(null);
  const IVORY = theme.palette.brand?.onDark ?? ON_DARK_FALLBACK;

  const activeRole = (getActiveAuthContext() ?? "super_admin") as AuthContextRole;

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleLogout = () => {
    clearAccessToken();
    setAuthContext(null);
    clearNamespacedAccountInfo(activeRole);
    navigate(ROLE_LOGOUT_PATH[activeRole] ?? "/host/login");
  };

  // Catalog order, not the server's `ORDER BY tab_key` (alphabetical) — deterministic sidebar
  // ordering that matches the eligibility table above.
  const visibleTabKeys = TAB_ORDER.filter((key) => tabKeys.includes(key));
  const routeTabKey = matchTabKey(location.pathname);
  const isGranted = routeTabKey ? tabKeys.includes(routeTabKey) : false;
  // Only once the matrix is known: before that every tab looks ungranted, and "Tab not available"
  // would flash in the title of a tab the account can open.
  usePageTitle(status === "ready" ? hostPageTitle(location.pathname, isGranted) : null);
  const firstPermittedTabKey = visibleTabKeys[0];

  const handleNav = (path: string) => {
    navigate(path);
    setDrawerOpen(false);
  };

  const sidebarContent = (
    <Box sx={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <Box sx={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", px: 2.25, pt: 2.25, pb: 2 }}>
        <Box sx={{ display: "flex", gap: 1.25, alignItems: "flex-start", minWidth: 0 }}>
          <BrandMark sx={{ color: IVORY, fontSize: 22, mt: 0.25, flexShrink: 0 }} />
          <Box sx={{ minWidth: 0 }}>
            <Typography
              sx={{
                fontFamily: '"Cormorant Garamond", Georgia, serif',
                fontWeight: 400, fontSize: "1.15rem", letterSpacing: "0.11em",
                color: IVORY, lineHeight: 1.15, textTransform: "uppercase",
              }}
            >
              MoreInLaw
            </Typography>
            <Typography
              sx={{
                fontSize: "0.55rem", letterSpacing: "0.18em", textTransform: "uppercase",
                color: alpha(IVORY, 0.55), mt: 0.4,
              }}
            >
              {ROLE_LABELS[activeRole] ?? "Host Dashboard"}
            </Typography>
          </Box>
        </Box>
        {!isMobile && <HostNotificationBell color={alpha(IVORY, 0.75)} />}
        <IconButton
          onClick={() => setDrawerOpen(false)}
          size="small"
          aria-label="Close menu"
          sx={{
            display: { md: "none" },
            color: alpha(IVORY, 0.6),
            "&:hover": { color: IVORY, bgcolor: alpha(IVORY, 0.08) },
          }}
        >
          <CloseIcon fontSize="small" />
        </IconButton>
      </Box>

      <Divider sx={{ borderColor: alpha(IVORY, 0.09) }} />
      <Box sx={{ px: 1.5, pt: 1.5, display: "flex", flexDirection: "column", gap: "2px" }}>

        {status === "loading" &&
          Array.from({ length: 5 }).map((_, i) => (
            <Skeleton
              key={i}
              variant="rounded"
              height={37}
              sx={{ bgcolor: alpha(IVORY, 0.07) }}
            />
          ))}

        {status !== "loading" &&
          visibleTabKeys.map((key) => {
            const tab = TAB_META[key];
            const isActive = routeTabKey === key;
            return (
              <Button
                key={key}
                data-tour={`host-tab-${key}`}
                startIcon={tab.icon}
                onClick={() => handleNav(tab.path)}
                sx={{
                  color: IVORY,
                  justifyContent: "flex-start",
                  textTransform: "none",
                  fontSize: "0.76rem",
                  borderRadius: "9px",
                  px: 1.25,
                  py: { xs: 1.4, md: 1.25 },
                  minHeight: { xs: 44, md: 0 },
                  bgcolor: isActive ? alpha(IVORY, 0.13) : "transparent",
                  "& .MuiSvgIcon-root": { fontSize: 17 },
                  "&:hover": { bgcolor: alpha(IVORY, isActive ? 0.16 : 0.07) },
                }}
              >
                {tab.label}
              </Button>
            );
          })}

        {status === "ready" && visibleTabKeys.length === 0 && (
          <Typography variant="body2" sx={{ color: alpha(IVORY, 0.6), px: 1 }}>
            No tabs are enabled for your account yet.
          </Typography>
        )}
      </Box>

      <Box sx={{ flexGrow: { xs: 0, md: 1 }, mt: { xs: 1, md: 0 } }} />

      <Divider sx={{ borderColor: alpha(IVORY, 0.09) }} />
      <Button
        onClick={(e) => setProfileAnchor(e.currentTarget)}
        aria-label="Account menu"
        sx={{
          m: 1.25, px: 1, py: 1, borderRadius: "9px", textTransform: "none",
          minHeight: { xs: 52, md: 0 },
          color: IVORY, justifyContent: "flex-start", gap: 1.25,
          "&:hover": { bgcolor: alpha(IVORY, 0.07) },
        }}
      >
        <Avatar
          sx={{
            width: 34, height: 34, flexShrink: 0, fontSize: "0.78rem",
            fontFamily: '"Cormorant Garamond", Georgia, serif',
            bgcolor: "primary.main", color: "primary.contrastText",
          }}
        >
          {(ROLE_SHORT[activeRole] ?? "H").charAt(0)}
        </Avatar>
        <Box sx={{ minWidth: 0, textAlign: "left", flex: 1 }}>
          <Typography
            sx={{
              fontFamily: '"Cormorant Garamond", Georgia, serif', fontSize: "0.95rem",
              color: IVORY, lineHeight: 1.2,
              overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
            }}
            title={npub ?? undefined}
          >
            {npub ? `${npub.slice(0, 10)}…${npub.slice(-4)}` : "Signed in"}
          </Typography>
          <Typography sx={{ fontSize: "0.55rem", letterSpacing: "0.16em", textTransform: "uppercase", color: alpha(IVORY, 0.55) }}>
            {ROLE_SHORT[activeRole] ?? "Host"}
          </Typography>
        </Box>
        <ExpandLessIcon sx={{ fontSize: 18, color: alpha(IVORY, 0.55), flexShrink: 0 }} />
      </Button>
    </Box>
  );

  const profileMenu = (
    <Popover
      open={Boolean(profileAnchor)}
      anchorEl={profileAnchor}
      onClose={() => setProfileAnchor(null)}
      anchorOrigin={
        isMobile
          ? { vertical: "bottom", horizontal: "center" }
          : { vertical: "top", horizontal: "left" }
      }
      transformOrigin={
        isMobile
          ? { vertical: "bottom", horizontal: "center" }
          : { vertical: "bottom", horizontal: "left" }
      }
      marginThreshold={0}
      slotProps={{
        paper: {
          sx: isMobile
            ? {
                // Bottom sheet: full width, pinned to the bottom edge, rounded only on top.
                left: "0 !important",
                right: 0,
                top: "auto !important",
                bottom: 0,
                width: "100vw",
                maxWidth: "100vw",
                borderRadius: "16px 16px 0 0",
                boxShadow: 13,
                overflow: "hidden",
              }
            : { width: 232, borderRadius: "12px", boxShadow: 13, overflow: "hidden" },
        },
      }}
    >
      <Box
        sx={{
          display: "flex", alignItems: "center", justifyContent: "space-between",
          px: 1.75, py: 1.25, minHeight: { xs: 52, md: 0 },
          borderBottom: "1px solid", borderColor: "divider",
        }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          {mode === "dark" ? <DarkModeIcon sx={{ fontSize: 17 }} /> : <LightModeIcon sx={{ fontSize: 17 }} />}
          <Typography sx={{ fontSize: "0.76rem" }}>Dark mode</Typography>
        </Box>
        <Switch size="small" checked={mode === "dark"} onChange={toggleMode} />
      </Box>

      {tabKeys.includes("badge") && (
        <Button
          fullWidth
          startIcon={<MilitaryTechIcon sx={{ fontSize: 17 }} />}
          onClick={() => { setProfileAnchor(null); handleNav(TAB_META.badge.path); }}
          sx={{ justifyContent: "flex-start", textTransform: "none", fontSize: "0.76rem", px: 1.75, py: 1.25, minHeight: { xs: 52, md: 0 }, borderRadius: 0, color: "text.primary" }}
        >
          My badge
        </Button>
      )}

      <Button
        fullWidth
        startIcon={<LogoutIcon sx={{ fontSize: 17 }} />}
        onClick={handleLogout}
        sx={{ justifyContent: "flex-start", textTransform: "none", fontSize: "0.76rem", px: 1.75, py: 1.25, minHeight: { xs: 52, md: 0 }, borderRadius: 0, color: "error.main" }}
      >
        Sign out
      </Button>
    </Popover>
  );

  const renderPane = () => {
    if (status === "loading" || status === "idle") {
      return (
        <Box sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <Skeleton variant="rounded" height={40} width="40%" />
          <Skeleton variant="rounded" height={200} />
        </Box>
      );
    }

    if (status === "error") {
      return (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => load({ force: true })}>
              Retry
            </Button>
          }
        >
          {error ?? "Failed to load your tab permissions."}
        </Alert>
      );
    }

    if (visibleTabKeys.length === 0) {
      return (
        <Alert severity="info">
          No tabs are enabled for your account yet. Ask a Super Admin to grant access under Tab
          Permissions.
        </Alert>
      );
    }

    if (!routeTabKey || !isGranted) {
      const deniedLabel = routeTabKey ? TAB_META[routeTabKey].label : "This section";
      return (
        <Box sx={{ minHeight: "70vh", display: "flex", flexDirection: "column" }}>
        <StatusPage
          code={403}
          face="forbidden"
          title="Tab not available"
          body={`Your account doesn't have access to ${deniedLabel}. Ask a Super Admin to enable it under Tab Permissions.`}
          actions={
            firstPermittedTabKey ? (
              <Button variant="contained" onClick={() => navigate(TAB_META[firstPermittedTabKey].path)}>
                Go to {TAB_META[firstPermittedTabKey].label}
              </Button>
            ) : undefined
          }
        />
        </Box>
      );
    }

    return TAB_RENDERERS[routeTabKey]();
  };

  return (
    <Box sx={{ display: "flex", minHeight: "100vh" }}>
      {isMobile && (
        <AppBar position="fixed" sx={{ bgcolor: "brand.sidebar", boxShadow: "none" }}>
          <Toolbar>
            <IconButton edge="start" onClick={() => setDrawerOpen(true)} sx={{ mr: 1, color: IVORY }}>
              <MenuIcon />
            </IconButton>
            <BrandMark sx={{ color: IVORY, mr: 1, fontSize: 20 }} />
            <Typography
              sx={{
                fontFamily: '"Cormorant Garamond", Georgia, serif',
                fontSize: "1.05rem", letterSpacing: "0.11em",
                textTransform: "uppercase", color: IVORY,
              }}
            >
              MoreInLaw
            </Typography>
            <Box sx={{ flexGrow: 1 }} />
            <HostNotificationBell color={IVORY} />
          </Toolbar>
        </AppBar>
      )}

      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        sx={{
          display: { md: "none" },
          "& .MuiDrawer-paper": { width: SIDEBAR_WIDTH, bgcolor: "brand.sidebar", color: IVORY },
        }}
      >
        {sidebarContent}
      </Drawer>

      <Box
        sx={{
          display: { xs: "none", md: "flex" },
          width: SIDEBAR_WIDTH,
          bgcolor: "brand.sidebar",
          color: IVORY,
          flexDirection: "column",
          flexShrink: 0,
          position: "sticky",
          top: 0,
          alignSelf: "flex-start",
          height: "100vh",
        }}
      >
        {sidebarContent}
      </Box>

      {profileMenu}

      <Box
        sx={{
          flexGrow: 1,
          px: { xs: 2, sm: 3, md: 4.25 },
          pt: { xs: 2, md: 2.25 },
          pb: { xs: 5, md: 7 },
          bgcolor: "background.default",
          mt: { xs: "64px", md: 0 },
          minWidth: 0,
        }}
      >
        {/* Capped so tables and forms don't run the full width of a 4K screen. */}
        <Box sx={{ maxWidth: 1800, mx: "auto", ...WIDE_SCREEN_ZOOM }}>{renderPane()}</Box>
      </Box>
    </Box>
  );
}

export default SuperAdminMain;
