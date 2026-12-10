import { lazy, Suspense, type ReactElement } from 'react';
import { BrowserRouter as Router, Routes, Route, Outlet, useLocation, Navigate } from 'react-router-dom';
import { useMediaQuery, useTheme } from '@mui/material';
import { NewMessageCard } from '../Chat/NewMessageCard';
import GuestOnlyRoute from './GuestOnlyRoute';
import RedirectToLogin from './RedirectToLogin';
import LegacyHostRedirect from './LegacyHostRedirect';
import UnifiedLogin from '../Auth/UnifiedLogin';
import { ROLE_HOME } from '../Auth/loginPolicy';
import ProtectedRoute from './ProtectedRoute';
import AuthenticatedThemeProvider from './AuthenticatedThemeProvider';
import PrivacyNotice from "../Legal/PrivacyNotice";
import App from '../../App';
import SessionPage from '../SessionPage';
import JoinByLink from '../Guest/JoinByLink';
import LawyerPresencePing from '../Admin/LawyerPresencePing';
import AdminMain from '../Admin/AdminMain';
import Signup from '../Admin/Auth/signup/signup';
import LawyerSignupGate from '../Admin/Auth/signup/LawyerSignupGate';
import CSignup from '../Client/Auth/CSignup';
import CGenerateKey from '../Client/Auth/CGenerateKey';
import CHome from '../Client/Home';
import ConsultationsPage from '../Client/Consultations';
import { RequestsPage } from '../Client/ProBonoRequests';
import ClientMessages from '../Client/ClientMessages';
import PaymentReturn from '../Client/Calendar/PaymentReturn';
import LawyersPage from '../Client/Lawyers/lawyers';
import OrganizationsPage from '../Organizations/OrganizationsPage';
import Profile from '../ProfileSettings/Profile';
import LawyerScreeningQueuePage from '../Screening/LawyerScreeningQueuePage';
import LawyerMessages from '../Admin/Messages/LawyerMessages';
import ClientsPage from '../Admin/Clients/ClientsPage';
import CounselPage from '../Admin/Counsel/CounselPage';
import GainPage from '../Admin/Gain/GainPage';
import SuperAdminMain from '../SuperAdmin/SuperAdminMain';
import SuperAdminIndexRedirect from '../SuperAdmin/SuperAdminIndexRedirect';
import MilBridgeNavigator, { BRIDGE_PATH } from '../Auth/MilBridgeNavigator';
import BridgePage from '../Auth/BridgePage';
import { HOST_ROUTES, TAB_ELIGIBILITY } from '../SuperAdmin/tabCatalog';
import AcceptInvitePage from '../Auth/AcceptInvitePage';
import ClaimAdminPage from '../Auth/ClaimAdminPage';
import ClaimPage from '../Auth/ClaimPage';
import AppTopBar, { type ClientTab } from '../Client/AppTopBar';
import LawyerTopBar, { type LawyerTab } from '../Admin/LawyerTopBar';
import NotFoundPage from '../Misc/NotFoundPage';
import BugTestingPage from '../BugTesting/BugTestingPage';
import ProBonoDownloadReminder from '../Screening/ProBonoDownloadReminder';
import ProBonoExpiryChip from '../Screening/ProBonoExpiryChip';
import { EmbedClientLayout, EmbedLawyerLayout } from './EmbedLayouts';
import { EMBED_PREFIX, EMBED_ROUTES, type EmbedRoute } from './embedRoutes';
import EmbedFinishedPage from './EmbedFinished';
import { guardedEmbedPages } from './embedGuards';
const StatusPage = lazy(() => import('../Status/StatusPage'));
const AboutPage = lazy(() => import('../About/AboutPage'));

