import { render, screen, waitFor, within, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';

import CHome from '../../components/Client/Home';
import AppTopBar from '../../components/Client/AppTopBar';
import api from '../../components/Utils/apiClient';
import { embedTheme, lightTheme } from '../../theme';

// LawyerCard renders under MUI's theme; no custom palette extension is needed
// here (unlike Stage 3 Phase B's earlier practice-area-accent attempt), but
// keep the real theme so styling doesn't diverge from production.
//
// AppTopBar now lives in a persistent layout route (ClientLayout, Routes.tsx)
// rather than being self-rendered by CHome — render them together to match.
const renderHome = () =>
  render(
    <ThemeProvider theme={lightTheme}>
      <MemoryRouter>
        <AppTopBar activeTab="home" />
        <CHome />
      </MemoryRouter>
    </ThemeProvider>
  );

const mockNavigate = jest.fn();

// Counts card renders: each LawyerCard renders exactly one Avatar. The top bar's account avatar
// is left out: its name loads asynchronously and landed inside a counted window on CI, failing
// the "nothing new" test with a count of 1.
let mockAvatarRenders = 0;
jest.mock('@mui/material', () => {
  const actual = jest.requireActual('@mui/material');
  const React = jest.requireActual('react');
  return {
    ...actual,
    Avatar: (props: Record<string, unknown>) => {
      if (props['data-testid'] !== 'user-avatar') mockAvatarRenders += 1;
      return React.createElement(actual.Avatar, props);
    },
  };
});

jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// config/api.ts reads import.meta.env (Vite-only syntax) at module scope, which
// ts-jest can't transform. Home.tsx now transitively imports it via BookingModal
// (for PAYWALL_SERVER_URL) — mock it so the real file (and its import.meta) never loads.
// STUN_ICE_SERVERS/PEER_CONFIG are here because AppTopBar transitively imports
// Utils/iceServers.ts, which spreads STUN_ICE_SERVERS at module scope — an empty
// list is fine since these tests never open a peer connection.
jest.mock('../../config/api', () => ({
  PAYWALL_SERVER_URL: 'http://localhost:8084',
  STUN_ICE_SERVERS: [],
  PEER_CONFIG: { config: { iceCandidatePoolSize: 0 } },
}));

// AppCalendar pulls in @event-calendar/core, a Svelte-based ESM package Jest can't
// parse (same pre-existing issue AppCalendar.test.tsx works around). These tests
// don't exercise BookingModal's calendar, so a lightweight stub is enough.
jest.mock('../../components/Calendar/AppCalendar', () => ({
  __esModule: true,
  default: () => null,
}));

// JoinSessionPreview transitively imports DeviceSettingsDialog, which pulls in
// @sapphi-red/web-noise-suppressor (references AudioWorkletNode, unavailable in
// jsdom). These tests don't exercise the join-preview dialog.
jest.mock('../../components/Video/JoinSessionPreview', () => ({
  __esModule: true,
  default: () => null,
}));

// The dashboard resolves profiles through `fetchMetadata` (cached, user-configured relays)
// rather than opening its own SimplePool, so that is what is mocked for the roster. The
// nostr-tools mock below stays for `useMyConsultations`, which still subscribes directly.
// nip19.decode maps 'npub1<id>' -> 'pk_<id>', and convertToHex mirrors it.
jest.mock('nostr-tools', () => ({
  SimplePool: jest.fn().mockImplementation(() => ({
    // Takes no parameters on purpose: nothing here drives the subscription. The roster now
    // resolves through the cached reader, so this mock only has to exist and be closeable.
    subscribeMany: jest.fn().mockImplementation(() => {
      return { close: jest.fn() };
    }),
    close: jest.fn(),
  })),
  nip19: {
    decode: jest.fn().mockImplementation((npub: string) => ({
      type: 'npub',
      data: npub.replace('npub1', 'pk_'),
    })),
  },
}));

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiErrorCode: jest.fn(() => undefined),
}));

const FIXTURE_LAWYERS = [
  { id: 1, npub: 'npub1sarah', name: 'Sarah Martinez' },
  { id: 2, npub: 'npub1james', name: 'James Chen' },
  { id: 3, npub: 'npub1michelle', name: 'Michelle Williams' },
  { id: 4, npub: 'npub1robert', name: 'Robert Johnson' },
];

// Lets a test hold the relay's profile batch back, as a slow relay does, and release it later.
let mockMetadataGate: Promise<void> = Promise.resolve();

