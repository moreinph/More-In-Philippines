// The client's Dashboard: the next consultation, a carousel of lawyers (nearest first when the
// location is known) with a search box, a Filter menu for practice area and sort order, a grid view
// shown 12 lawyers at a time (15 on a wide screen), and a preview of My Consultations with a Join
// now button when a session is about to start.
//
// This runs when a client signs in or opens the Dashboard. While lawyers load it shows grey
// placeholder cards shaped like the real ones. It goes wrong as: the grey cards never giving way to
// lawyers, "Could not load lawyers. Please try again." or "No lawyers available right now." when
// lawyers exist, "No lawyers match your search." for a name that is listed, the lawyers in the
// wrong order, "Nearest first" greyed out with "Location is off" after the location prompt is
// refused, a lawyer shown as offline (no "Join conference") while their app is open (online
// status refreshes every 15 seconds and counts a lawyer who pinged in the last 150 seconds), the
// carousel or the grid pages not moving, or a consultation card with the wrong status (Ready,
// Upcoming, Completed, Cancelled).

import { cancelledLabel } from './cancelledLabel';
import { memo, useCallback, useId, useState, useEffect, useMemo, useRef } from 'react';
import { useEmbedSheet } from '../Routes/EmbedSheet';
import { useAppNavigate, useIsEmbedded } from '../../hooks/useAppNavigate';
import { refundChipLabel } from './refundProgress';
import { embedSectionSx, embedTitleSx } from '../Routes/embedPatterns';
import {
  Box,
  Container,
  Typography,
  Card,
  Button,
  ButtonBase,
  Avatar,
  Skeleton,
  Alert,
  IconButton,
  useMediaQuery,
  Chip,
  TextField,
  InputAdornment,
  Popover,
  ToggleButton,
  ToggleButtonGroup,
  FormControl,
  FormLabel,
  RadioGroup,
  Radio,
  FormControlLabel,
} from '@mui/material';
import { alpha, useTheme, type Theme } from '@mui/material/styles';
import PlaceOutlinedIcon from '@mui/icons-material/PlaceOutlined';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CloseIcon from '@mui/icons-material/Close';
import VerifiedIcon from '@mui/icons-material/Verified';
import SearchIcon from '@mui/icons-material/Search';
import FilterListIcon from '@mui/icons-material/FilterList';
import GridViewOutlinedIcon from '@mui/icons-material/GridViewOutlined';
import ViewCarouselOutlinedIcon from '@mui/icons-material/ViewCarouselOutlined';
import AccessTimeOutlinedIcon from '@mui/icons-material/AccessTimeOutlined';
import VideocamOutlinedIcon from '@mui/icons-material/VideocamOutlined';
import CalendarMonthOutlinedIcon from '@mui/icons-material/CalendarMonthOutlined';
import HighlightOffOutlinedIcon from '@mui/icons-material/HighlightOffOutlined';
import * as geohash from 'ngeohash';
import api from '../Utils/apiClient';
import { showAlert } from '../Utils/AlertContext';
import { usePracticeAreas } from '../Utils/practiceAreas';
import { useGeolocation, type GeolocationStatus } from '../Utils/useGeolocation';
import VerifiedBadge from '../Utils/VerifiedBadge';
import { Pager } from '../SuperAdmin/hostChrome';
import CancelNote from './CancelNote';
import { READY_WINDOW_MS, cancelClosed, formatCardDay, formatJoinOpensAt, formatStartsIn, formatTimeRange } from './consultationCardTime';
import { convertToHex, fetchMetadataMany, sanitizeBio } from '../Utils/NostrUtilsGlobal';
import { displayNameFromMetadata, directoryLawyerName, legalNameOf } from '../Utils/npubDisplay';
import JoinSessionPreview from '../Video/JoinSessionPreview';
import { useMyConsultations } from './useMyConsultations';
import RescheduleDialog from './Calendar/RescheduleDialog';
import { currentBookingWindow } from './Calendar/bookingAvailability';
import CancelBookingDialog from './Calendar/CancelBookingDialog';
import { usePageTitle } from '../Chat/unreadTitle';

// ── Types (Client View data contracts) ────────────────────────────────────
// Practice-area filtering is backed by GET /db_api/lawyers?specialization=...,
// which matches against the `lawyer_practice_areas` table (see
// src-rust/.../database_query.rs::get_lawyers). An area is its own name -- exactly the
// string the DB stores and `?specialization=` matches -- and the list of areas comes from
// GET /db_api/practice_areas (see Utils/practiceAreas.ts). 'all' is the "no filter" sentinel.
type PracticeArea = string;
const ALL_AREAS = 'all';
/** The directory's largest page (`LAWYER_PAGE_MAX` in database_query.rs). */
const LAWYER_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;

interface DirectoryLawyer {
  id: number;
  npub: string;
  has_badge?: boolean;
  nostr_display_name?: string | null;
  verified_name?: string | null;
}

interface LawyerDirectoryPage {
  items: DirectoryLawyer[];
  total: number;
}

const lawyerPageParams = (area: string, q: string, offset: number) => ({
  ...(area === ALL_AREAS ? {} : { specialization: area }),
  limit: LAWYER_PAGE_SIZE,
  offset,
  ...(q ? { q } : {}),
});

// Real lawyer record — mirrors the former lawyers directory's shape (the only
// fields actually backed by `/db_api/lawyers` + Nostr kind-0 enrichment).
// No area/tags/years/rate/next-opening: those were mockup-only fields and are
// intentionally not fabricated for real, named attorneys.
interface Lawyer {
  id: string;
  name: string;
  /** Legal name from the directory; kept over any relay profile name. */
  legalName?: string;
  image: string;
  about?: string;
  npub?: string;
  address?: string;
  geohash?: string;
  distance?: number;
  /** Whether this lawyer has an active (non-revoked) verified-lawyer badge (`account_badges`). */
  hasBadge?: boolean;
}

const toRosterLawyer = (l: DirectoryLawyer): Lawyer => ({
  id: String(l.id),
  npub: l.npub,
  name: directoryLawyerName(l),
  legalName: legalNameOf(l),
  image: '',
  hasBadge: l.has_badge,
});

export interface Consultation {
  id: string;
  /** The real lawyer_time_slots.id — needed for reschedule/cancel calls. */
  slotId: number;
  lawyerId: string;
  lawyerNpub: string | null;
  lawyerName: string;
  date: string;
  time: string;
  /** ISO start time — the agenda's date block and "starts in" countdown need the real
   *  instant, not just the preformatted date/time strings above. */
  startTime?: string;
  duration: number;
  status: 'pending_verification' | 'ready' | 'upcoming' | 'completed' | 'cancelled';
  matter?: string;
  /** Real /session/:room id — same conferencing connection the old Home.tsx used. */
  room?: string;
  /** A pending reschedule request against this booking, if any. */
  pendingReschedule?: { id: number; requestedStartTime: string; requestedEndTime: string };
  /** An open (non-cancelled) refund record against this booking, if any. */
  /** A hold that ran out unpaid: never a booking (migration 151, `lapsed_at`). */
  lapsed?: boolean;
  pendingRefund?: {
    id: number;
    status: string;
    amountSats: number;
    originalRail: string;
    /** What the client pasted for a hand-paid refund. */
    refundDestination: string | null;
    settledAt: string | null;
    /** When the lawyer said they had paid. */
    markedPaidAt?: string | null;
    /** Only on refunds the old network watcher followed, before migration 139. */
    refundTxid?: string | null;
    /** What actually arrived, whatever the amount. */
    receivedSats?: number | null;
    confirmations?: number;
    confirmationsRequired?: number | null;
    /** True when the lawyer pays by hand and marks it sent; false for the old Lightning rail,
     *  which the app verifies itself. Both can have `originalRail === 'lightning'`. */
    relayed: boolean;
  };
}

/** Consultation cards the dashboard previews before deferring to the Consultations page.
 *  One full row at `lg`, so the strip never needs its own scrollbar. */
const DASHBOARD_CONSULTATIONS = 3;

/** Haversine distance (km) between two geohashes. */
function getDistanceBetweenGeohashes(h1: string, h2: string): number {
  try {
    const c1 = geohash.decode(h1);
    const c2 = geohash.decode(h2);
    const R = 6371;
    const dLat = (c2.latitude - c1.latitude) * Math.PI / 180;
    const dLon = (c2.longitude - c1.longitude) * Math.PI / 180;
    const lat1 = c1.latitude * Math.PI / 180;
    const lat2 = c2.latitude * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  } catch {
    return Infinity;
  }
}


// Session-scoped roster cache (sessionStorage, not localStorage — attorney
// listings shouldn't be served stale across days) — same technique the old
// Home.tsx used for its relay cache. Lets the Dashboard show the roster
// instantly when navigating back to it instead of re-running the fetch +
// Nostr enrichment + skeleton loading state on every remount.
const LAWYERS_CACHE_KEY = 'clientDashboardLawyers';