/**
 * Persistent layout for every Client View tab page (Dashboard/Consultations/
 * Profile) — mounts `AppTopBar` ONCE so it survives navigation between tabs,
 * instead of each page mounting its own fresh instance. This is what makes a
 * real sliding tab-indicator animation possible (a fresh mount per page can
 * only ever render already in its final state, never animate into it), and
 * as a side effect stops the display-name fetch from re-running on every
 * single tab click. `activeTab` is derived from the URL here since a layout
 * route wrapping multiple children has no natural way to receive a per-child
 * prop — individual tab pages no longer specify their own `activeTab`.
 */
function ClientLayout() {
  const location = useLocation();
  const activeTab: ClientTab = location.pathname.startsWith('/messages')
    ? 'messages'
    : location.pathname.startsWith('/consultations')
    ? 'consultations'
    : 'home';
  return (
    <>
      <AppTopBar activeTab={activeTab} />
      <NewMessageCard messagesPath="/messages" />
      <Outlet />
    </>
  );
}

/**
 * Same persistent-layout treatment for the Lawyer View's 6 folder tabs, plus
 * `/admin/profile` (reachable only via the top bar's own avatar menu, not one
 * of the 6 folder tabs — `activeTab` resolves to `null` there, so no tab
 * shows as selected, matching how Profile behaved before this refactor: no
 * tab was ever highlighted for it since it wasn't part of the tab strip).
 */
function LawyerLayout() {
  const location = useLocation();
  // LawyerTopBar mounts the chip inline for its own desktop layout; at phone width there is no
  // room for it there, so it becomes a full-width strip under the bar instead of hiding behind
  // the hamburger drawer like the other desktop-only controls.
  const isMobile = useMediaQuery(useTheme().breakpoints.down('md'));
  const activeTab: LawyerTab | null = location.pathname.startsWith('/admin/calendar')
    ? 'schedule'
    : location.pathname.startsWith('/admin/clients')
    ? 'clients'
    : location.pathname.startsWith('/admin/messages')
    ? 'chat'
    : location.pathname.startsWith('/admin/counsel')
    ? 'counsel'
    : location.pathname.startsWith('/admin/gain')
    ? 'gain'
    : location.pathname.startsWith('/admin/dashboard') || location.pathname.startsWith('/admin/bookings')
    ? 'home'
    : null;
  return (
    <>
      <LawyerTopBar activeTab={activeTab} />
      {isMobile && <ProBonoExpiryChip variant="mobile" />}
      <LawyerPresencePing />
      <ProBonoDownloadReminder />
      <NewMessageCard messagesPath="/admin/messages" />
      <Outlet />
    </>
  );
}

/* One guarded element per page, shared by the normal tree and the `EMBED_PREFIX` tree below so
   the two can never disagree about who may open a page. */
const guarded = {
  ...guardedEmbedPages,
  home: (
    <ProtectedRoute fallbackPath='/login' allowedRoles={["client"]}>
      <CHome />
    </ProtectedRoute>
  ),
  consultations: (
    <ProtectedRoute fallbackPath='/login' allowedRoles={["client"]}>
      <ConsultationsPage />
    </ProtectedRoute>
  ),
  adminDashboard: (
    <ProtectedRoute fallbackPath='/admin' allowedRoles={["lawyer"]} requireApproved>
      <AdminMain />
    </ProtectedRoute>
  ),
  adminClients: (
    <ProtectedRoute fallbackPath='/admin' allowedRoles={["lawyer"]}>
      <ClientsPage />
    </ProtectedRoute>
  ),
  // `requireApproved` matches the referral endpoints, which are guarded by
  // require_approved_lawyer_role. Without it an unapproved lawyer reaches this
  // page and collects 403s from every action on it.
  adminCounsel: (
    <ProtectedRoute fallbackPath='/admin' allowedRoles={["lawyer"]} requireApproved>
      <CounselPage />
    </ProtectedRoute>
  ),
  adminGain: (
    <ProtectedRoute fallbackPath='/admin' allowedRoles={["lawyer"]}>
      <GainPage />
    </ProtectedRoute>
  ),
  lawyerScreening: (
    <ProtectedRoute fallbackPath='/admin' allowedRoles={["lawyer"]} requireApproved>
      <LawyerScreeningQueuePage />
    </ProtectedRoute>
  ),
};