jest.mock('../../components/Utils/NostrUtilsGlobal', () => ({
  DEFAULT_RELAYS: [],
  // Pure string helper, so the real one: Home.tsx runs every roster bio through it, and a mock
  // missing it crashed the roster render (and every test that waits on it) with "not a function".
  sanitizeBio: jest.requireActual('../../components/Utils/NostrUtilsGlobal').sanitizeBio,
  convertToHex: (npub: string) => npub.replace('npub1', 'pk_'),
  // Single lookups (the top bar's own name) resolve nothing; the roster must come through the
  // batch reader, one relay round trip instead of one per lawyer.
  fetchMetadata: () => Promise.resolve(null),
  fetchMetadataMany: async (hexes: string[]) => {
    await mockMetadataGate;
    const found = new Map<string, { display_name: string }>();
    for (const hex of hexes) {
      const match = FIXTURE_LAWYERS.find((l) => l.npub.replace('npub1', 'pk_') === hex);
      // `display_name`, the key both publish paths actually write — the dashboard used to read
      // only `displayName` and so showed a raw npub for every extension-signed profile.
      if (match) found.set(hex, { display_name: match.name });
    }
    return found;
  },
}));

// Not what these tests are about: hand back the seeded vocabulary instead of letting the hook
// hit an API mock that (deliberately) rejects any URL it was not told about.
jest.mock('../../components/Utils/practiceAreas', () => ({
  ...jest.requireActual('../../components/Utils/practiceAreas'),
  usePracticeAreas: () => ({
    areas: jest.requireActual('../../test/practiceAreasFixture').PRACTICE_AREAS_FIXTURE,
    loading: false,
    error: false,
  }),
}));

const mockedApi = api as unknown as { get: jest.Mock };

/** `/db_api/lawyers` answers one page once the Dashboard sends `limit`. */
const lawyerPage = (rows: unknown[], total = rows.length) => ({ data: { items: rows, total, areas: [] } });

const openFilter = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^Filter/ }));
  await screen.findByRole('radiogroup', { name: 'Practice area' });
};

/** A roster longer than one View-all page (12), named through the directory's legal name. */
const manyLawyers = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: 100 + i, npub: `npub1many${i}`, verified_name: `Lawyer ${i + 1}` }));