function loadCachedLawyers(): Lawyer[] {
  try {
    const raw = sessionStorage.getItem(LAWYERS_CACHE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function persistCachedLawyers(lawyers: Lawyer[]) {
  try {
    // Strip the computed 'distance' field — it's location-specific and must
    // recalculate on every mount based on the current user's geohash. Caching
    // stale distances breaks sorting for users who travel or reload the page.
    const safe = lawyers.map(l => {
      const copy = { ...l };
      delete copy.distance;
      return copy;
    });
    sessionStorage.setItem(LAWYERS_CACHE_KEY, JSON.stringify(safe));
  } catch {
    // sessionStorage unavailable/full — cache is a pure optimization, safe to skip
  }
}

/** Whether two roster entries show the same thing. Merges hand back the previous object when
 *  they do, so the memoised carousel cards skip a render that would change nothing. */
function sameLawyer(a: Lawyer, b: Lawyer): boolean {
  return (
    a.id === b.id &&
    a.npub === b.npub &&
    a.name === b.name &&
    a.legalName === b.legalName &&
    a.image === b.image &&
    a.about === b.about &&
    a.address === b.address &&
    a.geohash === b.geohash &&
    a.hasBadge === b.hasBadge
  );
}

/** `next` with the old object's identity wherever nothing changed, and the old array itself when
 *  every entry and the order are unchanged. */
function keepUnchanged(prev: Lawyer[], next: Lawyer[]): Lawyer[] {
  const byId = new Map(prev.map(l => [l.id, l]));
  const merged = next.map(l => {
    const old = byId.get(l.id);
    return old && sameLawyer(old, l) ? old : l;
  });
  return merged.length === prev.length && merged.every((l, i) => l === prev[i]) ? prev : merged;
}

// Cosmetic display only — navigation always uses the real room id as-is.
// Matches the app's own SAL-XXXX-XX room-code convention (see genRoom())
// for seed rows whose id is a bare number.
const formatRoomCode = (room: string) =>
  /^\d+$/.test(room) ? `SAL-${room.padStart(4, '0')}-AX` : room;

// ── Placeholder Components (unstyled, structure only) ───────────────────────

/** Upcoming consultation ribbon — fixed teal brand bar, doesn't invert in dark mode (matches the top bar).
 *  Shows only when the client has a real booking that's ready to join right now (started, or starting
 *  within a few minutes, and not yet ended) — never a booking that's merely scheduled for some later day.
 *  `consultation` is already the single soonest-ready one; CHome computes that from the shared
 *  useMyConsultations hook, same real data source as the full Consultations page. */
function UpcomingRibbon({ consultation }: { consultation: Consultation | null }) {
  const theme = useTheme();
  const embedded = useIsEmbedded();
  const [previewOpen, setPreviewOpen] = useState(false);
  if (!consultation) {
    return null;
  }
  const cons = consultation;
  return (
    <Box
      data-testid="upcoming-ribbon"
      // Inside the app a plain row with a full-width Join now, as the phone app draws it; the
      // website keeps its banner.
      sx={embedded ? {
        mb: 1,
        display: 'flex',
        alignItems: 'center',
        gap: 1.5,
        flexWrap: 'wrap',
        '& > .MuiButton-root': { flexBasis: '100%', minHeight: 48 },
      } : {
        mb: 4,
        p: 2.5,
        borderRadius: 2,
        background: 'linear-gradient(100deg, #0B2530, #102D37 55%, #17414F)',
        color: '#FBF3EA',
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        flexWrap: 'wrap',
      }}
    >
      <Box
        sx={{
          width: 10,
          height: 10,
          borderRadius: '50%',
          bgcolor: 'primary.main',
          flexShrink: 0,
          // Derived, not hardcoded: the dot itself is primary.main, so a fixed terracotta
          // ring became a brown halo round a blue dot the moment the dark primary changed.
          '@keyframes ribbonPulse': {
            '0%': { boxShadow: `0 0 0 0 ${alpha(theme.palette.primary.main, 0.6)}` },
            '70%': { boxShadow: `0 0 0 8px ${alpha(theme.palette.primary.main, 0)}` },
            '100%': { boxShadow: `0 0 0 0 ${alpha(theme.palette.primary.main, 0)}` },
          },
          animation: 'ribbonPulse 1.8s ease-out infinite',
        }}
      />
      <Box sx={{ flex: 1, minWidth: 200 }}>
        <Typography variant="overline" sx={{ color: 'rgba(251,243,234,0.7)', letterSpacing: '0.12em' }}>
          Upcoming video conference
        </Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <Avatar sx={{ width: 36, height: 36, bgcolor: 'primary.main', fontSize: '0.85rem' }}>
            {cons.lawyerName.split(' ').map(n => n[0]).join('')}
          </Avatar>
          <Typography variant="h6" sx={{ fontWeight: 600 }}>{cons.lawyerName}</Typography>
        </Box>
        <Typography variant="body2" sx={{ color: 'rgba(251,243,234,0.8)', mt: 0.5 }}>
          Virtual · {cons.date} · {cons.time}{cons.room && ` · Room ${formatRoomCode(cons.room)}`}
        </Typography>
      </Box>
      <Button
        variant="contained"
        color="primary"
        sx={{ fontWeight: 600, px: 3, borderRadius: 999 }}
        onClick={() => {
          if (!cons.room) return;
          setPreviewOpen(true);
        }}
        disabled={!cons.room}
      >
        Join now
      </Button>
      {cons.room && (
        <JoinSessionPreview
          open={previewOpen}
          room={cons.room}
          counterpartName={cons.lawyerName}
          date={cons.date}
          time={cons.time}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </Box>
  );
}

type SortMode = 'nearest' | 'default';

/** Desktop: three cards across the full page width, the outer pair centred far enough out that
 *  only a faded sliver of each shows. Phones: one card with its neighbours peeking in. The
 *  spacing is wider than the card so neighbours never overlap at their reduced scale. */
const CAROUSEL = {
  wide: { width: 340, height: 300, spacing: 356, range: 2, neighbourOpacity: 0.92 },
  narrow: { width: 280, height: 344, spacing: 292, range: 1, neighbourOpacity: 0.55 },
} as const;
/** Cards kept mounted past the last visible one: a card sliding in still starts from its old spot,
 *  while the rest of a long roster is not built at all. */
const MOUNTED_BEYOND_RANGE = 1;
const SLIDE_MS = 620;
/** Longer than the slide, so the carousel is at rest between moves: with a shorter gap it is
 *  always animating, and a slow device drops frames (measured under CPU throttling). */
const CARD_MOVE_COOLDOWN_MS = 900;
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const EDGE_FADE = 'linear-gradient(to right, transparent 0, #000 100px, #000 calc(100% - 100px), transparent 100%)';

type CarouselConfig = (typeof CAROUSEL)[keyof typeof CAROUSEL];

/** Where a card sits `offset` steps from the focused one. The loading skeleton draws from this
 *  too, so its placeholders land exactly where the cards will and nothing jumps on arrival. */
function slidePose(offset: number, config: CarouselConfig) {
  const distance = Math.abs(offset);
  const isActive = offset === 0;
  const visible = distance <= config.range;
  const scale = isActive ? 1 : distance === 1 ? 0.96 : 0.92;
  return {
    transform: `translateX(${offset * config.spacing}px) translateY(${isActive ? -6 : 0}px) scale(${scale})`,
    opacity: !visible ? 0 : isActive ? 1 : distance === 1 ? config.neighbourOpacity : 0.62,
    zIndex: 100 - distance,
    visible,
  };
}

const carouselStageSx = (config: CarouselConfig, wide: boolean) =>
  ({
    position: 'relative',
    // Room above for the focused card's lift and below for its shadow.
    height: config.height + 64,
    overflow: 'hidden',
    ...(wide && { maskImage: EDGE_FADE, WebkitMaskImage: EDGE_FADE }),
  }) as const;
/** The grid's page size is three full rows: 4 across, or 5 across on an `xl` screen. */
const ROSTER_PAGE_SIZE = { regular: 12, wide: 15 } as const;
/** Corner of the search box, Filter, the view switch and the active-filter chip. */
const TOOLBAR_RADIUS = '16px';
/** One height for the search box, Filter and the view switch; a finger still gets 44px on a phone. */
const TOOLBAR_CONTROL_HEIGHT = { xs: 44, sm: 36 } as const;
/** An `xl` screen has room for a fifth column, so the page grows past the 1200px container. */
const DASHBOARD_WIDTH_SX = { maxWidth: { xl: 1536 } } as const;
const ACTION_BAR_BUTTON_SX = { textTransform: 'none', fontWeight: 600, fontSize: '0.85rem', minHeight: 48, lineHeight: 1.2 } as const;
const VISUALLY_HIDDEN = {
  // '1px', never the number 1: in `sx` that is 100%, a window-tall box that clipped away but still
  // stretched the page with a screenful of blank scroll.
  position: 'absolute', width: '1px', height: '1px', p: 0, m: '-1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0,
} as const;

// Same band as the landing page's LawyerProfileCard, so a Host's accent and sidebar colours
// carry onto the dashboard too.
const cardBand = (t: Theme) => `linear-gradient(110deg, ${t.palette.brand.sidebar}, ${t.palette.primary.main})`;
const restingShadow = (t: Theme) =>
  t.palette.mode === 'dark' ? '0 4px 12px rgba(0,0,0,0.30)' : `0 4px 12px ${alpha(t.palette.text.primary, 0.06)}`;
// The card in focus is marked by lift, not a coloured border: a deep two-layer shadow it
// casts as it rises.
const liftedShadow = (t: Theme) =>
  t.palette.mode === 'dark'
    ? '0 24px 44px -12px rgba(0,0,0,0.80), 0 8px 18px -6px rgba(0,0,0,0.50)'
    : `0 24px 44px -12px ${alpha(t.palette.primary.main, 0.38)}, 0 8px 18px -6px ${alpha(t.palette.text.primary, 0.14)}`;

const liveDotSx = {
  width: 8,
  height: 8,
  borderRadius: '50%',
  bgcolor: 'success.main',
  '@keyframes lawyerCardLive': {
    '0%': { boxShadow: (theme: Theme) => `0 0 0 0 ${alpha(theme.palette.success.main, 0.6)}` },
    '70%': { boxShadow: (theme: Theme) => `0 0 0 6px ${alpha(theme.palette.success.main, 0)}` },
    '100%': { boxShadow: (theme: Theme) => `0 0 0 0 ${alpha(theme.palette.success.main, 0)}` },
  },
  animation: 'lawyerCardLive 1.8s ease-out infinite',
  '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
} as const;

/**
 * Lawyer card in the landing page's brand style — real fields only (name, photo, location,
 * distance, bio). No fabricated practice area/tags/years/rate: those aren't backed by any data
 * source for real attorneys. One filled action per card: Join when the lawyer is in their room,
 * otherwise Book on the card in focus.
 */
const LawyerCard = memo(function LawyerCard({
  lawyer,
  onBook,
  onJoin,
  onCardClick,
  roomActive = false,
  active = false,
  stacked = false,
  inGrid = false,
}: {
  lawyer: Lawyer;
  onBook: (lawyer: Lawyer) => void;
  /** Real room-join handler — only rendered when roomActive is true. */
  onJoin?: (lawyer: Lawyer) => void;
  /** Overrides what a click on the card body does; the carousel uses it to bring a side card into focus. */
  onCardClick?: () => void;
  /** Whether this lawyer's real static room (/db_api/rooms) is currently active. */
  roomActive?: boolean;
  /** The card in focus: lifted, with a filled Book button. */
  active?: boolean;
  /** Phone layout: buttons stacked full width instead of side by side. */
  stacked?: boolean;
  /** The grid's tighter card: smaller corners and buttons than the carousel's. */
  inGrid?: boolean;
}) {
  const location = lawyer.address?.trim();
  const distance = typeof lawyer.distance === 'number' && isFinite(lawyer.distance) ? lawyer.distance : null;
  const canJoin = roomActive && !!onJoin;
  const buttonSx = {
    // A finger still gets 44px on a phone; the grid's desktop buttons are 40.
    minHeight: inGrid ? { xs: 44, sm: 40 } : 44,
    borderRadius: inGrid ? '8px' : 2.5,
    ...(inGrid && { fontSize: '0.875rem' }),
    textTransform: 'none',
    fontWeight: 600,
    // `flex: 1` would collapse a stacked (column) button's height to its content.
    flex: stacked ? 'none' : '1 1 0',
    minWidth: 0,
    whiteSpace: 'nowrap',
  } as const;

  return (
    <Card
      component="article"
      elevation={0}
      aria-label={`Atty. ${lawyer.name}`}
      onClick={onCardClick ?? (() => onBook(lawyer))}
      sx={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        cursor: 'pointer',
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: inGrid ? '18px' : 4,
        bgcolor: 'brand.card',
        boxShadow: active ? liftedShadow : restingShadow,
        transition: `box-shadow ${SLIDE_MS}ms ease, border-color ${SLIDE_MS}ms ease`,
        '&:has(:focus-visible)': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 },
        '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
      }}
    >
      <Box aria-hidden sx={{ height: stacked ? 56 : 60, flexShrink: 0, background: cardBand }} />
      {/* Flex, not a text line: an inline-flex photo would sit on the text baseline and drop
          below the band's edge. Half the photo overlaps the band. */}
      <Box sx={{ px: 2.5, mt: '-34px', display: 'flex' }}>
        <VerifiedBadge verified avatarSize={68}>
          <Avatar
            src={lawyer.image || undefined}
            alt=""
            sx={{
              width: 68,
              height: 68,
              fontSize: '1.5rem',
              bgcolor: 'brand.band',
              color: 'primary.main',
              border: '3px solid',
              borderColor: 'brand.card',
            }}
          >
            {lawyer.name.charAt(0).toUpperCase()}
          </Avatar>
        </VerifiedBadge>
      </Box>
      <Box sx={{ px: 2.5, pt: 1, pb: 2.5, display: 'flex', flexDirection: 'column', gap: 0.5, flexGrow: 1, minWidth: 0, minHeight: 0 }}>
        <Typography component="h3" noWrap sx={{ fontSize: '1.05rem', fontWeight: 700, lineHeight: 1.3 }}>
          Atty. {lawyer.name}
        </Typography>
        {lawyer.hasBadge && (
          <Typography variant="caption" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'primary.main', fontWeight: 600 }}>
            <VerifiedIcon sx={{ fontSize: '0.95rem' }} aria-hidden />
            Verified lawyer
          </Typography>
        )}
        <Typography variant="caption" color="text.secondary" sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
          <PlaceOutlinedIcon sx={{ fontSize: '0.95rem', flexShrink: 0 }} aria-hidden />
          <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {location || 'Location not listed'}
            {distance !== null && ` · ${distance.toFixed(1)} km away`}
          </Box>
        </Typography>
        {lawyer.about && (
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 0.5, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}
          >
            {lawyer.about}
          </Typography>
        )}
        <Box sx={{ mt: 'auto', pt: 1.5, display: 'flex', flexDirection: stacked ? 'column' : 'row', gap: 0.75 }}>
          {canJoin && (
            <Button
              variant="contained"
              aria-label={`Join conference with Atty. ${lawyer.name}`}
              // Deep ink rather than a palette colour: the live dot is green, and it only reads
              // as "live" against a dark ground. `brand.sidebar`/`onDark` stay dark in both modes.
              sx={{ ...buttonSx, bgcolor: 'brand.sidebar', color: 'brand.onDark', '&:hover': { bgcolor: 'brand.thead' } }}
              startIcon={<Box component="span" aria-hidden sx={liveDotSx} />}
              onClick={(e) => {
                e.stopPropagation();
                onJoin?.(lawyer);
              }}
            >
              {stacked ? 'Join conference' : 'Join'}
            </Button>
          )}
          <Button
            variant={active && !canJoin ? 'contained' : 'outlined'}
            color="primary"
            sx={{
              ...buttonSx,
              transition: 'background-color 300ms ease, color 300ms ease, border-color 300ms ease',
              // A Host accent is applied as-is in dark mode, so a dark one as outline text on a
              // dark card is barely legible; the border keeps the accent.
              ...(!(active && !canJoin) && {
                color: (t: Theme) => (t.palette.mode === 'dark' ? t.palette.text.primary : t.palette.primary.main),
              }),
            }}
            onClick={(e) => {
              e.stopPropagation();
              onBook(lawyer);
            }}
          >
            {canJoin && !stacked ? 'Book' : 'Book consultation'}
          </Button>
        </Box>
      </Box>
    </Card>
  );
});

