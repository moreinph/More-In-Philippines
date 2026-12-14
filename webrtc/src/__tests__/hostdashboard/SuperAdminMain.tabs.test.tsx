import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import api from '../../components/Utils/apiClient';
import SuperAdminMain from '../../components/SuperAdmin/SuperAdminMain';
import { useTabPermissionState } from '../../components/States/TabPermissionStates';
import { setActiveAuthContext } from '../../components/Utils/AuthContext';
import { useThemeState } from '../../components/States/ThemeState';
import { useUnreadTitleCount } from '../../components/Chat/unreadTitle';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn() },
  extractApiError: jest.fn(() => 'error'),
}));

// Every tab pane is a heavy real component tree -- stub them so this test exercises only the
// sidebar/pane gating logic, not the panes themselves. `__esModule: true` + explicit `default`
// matters here: this repo's tsconfig has esModuleInterop off, so a bare `() => <div/>` factory
// (no `.default`) leaves the real `import X from '...'` resolving to `undefined`.
jest.mock('../../components/SuperAdmin/LawyerOnboarding/PendingLawyersList', () => ({
  __esModule: true,
  default: () => <div>Lawyer Onboarding pane</div>,
}));
jest.mock('../../components/Admin/Calendar/AdminCalendar', () => ({
  __esModule: true,
  default: () => <div>Schedule pane</div>,
}));
jest.mock('../../components/SuperAdmin/Accounts/AccountsPage', () => ({
  __esModule: true,
  default: () => <div>Accounts pane</div>,
}));
// The bell polls the notifications API, whose calls would consume this file's mocked responses.
jest.mock('../../components/SuperAdmin/HostNotificationBell', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../components/SuperAdmin/ServerLogs/ServerLogsPage', () => ({
  __esModule: true,
  default: () => <div>Logs pane</div>,
}));
jest.mock('../../components/SuperAdmin/TabPermissions/TabPermissionsEditor', () => ({
  __esModule: true,
  default: () => <div>Tab Permissions pane</div>,
}));
jest.mock('../../components/SuperAdmin/Updates/UpdatesPage', () => ({
  __esModule: true,
  default: () => <div>Updates pane</div>,
}));
jest.mock('../../components/ProfileSettings/components/ProfileBadge', () => ({
  __esModule: true,
  default: () => <div>Badge pane</div>,
}));