describe('Client home dashboard', () => {
  beforeEach(() => {
    mockNavigate.mockReset();
    // Home.tsx caches the roster in sessionStorage across mounts — clear it so
    // tests don't leak cached data between each other (jsdom doesn't reset
    // storage between tests within the same file).
    sessionStorage.clear();
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') {
        return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
      }
      if (url === '/db_api/lawyers') {
        return Promise.resolve(lawyerPage(FIXTURE_LAWYERS.map(l => ({ id: l.id, npub: l.npub }))));
      }
      if (url === '/db_api/my_client_bookings') {
        return Promise.resolve({ data: [] });
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });
  });

  it('fetches and displays the user display name', async () => {
    renderHome();

    await waitFor(() => {
      expect(mockedApi.get).toHaveBeenCalledWith('/db_api/user');
    });

    expect(await screen.findByText('Hi, Alice')).toBeInTheDocument();
  });

  it('falls back to a truncated npub when display name is missing', async () => {
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') {
        return Promise.resolve({ data: { user: { npub: 'npub1clientlonglonglong' } } });
      }
      return Promise.resolve({ data: [] });
    });

    renderHome();

    expect(await screen.findByText('Hi, npub1cli')).toBeInTheDocument();
  });

  it('keeps a lawyer\'s legal name when the relay profile arrives with a different name', async () => {
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') {
        return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
      }
      if (url === '/db_api/lawyers') {
        return Promise.resolve(lawyerPage(
          FIXTURE_LAWYERS.map((l) =>
            l.id === 4 ? { id: l.id, npub: l.npub, verified_name: 'Roberto J. Legal' } : { id: l.id, npub: l.npub },
          ),
        ));
      }
      if (url === '/db_api/my_client_bookings') {
        return Promise.resolve({ data: [] });
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });

    renderHome();

    // The relay answers "Robert Johnson" for this lawyer. Another lawyer's relay name landing
    // proves the enrichment finished, so a replaced legal name could not still be on its way.
    const roster = await screen.findByTestId('lawyer-roster');
    expect(await within(roster).findByText('Atty. Sarah Martinez')).toBeInTheDocument();
    expect(within(roster).getByText('Atty. Roberto J. Legal')).toBeInTheDocument();
    expect(within(roster).queryByText('Atty. Robert Johnson')).not.toBeInTheDocument();
  });

  it('falls back to "User" when the display name request fails', async () => {
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') return Promise.reject(new Error('network failure'));
      return Promise.resolve({ data: [] });
    });

    renderHome();

    expect(await screen.findByText('Hi, User')).toBeInTheDocument();
  });

  describe('inside the MoreInLaw app', () => {
    const renderInApp = () =>
      render(
        <ThemeProvider theme={embedTheme}>
          <MemoryRouter initialEntries={['/app/home']}>
            <CHome />
          </MemoryRouter>
        </ThemeProvider>,
      );

    it('titles the page as the phone app does and heads its sections in plain grey, no gold stripe', async () => {
      renderInApp();
      await screen.findByTestId('lawyer-roster');
      expect(screen.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeInTheDocument();
      const counsel = screen.getByRole('heading', { name: 'Choose your counsel' });
      expect(counsel.parentElement).not.toHaveStyle('border-left-width: 3px');
      expect(screen.getByRole('heading', { name: 'My Consultations' })).not.toHaveStyle('border-left-width: 3px');
    });

    it('keeps the website without the app title', async () => {
      renderHome();
      await screen.findByTestId('lawyer-roster');
      expect(screen.queryByRole('heading', { level: 1, name: 'Dashboard' })).not.toBeInTheDocument();
    });
  });

  it('shows the full lawyer roster once Nostr profiles resolve', async () => {
    renderHome();

    const roster = await screen.findByTestId('lawyer-roster');

    expect(await within(roster).findByText('Atty. Sarah Martinez')).toBeInTheDocument();
    expect(within(roster).getByText('Atty. James Chen')).toBeInTheDocument();
    expect(within(roster).getByText('Atty. Michelle Williams')).toBeInTheDocument();
    expect(within(roster).getByText('Atty. Robert Johnson')).toBeInTheDocument();
    expect(screen.getByText((text) => text.includes('4 attorneys'))).toBeInTheDocument();
  });

  it('shows an empty state when no lawyers are returned', async () => {
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
      if (url === '/db_api/lawyers') return Promise.resolve(lawyerPage([]));
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });

    renderHome();

    expect(await screen.findByText('No lawyers available right now.')).toBeInTheDocument();
  });

  it('offers every practice area in the Filter menu, since the backend can filter by specialization', async () => {
    // Practice-area filtering is backed by GET /db_api/lawyers?specialization= against the
    // lawyer_practice_areas table, so no choice is ever disabled.
    renderHome();
    await openFilter();

    expect(screen.getByRole('radio', { name: 'All Attorneys' })).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'Litigation' })).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'Corporate & M&A' })).toBeEnabled();
  });

  it('re-queries the roster by specialization when a practice area is picked', async () => {
    renderHome();
    await openFilter();
    fireEvent.click(screen.getByRole('radio', { name: 'Litigation' }));

    // The slug is mapped through PRACTICE_AREA_LABELS to the label Postgres actually
    // stores, so the request carries 'Litigation', not 'litigation'.
    await waitFor(() => {
      expect(mockedApi.get).toHaveBeenCalledWith('/db_api/lawyers', {
        params: { specialization: 'Litigation', limit: 50, offset: 0 },
      });
    });
  });

  it('shows the upcoming consultation ribbon when a ready consultation exists', async () => {
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') {
        return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
      }
      if (url === '/db_api/lawyers') {
        return Promise.resolve(lawyerPage(FIXTURE_LAWYERS.map(l => ({ id: l.id, npub: l.npub }))));
      }
      if (url === '/db_api/my_client_bookings') {
        const now = Date.now();
        return Promise.resolve({
          data: [{
            id: 1, lawyer_id: 1, lawyer_npub: 'npub1sarah',
            start_time: new Date(now - 2 * 60_000).toISOString(),
            end_time: new Date(now + 40 * 60_000).toISOString(),
            status: 'booked', reason: null, attorney_confirmed: true,
          }],
        });
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });

    renderHome();

    const ribbon = await screen.findByTestId('upcoming-ribbon');
    expect(within(ribbon).getByText('Upcoming video conference')).toBeInTheDocument();
    expect(within(ribbon).getByRole('button', { name: 'Join now' })).toBeInTheDocument();
  });

  // Regression test: the "My Consultations" strip previews what's coming up, not
  // history — a completed booking must not leak into this strip unfiltered. Uses real
  // /db_api/my_client_bookings data (the strip no longer renders any mock/sample rows).
  it('excludes completed and cancelled consultations from the "My Consultations" preview strip', async () => {
    // Real bookings now, not seed data. Times are relative so useMyConsultations'
    // classifier resolves the same way whenever the suite runs; names are the
    // pre-enrichment npub placeholders, since Nostr enrichment is async and this test
    // is about which rows appear, not what they are eventually called.
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') {
        return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
      }
      if (url === '/db_api/lawyers') {
        return Promise.resolve(lawyerPage(FIXTURE_LAWYERS.map(l => ({ id: l.id, npub: l.npub }))));
      }
      if (url === '/db_api/my_client_bookings') {
        return Promise.resolve({
          data: [
            // ready — started a minute ago, still running
            { id: 1, lawyer_id: 11, lawyer_npub: 'npub1alpha00000000000alpha',
              start_time: iso(-60_000), end_time: iso(59 * 60_000),
              status: 'booked', reason: null, attorney_confirmed: true,
              pending_reschedule: null, pending_refund: null },
            // upcoming
            { id: 2, lawyer_id: 12, lawyer_npub: 'npub1bravo00000000000bravo',
              start_time: iso(2 * 3_600_000), end_time: iso(3 * 3_600_000),
              status: 'booked', reason: null, attorney_confirmed: true,
              pending_reschedule: null, pending_refund: null },
            // completed — must NOT reach the strip
            { id: 3, lawyer_id: 13, lawyer_npub: 'npub1delta00000000000delta',
              start_time: iso(-3 * 3_600_000), end_time: iso(-2 * 3_600_000),
              status: 'booked', reason: null, attorney_confirmed: true,
              pending_reschedule: null, pending_refund: null },
            // cancelled — must NOT reach the strip either, regardless of timing
            { id: 4, lawyer_id: 14, lawyer_npub: 'npub1cancelcancelcancelcancel',
              start_time: iso(2 * 3_600_000), end_time: iso(3 * 3_600_000),
              status: 'cancelled', reason: null, attorney_confirmed: true,
              pending_reschedule: null, pending_refund: null },
          ],
        });
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });

    renderHome();

    const strip = await screen.findByTestId('my-consultations-strip');
    await waitFor(() => {
      expect(within(strip).getByText('npub1alp…alpha')).toBeInTheDocument();
    });
    expect(within(strip).getByText('npub1bra…bravo')).toBeInTheDocument();
    expect(within(strip).queryByText('npub1del…delta')).not.toBeInTheDocument();
    expect(within(strip).queryByText('npub1can…ancel')).not.toBeInTheDocument();
  });

  // The strip used to be a permanent horizontal scroller, so the dashboard carried a
  // scrollbar however few consultations there were. It now previews a fixed number and
  // hands the rest to the Consultations page.
  it('caps the preview strip and offers the remainder as a link to the Consultations page', async () => {
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    const npubs = ['alpha', 'bravo', 'charl', 'delta', 'echoo'];
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') {
        return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
      }
      if (url === '/db_api/lawyers') {
        return Promise.resolve(lawyerPage(FIXTURE_LAWYERS.map(l => ({ id: l.id, npub: l.npub }))));
      }
      if (url === '/db_api/my_client_bookings') {
        // Five upcoming, each an hour further out than the last.
        return Promise.resolve({
          data: npubs.map((tag, i) => ({
            id: 100 + i,
            lawyer_id: 20 + i,
            lawyer_npub: `npub1${tag}00000000000${tag}`,
            start_time: iso((i + 2) * 3_600_000),
            end_time: iso((i + 3) * 3_600_000),
            status: 'booked',
            reason: null,
            attorney_confirmed: true,
          })),
        });
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });

    renderHome();

    const strip = await screen.findByTestId('my-consultations-strip');
    await waitFor(() => {
      expect(within(strip).getByText('npub1alp…alpha')).toBeInTheDocument();
    });
    // Three shown, the last two deferred.
    expect(within(strip).getByText('npub1bra…bravo')).toBeInTheDocument();
    expect(within(strip).getByText('npub1cha…charl')).toBeInTheDocument();
    expect(within(strip).queryByText('npub1del…delta')).not.toBeInTheDocument();
    expect(within(strip).queryByText('npub1ech…echoo')).not.toBeInTheDocument();

    fireEvent.click(within(strip).getByText('2 more consultations →'));
    expect(mockNavigate).toHaveBeenCalledWith('/consultations');
  });

  describe('browsing the roster', () => {
    it('loads the roster 50 lawyers at a time and fetches the next 50 on Load more', async () => {
      mockedApi.get.mockImplementation((url: string, cfg?: { params?: { offset?: number } }) => {
        if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        if (url === '/db_api/lawyers') {
          const offset = cfg?.params?.offset ?? 0;
          return Promise.resolve(lawyerPage(manyLawyers(60).slice(offset, offset + 50), 60));
        }
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });
      renderHome();
      expect(await screen.findByText('50 of 60 attorneys')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Load more lawyers' }));
      await waitFor(() =>
        expect(mockedApi.get).toHaveBeenCalledWith('/db_api/lawyers', { params: { limit: 50, offset: 50 } }),
      );
      expect(await screen.findByText('60 attorneys')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Load more lawyers' })).not.toBeInTheDocument();
    });

    it('asks the server for a name the loaded pages may not hold', async () => {
      renderHome();
      await screen.findByTestId('lawyer-roster');
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search lawyers' }), { target: { value: 'james' } });
      await waitFor(() =>
        expect(mockedApi.get).toHaveBeenCalledWith('/db_api/lawyers', { params: { limit: 50, offset: 0, q: 'james' } }),
      );
    });

    it('narrows the roster to lawyers whose name matches the search', async () => {
      renderHome();
      const roster = await screen.findByTestId('lawyer-roster');
      await within(roster).findByText('Atty. Sarah Martinez');

      fireEvent.change(screen.getByRole('searchbox', { name: 'Search lawyers' }), { target: { value: 'james' } });

      expect(within(roster).getByText('Atty. James Chen')).toBeInTheDocument();
      expect(within(roster).queryByText('Atty. Sarah Martinez')).not.toBeInTheDocument();
      expect(screen.getByText((text) => text.includes('1 of 4 attorneys'))).toBeInTheDocument();
    });

    it('clears the search with its clear button', async () => {
      renderHome();
      const roster = await screen.findByTestId('lawyer-roster');
      await within(roster).findByText('Atty. Sarah Martinez');
      expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();

      const box = screen.getByRole('searchbox', { name: 'Search lawyers' });
      fireEvent.change(box, { target: { value: 'james' } });
      expect(within(roster).queryByText('Atty. Sarah Martinez')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

      expect(box).toHaveValue('');
      expect(within(roster).getByText('Atty. Sarah Martinez')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
    });

    // Picks Litigation in the Filter menu and closes it, the way a client does. The two tests that
    // use it get a longer timeout: opening the popover takes ~1.4s alone and passed the default
    // 5s only when the whole suite was not running in parallel.
    const POPOVER_TEST_TIMEOUT_MS = 15_000;
    const pickLitigation = async () => {
      await openFilter();
      fireEvent.click(screen.getByRole('radio', { name: 'Litigation' }));
      fireEvent.click(screen.getByRole('button', { name: /^Show \d+ lawyers?$/ }));
    };

    it('shows a picked practice area as a count on Filter and a chip that removes it', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');
      expect(screen.queryByTestId('active-filters')).not.toBeInTheDocument();

      await pickLitigation();

      expect(await screen.findByRole('button', { name: 'Filter, 1 active' })).toBeInTheDocument();
      expect(within(screen.getByTestId('active-filters')).getByText('Litigation')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Remove Litigation filter' }));

      expect(screen.queryByTestId('active-filters')).not.toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Filter' })).toBeInTheDocument();
      await waitFor(() => {
        expect(mockedApi.get).toHaveBeenLastCalledWith('/db_api/lawyers', { params: { limit: 50, offset: 0 } });
      });
    }, POPOVER_TEST_TIMEOUT_MS);

    it('Clear all removes the practice area and the search together', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');
      await pickLitigation();
      const box = screen.getByRole('searchbox', { name: 'Search lawyers' });
      fireEvent.change(box, { target: { value: 'james' } });

      fireEvent.click(await screen.findByRole('button', { name: 'Clear all' }));

      expect(box).toHaveValue('');
      expect(screen.queryByTestId('active-filters')).not.toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Filter' })).toBeInTheDocument();
    }, POPOVER_TEST_TIMEOUT_MS);

    it('says so when the search matches nobody', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');

      fireEvent.change(screen.getByRole('searchbox', { name: 'Search lawyers' }), { target: { value: 'zzz' } });

      expect(screen.getByText('No lawyers match your search.')).toBeInTheDocument();
    });

    // The carousel ignores a move for a second after the last one, so tests that step
    // repeatedly drive the clock by hand. Installed after the roster loads: the spy would
    // otherwise freeze Date.now under the waiting helpers too.
    const useFakeClock = () => {
      let now = 10_000;
      const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      return { tick: (ms: number) => { now += ms; }, restore: () => spy.mockRestore() };
    };

    it('announces the carousel position and moves it with the arrows', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');
      const clock = useFakeClock();
      try {
        expect(screen.getByText('Lawyer 1 of 4')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Next lawyer' }));
        expect(screen.getByText('Lawyer 2 of 4')).toBeInTheDocument();
        clock.tick(1100);
        fireEvent.click(screen.getByRole('button', { name: 'Previous lawyer' }));
        clock.tick(1100);
        fireEvent.click(screen.getByRole('button', { name: 'Previous lawyer' }));
        // Wraps round to the last lawyer rather than stopping at the first.
        expect(screen.getByText('Lawyer 4 of 4')).toBeInTheDocument();
      } finally {
        clock.restore();
      }
    });

    it('ignores clicks for a second after a move so the carousel cannot be spammed', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');
      const clock = useFakeClock();
      try {
        const next = screen.getByRole('button', { name: 'Next lawyer' });
        fireEvent.click(next);
        clock.tick(200);
        fireEvent.click(next);
        fireEvent.click(next);
        expect(screen.getByText('Lawyer 2 of 4')).toBeInTheDocument();

        clock.tick(800);
        fireEvent.click(next);
        expect(screen.getByText('Lawyer 3 of 4')).toBeInTheDocument();
      } finally {
        clock.restore();
      }
    });

    it('moves cards with inline transform and opacity so each step is a plain style change', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');

      const slideOf = (name: string) => screen.getByRole('article', { name }).parentElement as HTMLElement;
      const focused = slideOf('Atty. Sarah Martinez');
      expect(focused.style.transform).toContain('translateX(0px)');
      expect(focused.style.willChange).toBe('transform, opacity');

      fireEvent.click(screen.getByRole('button', { name: 'Next lawyer' }));
      expect(focused.style.transform).toMatch(/translateX\(-\d+px\)/);
    });

    it('re-renders only the cards whose focus changed when the carousel moves', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');
      await act(async () => {});

      mockAvatarRenders = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Next lawyer' }));

      // The card losing focus and the one gaining it; the other two keep their render. Every
      // card re-rendering on a step stalls the first frames of the slide, where most of the
      // travel happens.
      expect(mockAvatarRenders).toBe(2);
    });

    it('keeps the focused lawyer when the relay profiles arrive after the user has moved on', async () => {
      let release!: () => void;
      mockMetadataGate = new Promise<void>((resolve) => { release = resolve; });
      try {
        renderHome();
        // Names are still raw npubs here: they come from the profile batch being held back.
        await screen.findByText('Lawyer 1 of 4');
        fireEvent.click(screen.getByRole('button', { name: 'Next lawyer' }));
        expect(screen.getByText('Lawyer 2 of 4')).toBeInTheDocument();

        await act(async () => { release(); });

        expect(screen.getByText('Lawyer 2 of 4')).toBeInTheDocument();
      } finally {
        mockMetadataGate = Promise.resolve();
      }
    });

    it('switches between the carousel and a grid with a control that shows which view is on', async () => {
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Sarah Martinez');

      const carouselView = screen.getByRole('button', { name: 'Carousel view' });
      const gridView = screen.getByRole('button', { name: 'Grid view' });
      expect(carouselView).toHaveAttribute('aria-pressed', 'true');
      expect(gridView).toHaveAttribute('aria-pressed', 'false');
      expect(screen.queryByRole('list', { name: 'All lawyers' })).not.toBeInTheDocument();

      fireEvent.click(gridView);

      expect(screen.getByRole('list', { name: 'All lawyers' })).toBeInTheDocument();
      expect(gridView).toHaveAttribute('aria-pressed', 'true');
      expect(carouselView).toHaveAttribute('aria-pressed', 'false');

      // Pressing the view already on must not switch it off.
      fireEvent.click(gridView);
      expect(screen.getByRole('list', { name: 'All lawyers' })).toBeInTheDocument();
    });

    it('shows 15 lawyers a page on a screen 1536 px or wider', async () => {
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        if (url === '/db_api/lawyers') return Promise.resolve(lawyerPage(manyLawyers(17)));
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });
      const originalMatchMedia = window.matchMedia;
      // A 1920 px wide screen: every `min-width` query up to 1920 holds.
      window.matchMedia = jest.fn().mockImplementation((query: string) => {
        const min = /min-width:\s*(\d+)px/.exec(query);
        return {
          matches: !!min && Number(min[1]) <= 1920,
          media: query,
          onchange: null,
          addListener: jest.fn(),
          removeListener: jest.fn(),
          addEventListener: jest.fn(),
          removeEventListener: jest.fn(),
          dispatchEvent: jest.fn(),
        };
      });
      try {
        renderHome();
        await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Lawyer 1');

        fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));

        const grid = screen.getByRole('list', { name: 'All lawyers' });
        expect(within(grid).getAllByRole('listitem')).toHaveLength(15);
        expect(screen.getByTestId('roster-range')).toHaveTextContent('Showing 1–15 of 17');
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it('shows every lawyer in pages of 12 in the grid view, and goes back to the carousel', async () => {
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        if (url === '/db_api/lawyers') return Promise.resolve(lawyerPage(manyLawyers(14)));
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Lawyer 1');

      fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));

      const grid = screen.getByRole('list', { name: 'All lawyers' });
      expect(within(grid).getAllByRole('listitem')).toHaveLength(12);
      expect(screen.getByTestId('roster-range')).toHaveTextContent('Showing 1–12 of 14');
      expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
      expect(within(grid).getAllByRole('listitem')).toHaveLength(2);
      expect(within(grid).getByText('Atty. Lawyer 14')).toBeInTheDocument();
      expect(screen.getByTestId('roster-range')).toHaveTextContent('Showing 13–14 of 14');
      expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: 'Carousel view' }));
      expect(screen.queryByRole('list', { name: 'All lawyers' })).not.toBeInTheDocument();
      expect(screen.getByText('Lawyer 1 of 14')).toBeInTheDocument();
    });

    it('starts the grid again from page 1 when the search changes', async () => {
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        if (url === '/db_api/lawyers') return Promise.resolve(lawyerPage(manyLawyers(14)));
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Lawyer 1');

      fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
      expect(screen.getByTestId('roster-range')).toHaveTextContent('Showing 13–14 of 14');

      // "Lawyer 1" also matches Lawyer 10–14: six results, one page.
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search lawyers' }), { target: { value: 'Lawyer 1' } });
      expect(screen.getByTestId('roster-range')).toHaveTextContent('Showing 1–6 of 6');
    });
  });

  it('ends the page where its content ends instead of stretching to the window height', async () => {
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
      if (url === '/db_api/lawyers') return Promise.resolve(lawyerPage([]));
      if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });
    renderHome();

    const page = await screen.findByTestId('client-dashboard');
    // A client with no bookings saw a screenful of empty space under "My Consultations".
    expect(getComputedStyle(page).minHeight).not.toBe('100vh');
    expect(getComputedStyle(screen.getByTestId('my-consultations-strip').parentElement as HTMLElement).flexGrow).not.toBe('1');
  });

  // `width: 1` in MUI's `sx` is 100%, not 1px: the screen-reader-only lines were as tall as the
  // window, clipped out of sight but still stretching the page with a screenful of blank scroll.
  it('keeps the screen-reader-only carousel position line one pixel tall', async () => {
    renderHome();

    const line = await screen.findByText(/^Lawyer 1 of 4$/);
    expect(getComputedStyle(line).height).toBe('1px');
    expect(getComputedStyle(line).width).toBe('1px');
  });

  describe('roster loading skeleton', () => {
    const holdLawyersPending = () =>
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        if (url === '/db_api/lawyers') return new Promise(() => {});
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

    /** Runs `body` with `matchMedia` answering from `matches`, restoring it afterwards. */
    const withMedia = async (matches: (query: string) => boolean, body: () => Promise<void>) => {
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = jest.fn().mockImplementation((query: string) => ({
        matches: matches(query),
        media: query,
        onchange: null,
        addListener: jest.fn(),
        removeListener: jest.fn(),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      }));
      try {
        await body();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    };

    it('shows a carousel-shaped skeleton while lawyers load on a phone', async () => {
      holdLawyersPending();
      renderHome();

      const skeleton = await screen.findByTestId('roster-skeleton');
      expect(skeleton).toHaveAttribute('aria-busy', 'true');
      expect(within(skeleton).getAllByTestId('skeleton-card')).toHaveLength(3);
      const status = screen.getByRole('status', { name: 'Loading lawyers…' });
      expect(getComputedStyle(status).height).toBe('1px');
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    });

    it('shows five skeleton cards and the indicator placeholder on a wide screen', async () => {
      holdLawyersPending();
      await withMedia(
        (query) => {
          const min = /min-width:\s*(\d+)px/.exec(query);
          return !!min && Number(min[1]) <= 1920;
        },
        async () => {
          renderHome();

          const skeleton = await screen.findByTestId('roster-skeleton');
          expect(within(skeleton).getAllByTestId('skeleton-card')).toHaveLength(5);
          expect(within(skeleton).getByTestId('skeleton-indicator')).toBeInTheDocument();
        }
      );
    });

    it('swaps the skeleton for the carousel once the lawyers arrive', async () => {
      renderHome();

      const roster = await screen.findByTestId('lawyer-roster');
      await within(roster).findByText('Atty. Sarah Martinez');
      expect(screen.queryByTestId('roster-skeleton')).not.toBeInTheDocument();
    });

    it('does not animate the skeleton when reduced motion is requested', async () => {
      holdLawyersPending();
      await withMedia(
        (query) => query.includes('prefers-reduced-motion'),
        async () => {
          renderHome();

          const skeleton = await screen.findByTestId('roster-skeleton');
          expect(skeleton.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
          expect(skeleton.querySelector('.MuiSkeleton-wave')).toBeNull();
        }
      );
    });
  });

  describe('carousel mounts only nearby cards', () => {
    const serveLawyers = (count: number) =>
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        if (url === '/db_api/lawyers') return Promise.resolve(lawyerPage(manyLawyers(count)));
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });
    const mounted = (n: number) => screen.queryByLabelText(`Atty. Lawyer ${n}`) !== null;

    it('mounts only the cards next to the focused lawyer', async () => {
      serveLawyers(30);
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Lawyer 1');

      // Two each way on a phone: the visible neighbour, and the one waiting behind it.
      expect([29, 30, 1, 2, 3].every(mounted)).toBe(true);
      expect(mounted(10)).toBe(false);
      expect(screen.getAllByRole('article', { hidden: true })).toHaveLength(5);
    });

    it('brings the next card in as the carousel moves', async () => {
      serveLawyers(30);
      renderHome();
      await within(await screen.findByTestId('lawyer-roster')).findByText('Atty. Lawyer 1');

      fireEvent.click(screen.getByRole('button', { name: 'Next lawyer' }));

      expect(mounted(4)).toBe(true);
      expect(mounted(29)).toBe(false);
      expect(screen.getByText('Lawyer 2 of 30')).toBeInTheDocument();
    });
  });

  describe('roster session cache', () => {
    it('keeps a cached lawyer\'s photo while the roster refreshes', async () => {
      sessionStorage.setItem(
        'clientDashboardLawyers',
        JSON.stringify([{ id: '9', npub: 'npub1cachedz', name: 'Cached Attorney', legalName: 'Cached Attorney', image: 'https://img.example/cached.png' }])
      );
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        if (url === '/db_api/lawyers') return Promise.resolve(lawyerPage([{ id: 9, npub: 'npub1cachedz', verified_name: 'Cached Attorney' }]));
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });
      renderHome();
      await waitFor(() => expect(mockedApi.get).toHaveBeenCalledWith('/db_api/lawyers', expect.anything()));
      await act(async () => {});

      const photo = screen.getByLabelText('Atty. Cached Attorney').querySelector('img');
      expect(photo).toHaveAttribute('src', 'https://img.example/cached.png');
    });

    it('does not re-render the cards when a refresh brings nothing new', async () => {
      const cached = [1, 2, 3].map((n) => ({ id: String(n), npub: `npub1same${n}`, name: `Same ${n}`, legalName: `Same ${n}`, image: '' }));
      sessionStorage.setItem('clientDashboardLawyers', JSON.stringify(cached));
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      mockedApi.get.mockImplementation((url: string) => {
        // Held with the roster so the top bar's own name load lands inside the counted window, as
        // it does on a loaded CI runner.
        if (url === '/db_api/user') {
          return held.then(() => ({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } }));
        }
        if (url === '/db_api/lawyers') {
          return held.then(() => lawyerPage(cached.map((l) => ({ id: Number(l.id), npub: l.npub, verified_name: l.legalName }))));
        }
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });
      renderHome();
      await screen.findByLabelText('Atty. Same 1');
      await act(async () => {});

      mockAvatarRenders = 0;
      await act(async () => { release(); });

      // Same lawyers as the cache already shows: swapping in equal-looking new objects would
      // rebuild every card while the tab highlight is still sliding.
      expect(mockAvatarRenders).toBe(0);
    });

    it('renders instantly from the session cache, skipping the loading state', async () => {
      sessionStorage.setItem(
        'clientDashboardLawyers',
        JSON.stringify([{ id: '9', name: 'Cached Attorney', image: '' }])
      );
      // Hold the background refresh pending so the cached render is observable
      // instead of racing past it (jsdom resolves mocked promises near-instantly).
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') {
          return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        }
        if (url === '/db_api/lawyers') return new Promise(() => {});
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

      renderHome();

      // The cached roster should appear immediately — no skeleton and no loading status.
      expect(screen.queryByTestId('roster-skeleton')).not.toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Loading lawyers…' })).not.toBeInTheDocument();
      const roster = await screen.findByTestId('lawyer-roster');
      expect(within(roster).getByText('Atty. Cached Attorney')).toBeInTheDocument();
    });

    // Regression test: JSON.stringify(Infinity) === "null". Lawyers without a
    // geohash get distance: Infinity during the live sort; if that ever leaked
    // into the cache unsanitized, reloading (e.g. logout -> login) would read
    // back distance: null and crash `.toFixed()` on render.
    it('does not crash when a cached lawyer has a null distance', async () => {
      sessionStorage.setItem(
        'clientDashboardLawyers',
        JSON.stringify([{ id: '9', name: 'No Geohash Attorney', image: '', distance: null }])
      );
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/db_api/user') {
          return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        }
        if (url === '/db_api/lawyers') return new Promise(() => {});
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

      renderHome();

      const roster = await screen.findByTestId('lawyer-roster');
      expect(within(roster).getByText('Atty. No Geohash Attorney')).toBeInTheDocument();
      expect(within(roster).queryByText(/km away/)).not.toBeInTheDocument();
    });

    it('persists the roster to sessionStorage once fetched', async () => {
      renderHome();

      const roster = await screen.findByTestId('lawyer-roster');
      await within(roster).findByText('Atty. Sarah Martinez');

      const cached = JSON.parse(sessionStorage.getItem('clientDashboardLawyers') ?? '[]');
      expect(cached.some((l: { name: string }) => l.name === 'Sarah Martinez')).toBe(true);
    });

    it('does not cache the still-filtered roster when "All" is clicked before the refetch resolves (P12 regression)', async () => {
      let allFetchCount = 0;
      mockedApi.get.mockImplementation((url: string, config?: { params?: { specialization?: string } }) => {
        if (url === '/db_api/user') {
          return Promise.resolve({ data: { user: { npub: 'npub1client', display_name: 'Alice' } } });
        }
        if (url === '/db_api/lawyers') {
          if (config?.params?.specialization === 'Litigation') {
            return Promise.resolve({ data: FIXTURE_LAWYERS.slice(0, 2).map(l => ({ id: l.id, npub: l.npub })) });
          }
          allFetchCount += 1;
          if (allFetchCount === 1) {
            return Promise.resolve(lawyerPage(FIXTURE_LAWYERS.map(l => ({ id: l.id, npub: l.npub }))));
          }
          // The unfiltered refetch triggered by clicking "All Attorneys" again -- held
          // pending so the race window is observable instead of racing past it.
          return new Promise(() => {});
        }
        if (url === '/db_api/my_client_bookings') return Promise.resolve({ data: [] });
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

      renderHome();

      const roster = await screen.findByTestId('lawyer-roster');
      await within(roster).findByText('Atty. Sarah Martinez');

      await openFilter();
      fireEvent.click(screen.getByRole('radio', { name: 'Litigation' }));
      await waitFor(() => {
        expect(within(roster).queryByText('Atty. Robert Johnson')).not.toBeInTheDocument();
      });

      // Choosing "All" flips selectedArea on this same render while `lawyers` still holds
      // the 2-lawyer filtered list from just above -- fireEvent flushes synchronous effects
      // via act() before returning, which is exactly the window the bug lived in, so the
      // assertion below reads sessionStorage without awaiting anything first.
      fireEvent.click(screen.getByRole('radio', { name: 'All Attorneys' }));

      const cached = JSON.parse(sessionStorage.getItem('clientDashboardLawyers') ?? '[]');
      expect(cached).toHaveLength(4);
    });
  });
});