/** One card on the carousel stage. Memoised with stable handlers so a step re-renders the two
 *  cards whose focus changed, not all of them: the slide's first frames carry most of its travel,
 *  so a long render there reads as a skipped beat. */
const CarouselSlide = memo(function CarouselSlide({
  lawyer,
  index,
  offset,
  config,
  reduceMotion,
  stacked,
  roomActive,
  onJoin,
  onBook,
  onFocus,
}: {
  lawyer: Lawyer;
  index: number;
  /** Signed circular distance from the focused card. */
  offset: number;
  config: (typeof CAROUSEL)[keyof typeof CAROUSEL];
  reduceMotion: boolean;
  stacked: boolean;
  roomActive: boolean;
  onJoin: (lawyer: Lawyer) => void;
  onBook: (lawyer: Lawyer) => void;
  onFocus: (index: number) => void;
}) {
  const isActive = offset === 0;
  const { transform, opacity, zIndex, visible } = slidePose(offset, config);
  const focusCard = useCallback(() => onFocus(index), [onFocus, index]);
  return (
    // A plain element with inline styles, not `Box sx`: every step has a new transform, and `sx`
    // would mint and inject a fresh CSS class per card per step, which stutters the slide.
    <div
      aria-hidden={visible ? undefined : true}
      style={{
        position: 'absolute',
        top: 16,
        left: '50%',
        width: config.width,
        height: config.height,
        marginLeft: -config.width / 2,
        transform,
        opacity,
        willChange: 'transform, opacity',
        zIndex,
        // Hidden cards leave the tab order once they have faded out.
        visibility: visible ? 'visible' : 'hidden',
        pointerEvents: visible ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : `transform ${SLIDE_MS}ms ${EASE}, opacity ${SLIDE_MS}ms ${EASE}, visibility 0s linear ${visible ? 0 : SLIDE_MS}ms`,
      }}
    >
      <LawyerCard
        lawyer={lawyer}
        active={isActive}
        stacked={stacked}
        roomActive={roomActive}
        onJoin={onJoin}
        onBook={onBook}
        // A side card's body brings it into focus; its buttons still act directly.
        onCardClick={isActive ? undefined : focusCard}
      />
    </div>
  );
});

/** LawyerCard's shape in grey: same shell, band, overlapping photo, text rows and button, so the
 *  card that replaces it fills in without moving anything. */
function LawyerCardSkeleton({ active, stacked, animation }: { active: boolean; stacked: boolean; animation: 'wave' | false }) {
  const line = { borderRadius: '6px', flexShrink: 0 } as const;
  return (
    <Card
      data-testid="skeleton-card"
      elevation={0}
      sx={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: 4,
        bgcolor: 'brand.card',
        boxShadow: active ? liftedShadow : restingShadow,
      }}
    >
      <Skeleton
        variant="rectangular"
        animation={animation}
        height={stacked ? 56 : 60}
        // A shade darker than the rows, as the real band is darker than the card.
        sx={{ flexShrink: 0, bgcolor: (t: Theme) => alpha(t.palette.text.primary, t.palette.mode === 'dark' ? 0.2 : 0.17) }}
      />
      <Box sx={{ px: 2.5, mt: '-34px', display: 'flex' }}>
        <Skeleton
          variant="circular"
          animation={animation}
          width={68}
          height={68}
          sx={{ boxSizing: 'border-box', border: '3px solid', borderColor: 'brand.card' }}
        />
      </Box>
      <Box sx={{ px: 2.5, pt: 1, pb: 2.5, display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 }}>
        <Skeleton variant="rounded" animation={animation} width="62%" height={18} sx={{ ...line, mt: 0.5 }} />
        <Skeleton variant="rounded" animation={animation} width="48%" height={12} sx={{ ...line, mt: 1.25 }} />
        <Skeleton variant="rounded" animation={animation} width="100%" height={12} sx={{ ...line, mt: 1.75 }} />
        <Skeleton variant="rounded" animation={animation} width="78%" height={12} sx={{ ...line, mt: 1 }} />
        <Skeleton variant="rounded" animation={animation} height={44} sx={{ mt: 'auto', borderRadius: 2.5, flexShrink: 0 }} />
      </Box>
    </Card>
  );
}

/** The roster while it loads: the carousel's own stage, poses and indicator row, drawn in grey.
 *  The wave starts at the left card and reaches the right one a beat later. */
function CarouselSkeleton({ config, wide, reduceMotion }: { config: CarouselConfig; wide: boolean; reduceMotion: boolean }) {
  // MUI's Skeleton does not read prefers-reduced-motion on its own.
  const animation = reduceMotion ? false : 'wave';
  const offsets = Array.from({ length: config.range * 2 + 1 }, (_, slot) => slot - config.range);
  return (
    <Box data-testid="roster-skeleton" aria-busy="true">
      <Box role="status" aria-label="Loading lawyers…" sx={VISUALLY_HIDDEN}>
        Loading lawyers…
      </Box>
      <Box aria-hidden sx={carouselStageSx(config, wide)}>
        {offsets.map((offset, slot) => {
          const { transform, opacity, zIndex } = slidePose(offset, config);
          return (
            <Box
              key={offset}
              sx={{
                position: 'absolute',
                top: 16,
                left: '50%',
                width: config.width,
                height: config.height,
                marginLeft: `${-config.width / 2}px`,
                transform,
                opacity,
                zIndex,
                // MUI starts every wave 0.5s in; the stagger rides on top of that.
                '& .MuiSkeleton-wave::after': { animationDelay: `${0.5 + slot * 0.12}s` },
              }}
            >
              <LawyerCardSkeleton active={offset === 0} stacked={!wide} animation={animation} />
            </Box>
          );
        })}
      </Box>
      <Box data-testid="skeleton-indicator" aria-hidden sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1.25, mt: 0.5 }}>
        {!wide && <Skeleton variant="circular" animation={animation} width={44} height={44} />}
        <Box sx={{ display: 'flex', width: RING_WINDOW * RING_SLOT, flexShrink: 0 }}>
          {Array.from({ length: RING_WINDOW }, (_, i) => (
            <Box key={i} sx={{ flex: `0 0 ${RING_SLOT}px`, height: 44, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <Skeleton variant="rounded" animation={animation} width={i === 3 ? 20 : 9} height={9} sx={{ borderRadius: 999 }} />
            </Box>
          ))}
        </Box>
        {!wide && <Skeleton variant="circular" animation={animation} width={44} height={44} />}
      </Box>
    </Box>
  );
}

const RING_SLOT = 22;
const RING_WINDOW = 7;
const ringGlow = (t: Theme) =>
  `0 0 0 4px ${alpha(t.palette.primary.main, 0.16)}, 0 0 14px ${alpha(t.palette.primary.main, 0.35)}`;