const mockedApi = api as unknown as { get: jest.Mock };

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <LocationDisplay />
      <Routes>
        <Route path="/host/*" element={<SuperAdminMain />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('SuperAdminMain tab gating', () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    useTabPermissionState.getState().reset();
    setActiveAuthContext('paralegal');
  });

  it('shows a loading state before the matrix resolves, with no denial and no navigation', async () => {
    // A deferred promise, not a permanently-unsettled one: the store's single-flight `inflight`
    // guard is module-scope state that outlives this test, so leaving it forever-pending would
    // wedge every subsequent test in this file into a permanent loading state too.
    let resolveRequest: (value: unknown) => void = () => {};
    mockedApi.get.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve;
      })
    );

    renderAt('/host/accounts');

    expect(screen.queryByText(/tab not available/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/host/accounts');

    resolveRequest({ data: { tab_keys: [] } });
    await waitFor(() => expect(useTabPermissionState.getState().status).toBe('ready'));
  });

  it(
    'renders an in-shell denial panel for a tab outside the granted set, without bouncing ' +
      'to /host/login -- the direct regression test for the reported bug',
    async () => {
      mockedApi.get.mockResolvedValue({ data: { tab_keys: ['badge'] } });

      renderAt('/host/accounts');

      expect(await screen.findByText(/tab not available/i)).toBeInTheDocument();
      expect(screen.getByText(/Accounts/)).toBeInTheDocument();
      expect(screen.getByTestId('location')).toHaveTextContent('/host/accounts');
      expect(screen.queryByText('Accounts pane')).not.toBeInTheDocument();
    }
  );

  it('renders the granted pane and its sidebar button for an enabled tab', async () => {
    mockedApi.get.mockResolvedValue({ data: { tab_keys: ['lawyers', 'badge'] } });

    renderAt('/host/lawyers');

    expect(await screen.findByText('Lawyer Onboarding pane')).toBeInTheDocument();
    expect(screen.getAllByText('Lawyer Onboarding').length).toBeGreaterThan(0);
    expect(screen.getByText('My Badge')).toBeInTheDocument();
  });

  it('renders the Updates pane and lists it last in the sidebar for the Host', async () => {
    setActiveAuthContext('super_admin');
    mockedApi.get.mockResolvedValue({ data: { tab_keys: ['updates', 'badge'] } });

    renderAt('/host/updates');

    expect(await screen.findByText('Updates pane')).toBeInTheDocument();
    const labels = screen.getAllByText(/^(Updates|My Badge)$/).map((el) => el.textContent);
    expect(labels.indexOf('My Badge')).toBeLessThan(labels.indexOf('Updates'));
  });

  it('marks the active sidebar row with its fill alone, with no inset bar down its left edge', async () => {
    mockedApi.get.mockResolvedValue({ data: { tab_keys: ['lawyers', 'badge'] } });

    renderAt('/host/lawyers');
    await screen.findByText('Lawyer Onboarding pane');

    const activeRows = screen.getAllByRole('button', { name: 'Lawyer Onboarding' });
    expect(activeRows.length).toBeGreaterThan(0);
    activeRows.forEach((row) => {
      expect(getComputedStyle(row).boxShadow).not.toContain('inset');
    });
  });

  it('shows an empty-state message and keeps sign-out reachable when no tabs are granted', async () => {
    mockedApi.get.mockResolvedValue({ data: { tab_keys: [] } });

    renderAt('/host/lawyers');

    await waitFor(() => {
      expect(screen.getAllByText(/no tabs are enabled/i).length).toBeGreaterThan(0);
    });

    // Sign out lives in the profile popover, so an account with nothing granted must still
    // be able to open that popover — otherwise they are stranded in the shell.
    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    expect(await screen.findByText('Sign out')).toBeInTheDocument();
  });

  it('shows an error state with a retry action when the fetch fails', async () => {
    mockedApi.get.mockRejectedValue(new Error('network down'));

    renderAt('/host/lawyers');

    expect(await screen.findByText('error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('orders the sidebar by catalog order, not the server response order', async () => {
    mockedApi.get.mockResolvedValue({ data: { tab_keys: ['badge', 'lawyers'] } });

    renderAt('/host/lawyers');

    await screen.findByText('Lawyer Onboarding pane');
    const labels = screen.getAllByText(/Lawyer Onboarding|My Badge/).map((el) => el.textContent);
    expect(labels.indexOf('Lawyer Onboarding')).toBeLessThan(labels.indexOf('My Badge'));
  });

  it('the profile popover\'s dark-mode switch actually flips the theme store', async () => {
    // Reported as decorative. The switch was wired, but every Host Dashboard route was
    // generated OUTSIDE AuthenticatedThemeProvider, so the only provider above it was
    // main.tsx's static lightTheme — the store changed and nothing repainted.
    useThemeState.getState().setMode('light');
    mockedApi.get.mockResolvedValue({ data: { tab_keys: ['lawyers'] } });

    renderAt('/host/lawyers');
    await screen.findByText('Lawyer Onboarding pane');

    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    // MUI exposes a Switch as role="switch", not "checkbox".
    const toggle = await screen.findByRole('switch');

    fireEvent.click(toggle);
    expect(useThemeState.getState().mode).toBe('dark');

    fireEvent.click(toggle);
    expect(useThemeState.getState().mode).toBe('light');
  });
});

describe('SuperAdminMain tab title', () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    useTabPermissionState.getState().reset();
    setActiveAuthContext('paralegal');
  });
  afterEach(() => useUnreadTitleCount.setState({ unread: 0, label: null }));

  it('names the open tab once the matrix says it is granted', async () => {
    mockedApi.get.mockResolvedValue({ data: { tab_keys: ['schedule'] } });

    renderAt('/host/schedule');

    await screen.findByText('Schedule pane');
    expect(useUnreadTitleCount.getState().label).toBe('Calendar');
  });

  it('says the tab is not available when the account has no access to it', async () => {
    mockedApi.get.mockResolvedValue({ data: { tab_keys: ['badge'] } });

    renderAt('/host/accounts');

    await screen.findByText(/tab not available/i);
    expect(useUnreadTitleCount.getState().label).toBe('Tab not available');
  });

  it('keeps the plain product name while the matrix is loading, so a granted tab is never announced as denied', async () => {
    let resolveRequest: (value: unknown) => void = () => {};
    mockedApi.get.mockReturnValue(new Promise((resolve) => { resolveRequest = resolve; }));

    renderAt('/host/accounts');

    expect(useUnreadTitleCount.getState().label).toBeNull();

    resolveRequest({ data: { tab_keys: [] } });
    await waitFor(() => expect(useTabPermissionState.getState().status).toBe('ready'));
  });

  it('keeps the plain product name when the matrix cannot be fetched', async () => {
    mockedApi.get.mockRejectedValue(new Error('network down'));

    renderAt('/host/lawyers');

    await screen.findByText('error');
    expect(useUnreadTitleCount.getState().label).toBeNull();
  });
});