// Keyed by EmbedRoute, so a name in EMBED_ROUTES with no page here fails the type check.
const embedPage: Record<EmbedRoute, ReactElement> = {
  lawyers: <LawyersPage />,
  home: guarded.home,
  consultations: guarded.consultations,
  "book/:lawyerId": guarded.book,
  "screening/certificate-indigency": guarded.certificate,
  "lawyers/:lawyerId/bookings": guarded.lawyerBookings,
  "booking-done": (
    <ProtectedRoute fallbackPath='/login' allowedRoles={["client"]}>
      <EmbedFinishedPage />
    </ProtectedRoute>
  ),
  requests: (
    <ProtectedRoute fallbackPath='/login' allowedRoles={["client"]}>
      <RequestsPage />
    </ProtectedRoute>
  ),
  "admin/dashboard": guarded.adminDashboard,
  "admin/calendar": guarded.adminCalendar,
  "admin/clients": guarded.adminClients,
  "admin/counsel": guarded.adminCounsel,
  "admin/gain": guarded.adminGain,
  "admin/bookings/:id": guarded.bookingDetail,
  "lawyer/screening": guarded.lawyerScreening,
  screening: guarded.lawyerScreening,
  profile: guarded.profile,
};

const embedRoutes = (names: readonly EmbedRoute[], prefix = "") =>
  names.map((name) => <Route key={name} path={`${prefix}${name}`} element={embedPage[name]} />);