/** Carousel position as a strip of rings that slides with the cards: the current lawyer is a
 *  filled pill, a ring at an edge with more lawyers beyond it is drawn smaller, and only seven
 *  are ever shown however long the roster is. */
function RingIndicator({
  count,
  index,
  onSelect,
  reduceMotion,
}: {
  count: number;
  index: number;
  onSelect: (index: number) => void;
  reduceMotion: boolean;
}) {
  if (count < 2) return null;
  const windowSize = Math.min(RING_WINDOW, count);
  const start = Math.min(Math.max(index - Math.floor(RING_WINDOW / 2), 0), count - windowSize);
  const ease = (props: string) =>
    reduceMotion ? 'none' : props.split(',').map((p) => `${p.trim()} ${SLIDE_MS}ms ${EASE}`).join(', ');
  return (
    <Box sx={{ width: windowSize * RING_SLOT, overflow: 'hidden', flexShrink: 0 }}>
      <Box sx={{ display: 'flex', transform: `translateX(${-start * RING_SLOT}px)`, transition: ease('transform') }}>
        {Array.from({ length: count }, (_, i) => {
          const inWindow = i >= start && i < start + windowSize;
          const atEdge = inWindow && ((i === start && start > 0) || (i === start + windowSize - 1 && start + windowSize < count));
          const current = i === index;
          const size = current ? 9 : !inWindow ? 4 : atEdge ? 6 : 9;
          return (
            <ButtonBase
              key={i}
              disabled={!inWindow}
              aria-hidden={inWindow ? undefined : true}
              aria-label={`Show lawyer ${i + 1} of ${count}`}
              aria-current={current ? 'true' : undefined}
              onClick={() => onSelect(i)}
              sx={{ flex: `0 0 ${RING_SLOT}px`, height: 44, borderRadius: 1 }}
            >
              <Box
                component="span"
                sx={{
                  display: 'block',
                  boxSizing: 'border-box',
                  width: current ? 20 : size,
                  height: size,
                  borderRadius: 999,
                  border: `${size <= 6 ? 1.5 : 2}px solid`,
                  borderColor: 'primary.main',
                  bgcolor: current ? 'primary.main' : 'transparent',
                  opacity: inWindow ? 1 : 0,
                  boxShadow: current ? ringGlow : 'none',
                  transition: ease('width, height, opacity, box-shadow, background-color'),
                }}
              />
            </ButtonBase>
          );
        })}
      </Box>
    </Box>
  );
}

// Status → accent color + label (ready pulses terracotta, upcoming is sage, completed is muted).
export const STATUS_META: Record<Consultation['status'], { label: string; color: 'primary' | 'success' | 'warning' | 'default' }> = {
  // Short: a pill on a phone-width card; the card's own text spells it out.
  pending_verification: { label: 'Payment confirming', color: 'warning' },
  ready: { label: 'Ready to join', color: 'primary' },
  upcoming: { label: 'Upcoming', color: 'success' },
  completed: { label: 'Completed', color: 'default' },
  cancelled: { label: 'Cancelled', color: 'default' },
};

/** Re-renders every 30 s while `active`, so a countdown on screen never goes stale between
 *  the bookings poll (30 s too, but only when the tab is fetching). */
function useTickingNow(active: boolean): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!active) return;
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

function ConsultationFact({ icon, label, value, bg }: { icon: React.ReactNode; label: string; value: string; bg: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.125, px: 1.5, py: 1.125, bgcolor: bg, minWidth: 0 }}>
      <Box aria-hidden sx={{ width: 26, height: 26, borderRadius: '8px', bgcolor: 'brand.band', color: 'primary.main', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
        {icon}
      </Box>
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.25, fontSize: '0.6875rem' }}>{label}</Typography>
        <Typography variant="body2" sx={{ fontWeight: 600, fontSize: '0.78rem', lineHeight: 1.3, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{value}</Typography>
      </Box>
    </Box>
  );
}

/** Consultation card — the lawyer cards' branded band carrying the status and day, avatar
 *  overlapping it, then time and channel, the Join button, and a Reschedule | Cancel bar.
 *  `onChanged` is called after a reschedule request or cancellation succeeds, so the caller
 *  can refetch the real list (see useMyConsultations' `refetch`). */
// Shows one consultation with its status, how long until it starts, and the action that fits:
// "Join opens at …" before the window, Join now once ready, with Reschedule and Cancel along the
// bottom, and a refund chip ("Refund pending", "Refunded") with a link to say where to send it.
// This runs when the client opens the dashboard. A wrong label, a countdown that never moves, Join
// staying grey at the start time, or a Reschedule or Cancel that is missing or does nothing means
// the booking's times or status were read wrongly.
export function ConsultationCard({
  consultation,
  onChanged,
}: {
  consultation: Consultation;
  onChanged?: () => void;
}) {
  const embedded = useIsEmbedded();
  const appNavigate = useAppNavigate();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const joinHintId = useId();
  const refund = consultation.pendingRefund;
  const refundLabel = refund ? refundChipLabel(refund.status) : null;
  const refundNeedsDestination = Boolean(
    refund?.relayed &&
      (refund.status === 'needs_client_destination' ||
        (refund.status === 'awaiting_original_confirmation' && !refund.refundDestination)),
  );
  const meta = STATUS_META[consultation.status];
  const canManage = consultation.status === 'ready' || consultation.status === 'upcoming';
  const rescheduleRequested = canManage && Boolean(consultation.pendingReschedule);
  const cancelIsClosed = cancelClosed(consultation.startTime);

  const parsedStart = consultation.startTime ? new Date(consultation.startTime) : null;
  const start = parsedStart && !Number.isNaN(parsedStart.getTime()) ? parsedStart : null;
  const now = useTickingNow(start !== null && canManage);
  const day = start ? formatCardDay(start, now) : null;
  const startsIn = start && canManage ? formatStartsIn(start, now) : null;

  // Inside the phone app an item card without the band: the app's own chrome carries the
  // brand there, and the status pill already says the state.
  const banded = !embedded;
  const initials = consultation.lawyerName.split(' ').map(n => n[0]).join('');

  const joinLabel =
    consultation.status === 'ready' ? 'Join now'
      : consultation.status === 'upcoming' ? (start ? formatJoinOpensAt(start) : 'Not yet time')
        : consultation.status === 'pending_verification' ? 'Waiting for your payment to confirm'
          : cancelledLabel(consultation);
  const canJoin = consultation.status === 'ready' && Boolean(consultation.room);
  const joinHint = consultation.status === 'upcoming' && start
    ? `You can join from ${READY_WINDOW_MS / 60_000} minutes before the start.`
    : undefined;

  const pillSx = rescheduleRequested
    // Solid, not the translucent `warning.light`: on the band a tint would show the gradient
    // through it and lose the amber.
    ? { bgcolor: 'warning.main', color: 'warning.contrastText' }
    : banded
      // `onDark` is derived from the sidebar colour, which is where the pill sits on the band.
      ? { bgcolor: (t: Theme) => alpha(t.palette.brand.onDark, 0.16), color: 'brand.onDark' }
      : meta.color === 'default'
        ? { bgcolor: 'action.hover', color: 'text.secondary' }
        : { bgcolor: `${meta.color}.light`, color: `${meta.color}.dark` };

  return (
    <Card
      sx={{
        mb: embedded ? 1.25 : 2,
        display: 'flex',
        flexDirection: 'column',
        ...(banded && {
          overflow: 'hidden',
          border: '1px solid',
          borderColor: 'divider',
          borderRadius: 4,
          bgcolor: 'brand.card',
          boxShadow: restingShadow,
        }),
      }}
    >
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: banded ? 'flex-start' : 'center',
          flexWrap: 'wrap',
          gap: 1,
          px: 2,
          pt: banded ? '14px' : 2,
          pb: banded ? 3.5 : 0,
          ...(banded && { background: cardBand }),
        }}
      >
        <Box
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.75,
            px: 1.25,
            py: 0.25,
            borderRadius: 999,
            fontSize: '0.75rem',
            fontWeight: 700,
            whiteSpace: 'nowrap',
            ...pillSx,
          }}
        >
          {consultation.status === 'ready' && !rescheduleRequested && (
            <Box
              aria-hidden
              sx={{
                width: 7,
                height: 7,
                borderRadius: '50%',
                bgcolor: 'currentColor',
                '@keyframes cardPulse': {
                  '0%': { opacity: 1 },
                  '50%': { opacity: 0.3 },
                  '100%': { opacity: 1 },
                },
                animation: 'cardPulse 1.4s ease-in-out infinite',
                '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
              }}
            />
          )}
          {rescheduleRequested ? 'Reschedule requested' : consultation.status === 'cancelled' ? cancelledLabel(consultation) : meta.label}
        </Box>
        {/* The band ends in the accent on this side, so the date takes the accent's own ink. */}
        <Typography variant="body2" sx={{ color: banded ? 'primary.contrastText' : 'text.secondary' }}>
          {day ? (
            <>
              {day.relative && <><Box component="strong" sx={{ fontWeight: 700 }}>{day.relative}</Box>{' · '}</>}
              <span>{day.date}</span>
            </>
          ) : consultation.date}
        </Typography>
      </Box>

      <Box sx={{ px: 2, pt: banded ? 0 : 1.5, pb: 2, display: 'grid', gap: '13px', flexGrow: 1, alignContent: 'start' }}>
        <Box sx={{ display: 'flex', alignItems: banded ? 'flex-start' : 'center', gap: 1.5, minWidth: 0 }}>
          <Avatar
            sx={{
              width: 44,
              height: 44,
              mt: banded ? '-22px' : 0,
              fontSize: '0.9rem',
              fontWeight: 700,
              bgcolor: 'brand.band',
              color: 'primary.main',
              flexShrink: 0,
              ...(banded && { border: '3px solid', borderColor: 'brand.card' }),
            }}
          >
            {initials}
          </Avatar>
          <Box sx={{ minWidth: 0, pt: banded ? '11px' : 0 }}>
            <Typography component="h3" sx={{ fontSize: '0.95rem', fontWeight: 700, lineHeight: 1.3, overflowWrap: 'anywhere' }}>
              {consultation.lawyerName}
            </Typography>
            {/* Text colour, not the accent: a Host's dark accent on the dark card would vanish. */}
            {startsIn && (
              <Typography role="status" aria-atomic="true" variant="body2" color="text.secondary" sx={{ fontWeight: 600 }}>
                {startsIn}
              </Typography>
            )}
          </Box>
        </Box>

        {consultation.matter && (
          <Typography variant="body2" color="text.secondary">§ {consultation.matter}</Typography>
        )}

        {refundLabel && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Chip size="small" color={refundLabel === 'Refunded' ? 'success' : 'info'} label={refundLabel} />
            {/* The form needs the two-column room of the My Consultations row; this card is
                one of three across, so it only points there. */}
            {refundNeedsDestination && (
              <Button
                variant="text"
                size="small"
                onClick={() => appNavigate('/consultations')}
                sx={{ textTransform: 'none', fontWeight: 600, p: 0, minWidth: 0 }}
              >
                Say where to send your refund
              </Button>
            )}
          </Box>
        )}

        {/* One strip, its divider drawn by the 1px gap over the border colour so it stays
            right when the cells stack. Stacks below two 150px columns rather than breaking
            "12:00 – 12:50 PM" across lines, which it did at the dashboard's three-across width. */}
        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '1px', bgcolor: 'divider', border: '1px solid', borderColor: 'divider', borderRadius: '10px', overflow: 'hidden' }}>
          <ConsultationFact
            bg={banded ? 'brand.card' : 'background.paper'}
            icon={<AccessTimeOutlinedIcon sx={{ fontSize: 16 }} />}
            label="Time"
            value={start ? formatTimeRange(start, consultation.duration) : `${consultation.time} · ${consultation.duration}m`}
          />
          <ConsultationFact bg={banded ? 'brand.card' : 'background.paper'} icon={<VideocamOutlinedIcon sx={{ fontSize: 16 }} />} label="Channel" value="Virtual Room" />
        </Box>

        {/* A finished consultation gets no actions. "View summary" is not in the disabled
            list, so it renders live and does nothing, and `canManage` already keeps
            Reschedule and Cancel off a completed booking — so the row would hold one dead
            control and nothing else. The card still carries the date, lawyer and matter,
            which is the whole record there is. */}
        {consultation.status !== 'completed' && (
          // The title covers a mouse (a disabled button gets no hover of its own) and the hidden
          // text covers a screen reader; the line used to sit under the button taking a row.
          <Box title={joinHint}>
            {joinHint && <Box component="span" id={joinHintId} sx={VISUALLY_HIDDEN}>{joinHint}</Box>}
            <Button
              variant="contained"
              fullWidth
              aria-describedby={joinHint ? joinHintId : undefined}
              disabled={!canJoin}
              startIcon={canJoin ? <VideocamOutlinedIcon /> : consultation.status === 'upcoming' && start ? <AccessTimeOutlinedIcon /> : undefined}
              onClick={() => { if (canJoin) setPreviewOpen(true); }}
              sx={{
                textTransform: 'none',
                fontWeight: 600,
                minHeight: 40,
                fontSize: '0.85rem',
                borderRadius: '10px',
                // MUI's default disabled ink is too faint to read, and this label is the one
                // thing telling the client when they can get in.
                '&.Mui-disabled': { color: 'text.secondary', bgcolor: 'action.hover', border: '1px dashed', borderColor: 'divider' },
              }}
            >
              {joinLabel}
            </Button>
          </Box>
        )}
      </Box>

      {canManage && (
        <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', borderTop: '1px solid', borderColor: 'divider', bgcolor: (t: Theme) => alpha(t.palette.brand.band, 0.4) }}>
          <Button
            variant="text"
            startIcon={<CalendarMonthOutlinedIcon />}
            sx={{ ...ACTION_BAR_BUTTON_SX, borderRadius: 0 }}
            disabled={!!consultation.pendingReschedule}
            onClick={() => setRescheduleOpen(true)}
          >
            {consultation.pendingReschedule ? 'Reschedule pending' : 'Reschedule'}
          </Button>
          {/* Same weight as Reschedule now that they share a bar, but the red ink and the divider
              keep them apart. It was an outlined button beside Reschedule at the same size, an
              easy mis-tap for something that ends the booking. */}
          <Button
            variant="text"
            color="error"
            startIcon={<HighlightOffOutlinedIcon />}
            sx={{ ...ACTION_BAR_BUTTON_SX, borderRadius: 0, borderLeft: '1px solid', borderColor: 'divider' }}
            disabled={cancelIsClosed}
            onClick={() => setCancelOpen(true)}
          >
            Cancel
          </Button>
          <CancelNote
            startTime={consultation.startTime}
            sx={{ gridColumn: '1 / -1', justifySelf: 'center', mx: 2, mb: 1.25, textAlign: 'center' }}
          />
        </Box>
      )}
      {consultation.room && (
        <JoinSessionPreview
          open={previewOpen}
          room={consultation.room}
          counterpartName={consultation.lawyerName}
          date={consultation.date}
          time={consultation.time}
          onClose={() => setPreviewOpen(false)}
        />
      )}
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
    </Card>
  );
}

const LOCATION_NOTES: Record<GeolocationStatus, string> = {
  granted: 'Uses an approximate area only. Your exact location is never stored or sent.',
  requesting: 'Finding your location…',
  denied: 'Location is off. Allow it in your browser settings to sort by distance.',
  unavailable: "Your location isn't available on this device.",
  idle: "Your location isn't available on this device.",
};

/**
 * Filter menu — practice area (backed by GET /db_api/lawyers?specialization=) and sort order.
 * A menu rather than a row of chips: nine chips always left one stranded on a second line, and
 * on a phone they pushed the attorney list off-screen.
 */
// The Filter menu on the client Dashboard. Picking a practice area re-fetches the lawyers for
// it; "Nearest first" is greyed out with "Location is off…" when location access was refused.
export function LawyerFilterPanel({
  areas,
  selectedArea,
  onAreaChange,
  sort,
  onSortChange,
  locationStatus,
  resultCount,
  onReset,
  onDone,
}: {
  areas: string[];
  selectedArea: PracticeArea;
  onAreaChange: (area: PracticeArea) => void;
  sort: SortMode;
  onSortChange: (sort: SortMode) => void;
  locationStatus: GeolocationStatus;
  resultCount?: number;
  onReset?: () => void;
  onDone?: () => void;
}) {
  const nearestAvailable = locationStatus === 'granted';
  const effectiveSort = nearestAvailable ? sort : 'default';
  const legendSx = { typography: 'overline', color: 'primary.main', mb: 0.5, '&.Mui-focused': { color: 'primary.main' } } as const;
  const options = [{ label: 'All Attorneys', value: ALL_AREAS }, ...areas.map((name) => ({ label: name, value: name }))];

  return (
    // Tall enough for every area and both sort options without scrolling on a laptop or phone.
    <Box sx={{ display: 'flex', flexDirection: 'column', maxHeight: 'min(760px, calc(100vh - 120px))' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', px: 2.5, py: 1.25, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Typography sx={{ fontWeight: 700 }}>Filter</Typography>
        {onReset && (
          <Button size="small" onClick={onReset} sx={{ textTransform: 'none', fontWeight: 600, minHeight: 36 }}>
            Reset
          </Button>
        )}
      </Box>
      {/* Two columns on a wider menu keep every row at its normal height. The scroll bar is
          hidden, but a very short window or a phone can still scroll by wheel or touch. */}
      <Box
        sx={{
          overflowY: 'auto',
          px: 2.5,
          py: 1.5,
          scrollbarWidth: 'none',
          '&::-webkit-scrollbar': { display: 'none' },
        }}
      >
        <FormControl component="fieldset" sx={{ display: 'flex' }}>
          <FormLabel id="lawyer-filter-area" component="legend" sx={legendSx}>
            Practice area
          </FormLabel>
          <RadioGroup
            aria-labelledby="lawyer-filter-area"
            value={selectedArea}
            onChange={(e) => onAreaChange(e.target.value)}
            sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))' }, columnGap: 1 }}
          >
            {options.map(({ label, value }) => (
              <FormControlLabel key={value} value={value} control={<Radio size="small" />} label={label} sx={{ my: -0.25 }} />
            ))}
          </RadioGroup>
        </FormControl>
        <FormControl component="fieldset" sx={{ display: 'flex', mt: 2 }}>
          <FormLabel id="lawyer-filter-sort" component="legend" sx={legendSx}>
            Sort
          </FormLabel>
          <RadioGroup aria-labelledby="lawyer-filter-sort" value={effectiveSort} onChange={(e) => onSortChange(e.target.value as SortMode)}>
            <FormControlLabel value="nearest" disabled={!nearestAvailable} control={<Radio size="small" />} label="Nearest first" />
            <Typography variant="caption" color="text.secondary" sx={{ pl: 4, mt: -0.5, mb: 0.5 }}>
              {LOCATION_NOTES[locationStatus]}
            </Typography>
            <FormControlLabel value="default" control={<Radio size="small" />} label="Default order" />
          </RadioGroup>
        </FormControl>
      </Box>
      {onDone && (
        <Box sx={{ px: 2.5, py: 1.5, borderTop: '1px solid', borderColor: 'divider' }}>
          <Button variant="contained" fullWidth onClick={onDone} sx={{ minHeight: 44, textTransform: 'none', fontWeight: 600 }}>
            {resultCount === undefined ? 'Done' : `Show ${resultCount} ${resultCount === 1 ? 'lawyer' : 'lawyers'}`}
          </Button>
        </Box>
      )}
    </Box>
  );
}

// ── Main Component ────────────────────────────────────────────────────────

/**
 * Client View Dashboard.
 * Shows upcoming consultations, real lawyer roster (geolocation-sorted), and
 * "My Consultations" preview.
 */