/** Root router: defines all app routes and wraps protected routes with ProtectedRoute. */
function Main() {
  return (
    <Router>
      <MilBridgeNavigator />
      <Routes>
        <Route path="/" element={<App />} />
        {/* Public and unauthenticated on purpose: a privacy notice nobody can read
            without an account is not a notice. */}
        <Route path="/privacy" element={<PrivacyNotice />} />
        <Route path="/session/:room" element={<SessionPage />} />
        {/* A lawyer's guest link: public, the token is the only key. See Guest/JoinByLink. */}
        <Route path="/join/:token" element={<JoinByLink />} />
        <Route path="/join" element={<JoinByLink />} />
        {/* Legacy per-role login paths. Kept as redirects rather than deleted: they are the
            `fallbackPath` of ~13 ProtectedRoute call sites plus tabCatalog/SuperAdminMain, and
            are bookmarked. Retargeting those strings to /login is a separate cleanup. */}
        <Route path="/admin" element={<RedirectToLogin />} />
        <Route
          path="/admin/signup"
          element={<LawyerSignupGate><Signup /></LawyerSignupGate>}
        />
        {/* Public on purpose: it has to load when sign-in is the thing that is down. */}
        <Route
          path="/status"
          element={
            <Suspense fallback={null}>
              <StatusPage />
            </Suspense>
          }
        />
        {/* Host-only and unlinked: the backend endpoint behind it is Host-guarded as well. */}
        <Route
          path="/bug-testing"
          element={
            <ProtectedRoute fallbackPath='/login' allowedRoles={["super_admin"]}>
              <BugTestingPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/about"
          element={
            <Suspense fallback={null}>
              <AboutPage />
            </Suspense>
          }
        />
        {/* Retired directory: the landing carousel replaced it. Redirected, not removed, because
            old links still open it. The embed keeps the page: it has no landing to fall back to. */}
        <Route path='/lawyers' element={<Navigate to='/' replace />} />
        <Route element={<EmbedClientLayout />}>{embedRoutes(EMBED_ROUTES.public, `${EMBED_PREFIX}/`)}</Route>
        {/* Public: it is where a sign-in from the MoreInLaw app arrives, before any session. */}
        <Route path={BRIDGE_PATH} element={<BridgePage />} />
        <Route path='/organizations' element={<OrganizationsPage />} />
        <Route
          path='/login'
          element={
            <GuestOnlyRoute roleFallbacks={ROLE_HOME} fallbackPath='/'>
              <UnifiedLogin />
            </GuestOnlyRoute>
          }
        />
        <Route
          path='/signup'
          element={
            <GuestOnlyRoute fallbackPath='/home'>
              <CSignup />
            </GuestOnlyRoute>
          }
        />
        <Route path='/generatekey' element={<CGenerateKey />} />

        {/* Host Dashboard shell — shared by Super Admin and Paralegal.
            `persona_tab_permissions` is now a REAL authorization boundary, bounded by the
            `TAB_ELIGIBILITY` ceiling (see tabCatalog.tsx) — `allowedRoles` below is the ceiling
            (coarse defense-in-depth), and SuperAdminMain itself gates the pane against the
            live matrix (the fine-grained, Host-configurable check), so the two can't drift.

            The `"super_admin"` role string below is the browser's frozen context key, kept even
            though the product/UI term is "Host" — see webrtc/docs/Change-Code-docs.md
            ("Super Admin vs Host"). */}
        {/* The dashboard used to live under `/superadmin`; kept as a redirect so old bookmarks
            and links in sent invites don't 404. */}
        <Route path='/superadmin/*' element={<LegacyHostRedirect />} />
        <Route path='/host/login' element={<RedirectToLogin />} />
        <Route
          path='/host'
          element={
            <ProtectedRoute
              fallbackPath='/host/login'
              allowedRoles={["super_admin", "paralegal"]}
            >
              <SuperAdminIndexRedirect />
            </ProtectedRoute>
          }
        />
        {/* Tech Admin role was removed (issue #272 / AD-100); every converted account is now a
            paralegal on the same Host Dashboard shell. Kept as a redirect for one release so a
            bookmarked `/techadmin/login` doesn't 404. */}
        <Route path='/techadmin/login' element={<RedirectToLogin />} />

        {/* Paralegal — invite-only, no self-signup */}
        <Route path='/paralegal/login' element={<RedirectToLogin />} />

        {/* Admin-provisioned account invites (Paralegal) */}
        <Route path='/accept-invite' element={<AcceptInvitePage />} />
        {/* Public: a new site's first admin arrives here from the installer's one-time link. */}
        <Route path='/claim-admin' element={<ClaimAdminPage />} />
        {/* Bulk-created lawyer accounts, claimed with a one-time code (link, slip or typed) */}
        <Route path='/claim' element={<ClaimPage />} />

        {/* Every authenticated route lives under this layout route so the
            mode-aware theme + CssBaseline (previously supplied inline by
            ProtectedRoute) still applies — see AuthenticatedThemeProvider's
            own doc comment for why that concern moved here. */}
        <Route element={<AuthenticatedThemeProvider />}>

          {/* Client View tab pages — persistent AppTopBar via ClientLayout. */}
          <Route element={<ClientLayout />}>
            <Route path='/home' element={guarded.home} />
            <Route path='/consultations' element={guarded.consultations} />
            <Route
              path='/messages'
              element={
                <ProtectedRoute fallbackPath='/login' allowedRoles={["client"]}>
                  <ClientMessages />
                </ProtectedRoute>
              }
            />
          </Route>

          {/* Profile route — accessible by both client and lawyer via avatar menu,
              not a tab in the top bar. */}
          <Route path="/profile" element={guarded.profile} />

          {/* Lawyer View tab pages — persistent LawyerTopBar via LawyerLayout. */}
          <Route element={<LawyerLayout />}>
            <Route path="/admin/dashboard" element={guarded.adminDashboard} />
            <Route path="/admin/calendar" element={guarded.adminCalendar} />
            <Route path='/admin/clients' element={guarded.adminClients} />
            <Route
              path='/admin/messages'
              element={
                <ProtectedRoute fallbackPath='/admin' allowedRoles={["lawyer"]} requireApproved>
                  <LawyerMessages />
                </ProtectedRoute>
              }
            />
            <Route path='/admin/counsel' element={guarded.adminCounsel} />
            <Route path='/admin/gain' element={guarded.adminGain} />
            <Route
              path="/admin/profile"
              element={
                <ProtectedRoute fallbackPath='/admin' allowedRoles={["lawyer"]}>
                  <Profile />
                </ProtectedRoute>
              }
            />
            {/* Booking detail — reached from AdminMain's Home-tab Requests panel via
                "View submission", so it's nested here (not in the block below) to keep
                the persistent LawyerTopBar mounted with Home highlighted. */}
            <Route path="/admin/bookings/:id" element={guarded.bookingDetail} />
          </Route>

          {/* Every other authenticated route — no tab-bar layout, unchanged
              from before this refactor beyond gaining the theme via the
              AuthenticatedThemeProvider ancestor above. */}
          <Route path='/lawyers/:lawyerId/bookings' element={guarded.lawyerBookings} />
          {/* Payment return target. */}
          <Route
            path='/payment/return'
            element={
              <ProtectedRoute fallbackPath='/login' allowedRoles={["client"]}>
                <PaymentReturn />
              </ProtectedRoute>
            }
          />
          {/* Folded into the eligibility queue. Redirected rather than deleted: the path is
              bookmarked and is the href baked into existing notification items. */}
          <Route path="/admin/approvals" element={<Navigate to="/lawyer/screening" replace />} />
          <Route path='/book/:lawyerId' element={guarded.book} />
          <Route path='/screening/certificate-indigency' element={guarded.certificate} />
          <Route path='/lawyer/screening' element={guarded.lawyerScreening} />

          {/* Same pages with no navigation chrome, for the embedding app (see embedRoutes.ts).
              Inner links stay under the prefix through useAppNavigate. */}
          <Route path={EMBED_PREFIX}>
            <Route element={<EmbedClientLayout />}>{embedRoutes(EMBED_ROUTES.client)}</Route>
            <Route element={<EmbedLawyerLayout />}>{embedRoutes(EMBED_ROUTES.lawyer)}</Route>
          </Route>

          {/* Host Dashboard shell. Generated from HOST_ROUTES so a new tab cannot ship a
              sidebar entry with no route behind it, and deliberately INSIDE this layout
              route: these lived above it, where the only ThemeProvider is main.tsx's static
              lightTheme, so the dashboard's dark-mode switch flipped the store and changed
              nothing on screen. The hand-written duplicates that used to sit here were
              shadowed by the generated ones and never matched. */}
          {HOST_ROUTES.map(({ path, tabKey, fallbackPath }) => (
            <Route
              key={path}
              path={path}
              element={
                <ProtectedRoute fallbackPath={fallbackPath} allowedRoles={[...TAB_ELIGIBILITY[tabKey]]}>
                    <SuperAdminMain />
                </ProtectedRoute>
              }
            />
          ))}
          {/* Fixed segment, declared before `:npub` so it is never read as an npub. */}
          {['/host/lawyers/lost-keys', '/host/lawyers/lost-keys/:id'].map((path) => (
            <Route
              key={path}
              path={path}
              element={
                <ProtectedRoute fallbackPath='/superadmin/login' allowedRoles={[...TAB_ELIGIBILITY.lawyers]}>
                  <SuperAdminMain />
                </ProtectedRoute>
              }
            />
          ))}
          <Route
            path='/host/lawyers/:npub'
            element={
              /* Through the shell, like the list it came from. Rendering the detail bare
                 dropped the sidebar the moment a Host clicked Review, and SuperAdminMain
                 already resolves this sub-path to the `lawyers` tab and gates it, rendering
                 its own in-shell denial panel. */
              <ProtectedRoute fallbackPath='/host/login' allowedRoles={[...TAB_ELIGIBILITY.lawyers]}>
                <SuperAdminMain />
              </ProtectedRoute>
            }
          />
        </Route>

        {/* Must stay last. */}
        <Route path='*' element={<NotFoundPage />} />
      </Routes>
    </Router>
  );
}

export default Main;