// Shows the client's Dashboard. Lawyers are fetched again when the practice-area filter
// changes; a failed fetch shows "Could not load lawyers. Please try again."
function CHome() {
  usePageTitle("Dashboard");
  const navigate = useAppNavigate();
  const embedded = useIsEmbedded();
  const sheet = useEmbedSheet();
  const theme = useTheme();
  // Below `md` the arrows move under the cards: a full-width card leaves them nothing to sit on
  // but the card itself.
  const isWideCarousel = useMediaQuery(theme.breakpoints.up('md'));
  const isWideGrid = useMediaQuery(theme.breakpoints.up('xl'));
  const rosterPageSize = isWideGrid ? ROSTER_PAGE_SIZE.wide : ROSTER_PAGE_SIZE.regular;
  const carousel = isWideCarousel ? CAROUSEL.wide : CAROUSEL.narrow;
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [activeCardIndex, setActiveCardIndex] = useState(0);
  // Index-driven, transform-based carousel — no real DOM scrolling, so there's no native
  // scroll-snap boundary/animation fight to get stuck on. Wraparound is pure
  // modulo math over activeCardIndex; it always reaches the first/last card.
  // A move is ignored for just under a second after the last one: the slide runs 620ms and most of its
  // travel is in the first frames, so a burst of clicks restarts it before it can settle and
  // reads as jumping. A ref, not state, so the buttons do not re-render or grey out on each press.
  const lastMoveAtRef = useRef(0);
  const tryMove = useCallback(() => {
    const now = Date.now();
    if (now - lastMoveAtRef.current < CARD_MOVE_COOLDOWN_MS) return false;
    lastMoveAtRef.current = now;
    return true;
  }, []);
  const advanceCard = (dir: 1 | -1) => {
    const count = filteredLawyers.length;
    if (!count || !tryMove()) return;
    setActiveCardIndex((i) => ((i + dir) % count + count) % count);
  };
  // Stable identity: the memoised carousel cards take it as a prop.
  const jumpToCard = useCallback((i: number) => {
    if (tryMove()) setActiveCardIndex(i);
  }, [tryMove]);

  // Swipe, because below `md` the arrows move off the cards and onto the indicator row —
  // and dragging is the gesture people already expect from a card carousel anyway. Tracked
  // on a ref rather than state so a partial drag never triggers a re-render.
  const swipeStartXRef = useRef<number | null>(null);
  /** Shorter than a deliberate drag, long enough that a tap on a card's button never counts. */
  const SWIPE_THRESHOLD_PX = 45;
  const handleCarouselTouchStart = (e: React.TouchEvent) => {
    swipeStartXRef.current = e.touches[0]?.clientX ?? null;
  };
  const handleCarouselTouchEnd = (e: React.TouchEvent) => {
    const start = swipeStartXRef.current;
    swipeStartXRef.current = null;
    if (start === null) return;
    const dx = (e.changedTouches[0]?.clientX ?? start) - start;
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX) return;
    // Drag left = advance forward, matching how the cards move under the finger.
    advanceCard(dx < 0 ? 1 : -1);
  };
  const [selectedArea, setSelectedArea] = useState<PracticeArea>(ALL_AREAS);
  const { areas: practiceAreas } = usePracticeAreas();
  // The Grid / Carousel switch swaps the carousel for an in-place static grid of every lawyer,
  // not a navigation to another page. The carousel stays the default.
  const [rosterView, setRosterView] = useState<'carousel' | 'grid'>('carousel');
  const showAllGrid = rosterView === 'grid';
  const [rosterPage, setRosterPage] = useState(0);
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('nearest');
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null);
  // Seed from the session cache so returning to the Dashboard (or a fast
  // reload) shows the roster instantly instead of a fresh skeleton/fetch.
  const [lawyers, setLawyers] = useState<Lawyer[]>(() => loadCachedLawyers());
  const [isLawyersLoading, setIsLawyersLoading] = useState(() => loadCachedLawyers().length === 0);
  const [lawyersError, setLawyersError] = useState<string | null>(null);
  // The directory is fetched a page at a time: a Host can create thousands of lawyers at once,
  // and the whole list in one answer froze this page on phones.
  const [lawyersTotal, setLawyersTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [serverQuery, setServerQuery] = useState('');
  // Bumped by every fresh fetch, so a Load more answer for an older search or filter is dropped.
  const rosterGenerationRef = useRef(0);
  // Real per-lawyer room state, keyed by room_id (= lawyer.id, per the backend's
  // create_room_for_user convention). Powers the "Join conference" action on
  // each real LawyerCard — no fabricated room, only actual /db_api/rooms data.
  const [activeLawyerRooms, setActiveLawyerRooms] = useState<Record<string, boolean>>({});
  // Track which lawyer room is being joined for preview dialog
  const [previewLawyer, setPreviewLawyer] = useState<Lawyer | null>(null);

  // Real bookings for the ribbon below — same source and shape the full
  // Consultations page uses, so "ready to join" agrees in both places.
  const { consultations: myConsultations, refetch: refetchConsultations } = useMyConsultations();
  const upNextConsultation = useMemo(
    () => myConsultations.find((c) => c.status === 'ready') ?? null,
    [myConsultations]
  );

  // Only a location area hash is requested — raw coordinates never leave
  // useGeolocation's callback scope and are never stored/sent to the server.
  const { status: locationStatus, geohash: clientGeohash } = useGeolocation();

  // Fetch real lawyer roster: /db_api/lawyers, then enrich with Nostr kind-0
  // metadata (name/image/about/address/geohash) — same pattern as the landing carousel. On first mount, if the session cache already
  // had a roster, this runs as a silent background refresh — no skeleton, no
  // error banner. Re-runs whenever the practice-area filter changes, since
  // that's a fresh scoped query to the backend, not a background refresh.
  const isFirstFetchRef = useRef(true);
  // Which practice-area filter the CURRENT `lawyers` array was actually fetched for -- set
  // from this fetch's own closured `selectedArea`, never from live state read later. Needed
  // because clicking "All" after a filter flips `selectedArea` on the same render `lawyers`
  // still holds the filtered list from before the refetch resolves; the cache-write effect
  // below used to read live `selectedArea` and raced exactly that window, persisting the
  // filtered subset as if it were the full roster (P12). Starts 'all' to match what
  // loadCachedLawyers() seeds `lawyers` with on mount -- the cache is always the unfiltered
  // roster by the same invariant this ref now enforces.
  const lawyersFetchedForRef = useRef<PracticeArea>(ALL_AREAS);
  // A searched roster is never cached either, by the same rule as a filtered one.
  const fetchedWithQueryRef = useRef(false);

  useEffect(() => {
    const t = setTimeout(() => setServerQuery(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  // Resolved through the shared cached reader rather than a pool opened here.
  //
  // Two things that fixes. It read `meta.displayName || meta.name || meta.username` and
  // never `display_name`/`DisplayName`, so any lawyer who published through a Nostr
  // extension stayed a raw npub — on the first screen every client sees. And it queried
  // DEFAULT_RELAYS directly, bypassing the profile cache, so each visit re-resolved
  // names the app already had.
  //
  // Because this is the most-visited surface, routing it through the cache also warms it
  // for everywhere else: booking, the screening picker and chat now start with the names
  // already in hand instead of resolving them again.
  //
  // One batched lookup, not one per lawyer: N simultaneous requests are refused by public
  // relays ("too many concurrent REQs"), which left the refused lawyers as raw npubs.
  const enrichFromRelays = async (entries: Lawyer[], stillWanted: () => boolean) => {
    try {
      const hexByNpub = new Map<string, string>();
      for (const l of entries) {
        const hex = convertToHex(l.npub!);
        if (hex) hexByNpub.set(l.npub!, hex);
      }
      const profiles = await fetchMetadataMany([...hexByNpub.values()]);
      if (!stillWanted()) return;
      setLawyers(prev =>
        keepUnchanged(
          prev,
          prev.map(entry => {
            const meta = entry.npub ? profiles.get(hexByNpub.get(entry.npub) ?? '') : undefined;
            if (!meta) return entry;
            return {
              ...entry,
              name: entry.legalName ?? displayNameFromMetadata(meta) ?? entry.name,
              image: meta.picture || entry.image,
              about: sanitizeBio(meta.about || entry.about),
              address: meta.address || entry.address,
              geohash: meta.geohash || entry.geohash,
            };
          }),
        )
      );
    } catch {
      // Unreachable relays leave the fallback names; that is not a roster failure.
    }
  };

  useEffect(() => {
    let cancelled = false;
    rosterGenerationRef.current += 1;
    const hadCache = isFirstFetchRef.current && selectedArea === ALL_AREAS && !serverQuery && lawyers.length > 0;
    isFirstFetchRef.current = false;

    const fetchLawyers = async () => {
      if (!hadCache) {
        setIsLawyersLoading(true);
        setLawyersError(null);
      }
      try {
        const resp = await api.get<LawyerDirectoryPage>('/db_api/lawyers', {
          params: lawyerPageParams(selectedArea, serverQuery, 0),
        });
        if (cancelled) return;
        const initial = (resp.data.items ?? []).map(toRosterLawyer);
        setLawyersTotal(resp.data.total ?? initial.length);
        // The profile fields come from the relays, not this reply: starting from `''` blanked
        // every photo the cache had already put on screen, to be fetched again a moment later.
        setLawyers(prev => {
          const known = new Map(prev.map(l => [l.id, l]));
          return keepUnchanged(
            prev,
            initial.map(l => {
              const old = known.get(l.id);
              return old ? { ...l, image: old.image, about: old.about, address: old.address, geohash: old.geohash } : l;
            }),
          );
        });
        setIsLawyersLoading(false);
        lawyersFetchedForRef.current = selectedArea;
        fetchedWithQueryRef.current = serverQuery !== '';
        await enrichFromRelays(initial, () => !cancelled);
      } catch {
        if (!cancelled) {
          if (!hadCache) {
            setLawyersError('Could not load lawyers. Please try again.');
          }
          setIsLawyersLoading(false);
        }
      }
    };

    fetchLawyers();
    return () => {
      cancelled = true;
    };
    // hadCache and isFirstFetchRef intentionally read a snapshot rather than
    // being listed as deps — only the filter and the search should retrigger this fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedArea, serverQuery]);

  const loadMoreLawyers = async () => {
    const generation = rosterGenerationRef.current;
    setLoadingMore(true);
    try {
      const resp = await api.get<LawyerDirectoryPage>('/db_api/lawyers', {
        params: lawyerPageParams(selectedArea, serverQuery, lawyers.length),
      });
      if (generation !== rosterGenerationRef.current) return;
      const more = (resp.data.items ?? []).map(toRosterLawyer);
      setLawyersTotal(resp.data.total ?? lawyersTotal);
      setLawyers(prev => {
        const have = new Set(prev.map(l => l.id));
        return [...prev, ...more.filter(l => !have.has(l.id))];
      });
      await enrichFromRelays(more, () => generation === rosterGenerationRef.current);
    } catch {
      showAlert('Could not load more lawyers. Please try again.', 'danger');
    } finally {
      setLoadingMore(false);
    }
  };

  // Keep the session cache in sync with every roster update (initial fetch,
  // each Nostr enrichment event, and the distance re-sort below) so the next
  // mount of this page can render instantly from cache. Cached data is the
  // lawyer's own public Nostr profile fields — no tokens, no client identity.
  // Only the unfiltered ("all") roster is cached — a specialty-scoped fetch
  // must never be replayed as if it were the full roster on the next mount.
  // Guarded on which fetch produced `lawyers` (lawyersFetchedForRef), not on the live
  // `selectedArea` state -- see that ref's own comment for why (P12).
  useEffect(() => {
    if (lawyers.length > 0 && lawyersFetchedForRef.current === ALL_AREAS && !fetchedWithQueryRef.current) {
      persistCachedLawyers(lawyers);
    }
  }, [lawyers]);

  // Real room state per lawyer (/db_api/rooms — bearer-auth only, no role
  // gate, so any logged-in client can read it). Each lawyer's static room id
  // equals their user id (see create_room_for_user in the Rust backend), so
  // matching room_id === lawyer.id gives the real, joinable room — no seed
  // data involved. Polled every 15s; "active" means the lawyer is online (their app
  // pinged within 150s), not that anyone is in the room.
  useEffect(() => {
    let cancelled = false;
    const fetchRooms = async () => {
      try {
        const resp = await api.get('/db_api/rooms');
        if (cancelled) return;
        const rows: { room_id: number; active: boolean }[] = resp.data ?? [];
        const map: Record<string, boolean> = {};
        rows.forEach(r => { map[String(r.room_id)] = r.active; });
        setActiveLawyerRooms(map);
      } catch {
        // Non-fatal: Join actions simply stay hidden if this fails.
      }
    };
    fetchRooms();
    const interval = setInterval(fetchRooms, 15000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  // Sort the roster by distance once geolocation resolves — nearest first.
  // Derived (not written back into `lawyers` state) so it also reacts to
  // Nostr profile events that arrive after geolocation resolves: geohashes
  // trickle in per-lawyer over the relay subscription, so a sort effect keyed
  // only on clientGeohash could run once while every lawyer's geohash was
  // still unknown and never get a second chance — every distance would stay
  // pinned at Infinity. Falls back to fetch order if location is
  // denied/unavailable, or when the client picks "Default order" in the Filter menu
  // (distances still show on the cards then).
  const sortByDistance = sortMode === 'nearest' && !!clientGeohash;
  const sortedLawyers = useMemo(() => {
    if (!clientGeohash) return lawyers;
    const withDistance = lawyers.map(l => ({
      ...l,
      distance: l.geohash ? getDistanceBetweenGeohashes(clientGeohash, l.geohash) : Infinity,
    }));
    return sortByDistance
      ? withDistance.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))
      : withDistance;
  }, [lawyers, clientGeohash, sortByDistance]);

  // Practice-area filtering already happened server-side (the fetch above is
  // re-run with ?specialization= whenever selectedArea changes); the search box
  // narrows that by name here, without another request.
  const normalizedQuery = query.trim().toLowerCase();
  const filteredLawyers = useMemo(
    () =>
      normalizedQuery
        ? sortedLawyers.filter(
            l => l.name.toLowerCase().includes(normalizedQuery) || !!l.npub?.toLowerCase().includes(normalizedQuery),
          )
        : sortedLawyers,
    [sortedLawyers, normalizedQuery],
  );

  // `lawyers` is replaced three times on load (cache, API, then relay profiles a few seconds
  // later), and the profiles also re-sort the roster by distance. Resetting to card 0 on each
  // snapped the carousel back mid-slide, so the focus follows the lawyer instead of the index.
  // Declared before the reset below: when both fire, the reset wins.
  const focusedLawyerIdRef = useRef<string | null>(null);
  useEffect(() => {
    const id = focusedLawyerIdRef.current;
    const at = id === null ? -1 : filteredLawyers.findIndex((l) => l.id === id);
    if (at >= 0) setActiveCardIndex(at);
    else setActiveCardIndex(0);
  }, [filteredLawyers]);

  // A different search, practice area or sort order starts again from the first lawyer.
  useEffect(() => {
    setActiveCardIndex(0);
  }, [selectedArea, normalizedQuery, sortByDistance]);

  // A new search, filter or sort starts the grid again from its first page.
  useEffect(() => {
    setRosterPage(0);
  }, [selectedArea, normalizedQuery, sortByDistance]);

  const rosterCount = filteredLawyers.length;
  // Clamped for the one render between a search narrowing the list and the reset effect above.
  const currentCard = rosterCount ? Math.min(activeCardIndex, rosterCount - 1) : 0;
  // After the re-anchor effect above, which must read the previous list's focus.
  useEffect(() => {
    focusedLawyerIdRef.current = filteredLawyers[currentCard]?.id ?? null;
  }, [filteredLawyers, currentCard]);
  const pageCount = Math.max(1, Math.ceil(rosterCount / rosterPageSize));
  const currentPage = Math.min(rosterPage, pageCount - 1);
  const pageStart = currentPage * rosterPageSize;
  const pageLawyers = filteredLawyers.slice(pageStart, pageStart + rosterPageSize);
  // Stable identity: a new function each render would defeat the memoised lawyer cards.
  const openBooking = (l: Lawyer) => sheet.open(`/book/${l.id}`, { lawyer: l });
  const openBookingRef = useRef(openBooking);
  openBookingRef.current = openBooking;
  const bookLawyer = useCallback((l: Lawyer) => openBookingRef.current(l), []);
  const resetFilters = () => {
    setSelectedArea(ALL_AREAS);
    setSortMode('nearest');
  };
  const arrowSx = {
    width: 44,
    height: 44,
    bgcolor: 'background.paper',
    border: '1px solid',
    borderColor: 'divider',
    color: 'primary.main',
    boxShadow: 3,
    '&:hover': { bgcolor: 'background.paper' },
  } as const;

  return (
    <Box data-testid="client-dashboard">
      <Container maxWidth="lg" sx={{ pt: 4, ...DASHBOARD_WIDTH_SX }}>
        {embedded && <Typography component="h1" sx={[embedTitleSx, { mb: 2 }]}>Dashboard</Typography>}
        {/* Upcoming Consultation Ribbon */}
        <UpcomingRibbon consultation={upNextConsultation} />

        {/* Section: Choose your counsel. One row on a desktop; on a phone the title takes its
            own line and search, Filter and View all share the next, so nothing here can push
            the page wider than the screen. */}
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.5, mb: 3 }}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'baseline',
              flexWrap: 'wrap',
              columnGap: 1.5,
              // The phone app has no side stripes; inside it this is a plain grey heading.
              ...(!embedded && { borderLeft: '3px solid', borderColor: 'brand.gold', pl: 1 }),
              flex: '1 1 260px',
              minWidth: 0,
            }}
          >
            <Typography component="h2" variant="overline" sx={embedded ? [embedSectionSx, { mt: 0 }] : { color: 'primary.main', fontSize: '0.8rem', lineHeight: 1.6 }}>
              Choose your counsel
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {isLawyersLoading
                ? <Skeleton aria-hidden variant="rounded" animation={reduceMotion ? false : 'wave'} width={64} height={12} sx={{ borderRadius: '6px' }} />
                : normalizedQuery || lawyers.length < lawyersTotal
                  ? `${rosterCount} of ${Math.max(lawyersTotal, lawyers.length)} attorneys`
                  : `${rosterCount} ${rosterCount === 1 ? 'attorney' : 'attorneys'}`}
            </Typography>
          </Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flex: { xs: '1 1 100%', sm: '0 1 auto' }, minWidth: 0 }}>
            <TextField
              size="small"
              type="search"
              placeholder="Search by name"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              slotProps={{
                htmlInput: { 'aria-label': 'Search lawyers', maxLength: 80 },
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <SearchIcon fontSize="small" />
                    </InputAdornment>
                  ),
                  endAdornment: query ? (
                    <InputAdornment position="end">
                      <IconButton size="small" aria-label="Clear search" onClick={() => setQuery('')} edge="end">
                        <CloseIcon fontSize="small" />
                      </IconButton>
                    </InputAdornment>
                  ) : undefined,
                },
              }}
              sx={{
                flex: { xs: '1 1 auto', sm: '0 0 280px' },
                minWidth: 0,
                '& .MuiOutlinedInput-root': { borderRadius: TOOLBAR_RADIUS, bgcolor: 'background.paper', minHeight: TOOLBAR_CONTROL_HEIGHT },
                // The clear button above replaces the browser's own, so there is one ×, not two.
                '& input::-webkit-search-cancel-button': { display: 'none' },
              }}
            />
            <Button
              variant="outlined"
              onClick={(e) => setFilterAnchor(e.currentTarget)}
              aria-haspopup="dialog"
              aria-expanded={Boolean(filterAnchor)}
              aria-label={selectedArea === ALL_AREAS ? 'Filter' : 'Filter, 1 active'}
              startIcon={<FilterListIcon />}
              // Matches the view switch beside it: one pill height and border for the whole row.
              sx={{
                textTransform: 'none',
                fontWeight: 600,
                minHeight: TOOLBAR_CONTROL_HEIGHT,
                minWidth: 0,
                flexShrink: 0,
                borderRadius: TOOLBAR_RADIUS,
                px: 2,
                ...(selectedArea !== ALL_AREAS && {
                  borderColor: 'primary.main',
                  bgcolor: (t: Theme) => alpha(t.palette.primary.main, 0.08),
                }),
              }}
            >
              Filter
              {selectedArea !== ALL_AREAS && (
                <Box
                  component="span"
                  aria-hidden
                  sx={{
                    ml: 1,
                    minWidth: 22,
                    height: 22,
                    borderRadius: 11,
                    bgcolor: 'primary.main',
                    color: 'primary.contrastText',
                    fontSize: '0.75rem',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  1
                </Box>
              )}
            </Button>
            <ToggleButtonGroup
              exclusive
              size="small"
              value={rosterView}
              // Pressing the view that is already on reports null; ignore it so one view is always on.
              onChange={(_, next: 'carousel' | 'grid' | null) => next && setRosterView(next)}
              aria-label="Lawyer view"
              sx={{
                flexShrink: 0,
                height: TOOLBAR_CONTROL_HEIGHT,
                bgcolor: 'background.paper',
                border: '1px solid',
                borderColor: 'divider',
                borderRadius: TOOLBAR_RADIUS,
                // Square inner buttons clipped by the group's corners: a segmented control, not two pills.
                overflow: 'hidden',
                '& .MuiToggleButton-root': {
                  textTransform: 'none',
                  fontWeight: 600,
                  minWidth: 44,
                  px: { xs: 1.25, sm: 2 },
                  gap: 0.75,
                  border: 0,
                  borderRadius: 0,
                  '&.Mui-selected, &.Mui-selected:hover': { bgcolor: 'brand.sidebar', color: 'brand.onDark' },
                },
              }}
            >
              <ToggleButton value="grid" aria-label="Grid view">
                <GridViewOutlinedIcon fontSize="small" />
                <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>Grid</Box>
              </ToggleButton>
              <ToggleButton value="carousel" aria-label="Carousel view">
                <ViewCarouselOutlinedIcon fontSize="small" />
                <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>Carousel</Box>
              </ToggleButton>
            </ToggleButtonGroup>
          </Box>
        </Box>

        {selectedArea !== ALL_AREAS && (
          <Box data-testid="active-filters" sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1, mt: -1.5, mb: 2 }}>
            {/* Not MUI's Chip onDelete: that × is an unlabelled icon, not a button a screen reader
                or a test can find by name. */}
            <Box
              sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.5,
                height: 34,
                pl: 1.75,
                pr: 0.5,
                borderRadius: TOOLBAR_RADIUS,
                border: '1px solid',
                borderColor: 'divider',
                bgcolor: 'background.paper',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              {selectedArea}
              <IconButton size="small" aria-label={`Remove ${selectedArea} filter`} onClick={() => setSelectedArea(ALL_AREAS)}>
                <CloseIcon sx={{ fontSize: '0.95rem' }} />
              </IconButton>
            </Box>
            <Button
              size="small"
              onClick={() => {
                setSelectedArea(ALL_AREAS);
                setQuery('');
              }}
              sx={{ textTransform: 'none', fontWeight: 600, minHeight: 34 }}
            >
              Clear all
            </Button>
          </Box>
        )}

        <Popover
          open={Boolean(filterAnchor)}
          anchorEl={filterAnchor}
          onClose={() => setFilterAnchor(null)}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'right' }}
          slotProps={{ paper: { sx: { width: 460, maxWidth: 'calc(100vw - 32px)', borderRadius: 3 } } }}
        >
          <LawyerFilterPanel
            areas={practiceAreas}
            selectedArea={selectedArea}
            onAreaChange={setSelectedArea}
            sort={sortMode}
            onSortChange={setSortMode}
            locationStatus={locationStatus}
            resultCount={rosterCount}
            onReset={resetFilters}
            onDone={() => setFilterAnchor(null)}
          />
        </Popover>
      </Container>

      {/* Lawyer roster. The carousel is its own full-width section rather than a breakout
          from the Container: a `100vw` breakout counts the vertical scrollbar and pushed the
          page into a horizontal scroll. */}
      <Box data-testid="lawyer-roster" sx={{ mb: 3 }}>
        {isLawyersLoading ? (
          <CarouselSkeleton config={carousel} wide={isWideCarousel} reduceMotion={reduceMotion} />
        ) : lawyersError ? (
          <Container maxWidth="lg" sx={DASHBOARD_WIDTH_SX}>
            <Alert severity="error">{lawyersError}</Alert>
          </Container>
        ) : lawyers.length === 0 ? (
          <Container maxWidth="lg" sx={DASHBOARD_WIDTH_SX}>
            <Typography variant="body2" color="textSecondary">No lawyers available right now.</Typography>
          </Container>
        ) : rosterCount === 0 ? (
          <Container maxWidth="lg" sx={DASHBOARD_WIDTH_SX}>
            <Typography role="status" variant="body2" color="text.secondary" sx={{ textAlign: 'center', py: 4 }}>
              No lawyers match your search.
            </Typography>
          </Container>
        ) : showAllGrid ? (
          <Container maxWidth="lg" sx={DASHBOARD_WIDTH_SX}>
            <Box
              role="list"
              aria-label="All lawyers"
              sx={{
                display: 'grid',
                gridTemplateColumns: {
                  xs: 'minmax(0, 1fr)',
                  sm: 'repeat(2, minmax(0, 1fr))',
                  md: 'repeat(3, minmax(0, 1fr))',
                  lg: 'repeat(4, minmax(0, 1fr))',
                  xl: 'repeat(5, minmax(0, 1fr))',
                },
                gap: 2.5,
              }}
            >
              {pageLawyers.map((lawyer) => (
                // The grid stretches each row's cards to one height; a fixed minimum only added
                // empty space above the buttons.
                <Box role="listitem" key={lawyer.id} sx={{ minWidth: 0 }}>
                  <LawyerCard
                    lawyer={lawyer}
                    inGrid
                    stacked={!isWideCarousel}
                    roomActive={!!activeLawyerRooms[lawyer.id]}
                    onJoin={setPreviewLawyer}
                    onBook={bookLawyer}
                  />
                </Box>
              ))}
            </Box>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: { xs: 'center', sm: 'space-between' }, flexWrap: 'wrap', gap: 1.5, mt: 3 }}>
              <Typography
                variant="body2"
                color="text.secondary"
                role="status"
                data-testid="roster-range"
                // The accent face of the "Choose your counsel" label; it is monospaced, so the line
                // keeps its width as the page changes.
                sx={{ fontFamily: (t: Theme) => t.typography.overline.fontFamily, fontSize: '0.75rem', letterSpacing: '0.02em' }}
              >
                Showing{' '}
                <Box component="span" sx={{ color: 'text.primary', fontWeight: 500 }}>
                  {pageStart + 1}–{pageStart + pageLawyers.length}
                </Box>{' '}
                of {rosterCount}
              </Typography>
              <Pager page={currentPage} pageCount={pageCount} onChange={setRosterPage} ellipsis size="large" />
            </Box>
          </Container>
        ) : (
          <>
            <Box sx={{ position: 'relative' }}>
              {isWideCarousel && rosterCount > 1 && (
                <>
                  <IconButton
                    aria-label="Previous lawyer"
                    onClick={() => advanceCard(-1)}
                    sx={{ ...arrowSx, position: 'absolute', zIndex: 200, left: 24, top: 16 + carousel.height / 2 - 22 }}
                  >
                    <ChevronLeftIcon />
                  </IconButton>
                  <IconButton
                    aria-label="Next lawyer"
                    onClick={() => advanceCard(1)}
                    sx={{ ...arrowSx, position: 'absolute', zIndex: 200, right: 24, top: 16 + carousel.height / 2 - 22 }}
                  >
                    <ChevronRightIcon />
                  </IconButton>
                </>
              )}
              <Box
                role="region"
                aria-roledescription="carousel"
                aria-label="Lawyers"
                onTouchStart={handleCarouselTouchStart}
                onTouchEnd={handleCarouselTouchEnd}
                sx={{ ...carouselStageSx(carousel, isWideCarousel), touchAction: 'pan-y' }}
              >
                {filteredLawyers.map((lawyer, i) => {
                  // Shortest signed circular distance from the focused card; pure state and
                  // transform, so wraparound always reaches the first and last card.
                  let offset = i - currentCard;
                  offset = ((offset % rosterCount) + rosterCount) % rosterCount;
                  if (offset > rosterCount / 2) offset -= rosterCount;
                  if (Math.abs(offset) > carousel.range + MOUNTED_BEYOND_RANGE) return null;
                  return (
                    <CarouselSlide
                      key={lawyer.id}
                      lawyer={lawyer}
                      index={i}
                      offset={offset}
                      config={carousel}
                      reduceMotion={reduceMotion}
                      stacked={!isWideCarousel}
                      roomActive={!!activeLawyerRooms[lawyer.id]}
                      onJoin={setPreviewLawyer}
                      onBook={bookLawyer}
                      onFocus={jumpToCard}
                    />
                  );
                })}
              </Box>
            </Box>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1.25, mt: 0.5 }}>
              {!isWideCarousel && rosterCount > 1 && (
                <IconButton aria-label="Previous lawyer" onClick={() => advanceCard(-1)} sx={arrowSx}>
                  <ChevronLeftIcon />
                </IconButton>
              )}
              <RingIndicator count={rosterCount} index={currentCard} onSelect={jumpToCard} reduceMotion={reduceMotion} />
              {!isWideCarousel && rosterCount > 1 && (
                <IconButton aria-label="Next lawyer" onClick={() => advanceCard(1)} sx={arrowSx}>
                  <ChevronRightIcon />
                </IconButton>
              )}
            </Box>
            <Box component="span" aria-live="polite" sx={VISUALLY_HIDDEN}>
              Lawyer {currentCard + 1} of {rosterCount}
            </Box>
          </>
        )}
        {!isLawyersLoading && !lawyersError && lawyers.length < lawyersTotal && (
          <Box sx={{ display: 'flex', justifyContent: 'center', mt: 2 }}>
            <Button variant="outlined" onClick={loadMoreLawyers} disabled={loadingMore} sx={{ textTransform: 'none' }}>
              Load more lawyers
            </Button>
          </Box>
        )}
      </Box>

      <Container maxWidth="lg" sx={{ pb: 4, ...DASHBOARD_WIDTH_SX }}>
        {/* Section: My Consultations */}
        <Box data-testid="my-consultations-strip">
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1.5, mb: 2 }}>
            <Typography
              component="h2"
              variant="overline"
              sx={embedded ? [embedSectionSx, { m: 0 }] : { color: 'primary.main', fontSize: '0.8rem', lineHeight: 1.6, borderLeft: '3px solid', borderColor: 'brand.gold', pl: 1 }}
            >
              My Consultations
            </Typography>
            <Button onClick={() => navigate('/consultations')} sx={{ textTransform: 'none', fontWeight: 600, flexShrink: 0 }}>
              See all →
            </Button>
          </Box>
          {/* Preview upcoming sessions only — completed and cancelled ones belong on the
              Bookings page's "Past rooms" section, not this "what's next" strip. Same hook
              the ribbon above already uses, so both read one source. */}
          {(() => {
            const upcoming = myConsultations.filter(c => c.status !== 'completed' && c.status !== 'cancelled');
            const shown = upcoming.slice(0, DASHBOARD_CONSULTATIONS);
            const hidden = upcoming.length - shown.length;
            return (
              // Wraps instead of scrolling sideways. The strip used to be a permanent
              // horizontal scroller, so the dashboard carried a scrollbar even with one
              // card in it; anything past what fits here is reached through the
              // Consultations page rather than by dragging this row.
              <Box sx={{
                display: 'grid',
                // Tracks stop growing at 370px and sit at the start. With 1fr columns two cards on
                // a wide screen stretched to ~600px each and read as long, empty slabs. The 330px
                // floor keeps the time and channel cells side by side.
                gridTemplateColumns: { xs: '1fr', sm: 'repeat(auto-fill, minmax(330px, 370px))' },
                justifyContent: 'start',
                gap: 2,
              }}>
                {shown.map(cons => (
                  <ConsultationCard key={cons.id} consultation={cons} onChanged={refetchConsultations} />
                ))}
                {/* Only when there is genuinely a remainder. With an empty list the tile
                    was inviting you to "See all consultations" with nothing behind it. */}
                {hidden > 0 && (
                  <ButtonBase
                    onClick={() => navigate('/consultations')}
                    sx={embedded ? { py: 1.5, justifyContent: 'flex-start' } : {
                      p: 2,
                      minHeight: 140,
                      border: '2px dashed',
                      borderColor: 'divider',
                      borderRadius: 1,
                      textAlign: 'center',
                    }}
                  >
                    <Typography variant="body2" color="textSecondary">
                      {`${hidden} more consultation${hidden === 1 ? '' : 's'} →`}
                    </Typography>
                  </ButtonBase>
                )}
              </Box>
            );
          })()}
        </Box>

        {/* Preview dialog for joining available lawyer rooms */}
        {previewLawyer && (
          <JoinSessionPreview
            open={!!previewLawyer}
            room={String(previewLawyer.id)}
            counterpartName={previewLawyer.name}
            onClose={() => setPreviewLawyer(null)}
          />
        )}
        {sheet.element}
      </Container>
    </Box>
  );
}

export default CHome;
