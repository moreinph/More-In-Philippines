import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import api from '../../components/Utils/apiClient';
import { useRealtimeStore, COALESCE_MS } from '../../components/States/RealtimeStore';
import HostNotificationBell from '../../components/SuperAdmin/HostNotificationBell';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));
jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const mockedApi = api as unknown as { get: jest.Mock; post: jest.Mock };

const REPORTED = {
  id: 7,
  notif_type: 'lost_key_reported',
  title: 'Lawyer reported a lost key',
  body: JSON.stringify({
    lawyer_name: 'Atty Lost',
    lawyer_npub: 'npub1notarealnpub',
    role: 'lawyer',
    reported_at: '2026-10-01T10:00:00Z',
  }),
  reference_id: 42,
  created_at: '2026-10-01T10:00:00Z',
  read_at: null,
};

describe('HostNotificationBell', () => {
  beforeEach(() => {
    mockNavigate.mockReset();
    mockedApi.get.mockReset();
    mockedApi.post.mockReset();
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/api/notifications/unread_count') return Promise.resolve({ data: { count: 3 } });
      if (url === '/api/notifications') return Promise.resolve({ data: [REPORTED] });
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });
    mockedApi.post.mockResolvedValue({ data: {} });
  });

  it('shows the unread count', async () => {
    render(
      <MemoryRouter>
        <HostNotificationBell />
      </MemoryRouter>
    );
    expect(await screen.findByText('3')).toBeInTheDocument();
  });

  it('names the lawyer and opens the report when a lost-key notification is clicked', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <HostNotificationBell />
      </MemoryRouter>
    );
    await screen.findByText('3');
    await user.click(screen.getByLabelText('Notifications'));

    expect(await screen.findByText('Lawyer reported a lost key')).toBeInTheDocument();
    expect(screen.getByText(/Atty Lost \(lawyer\) reported a lost key/)).toBeInTheDocument();

    await user.click(screen.getByText('Lawyer reported a lost key'));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith('/api/notifications/7/read'));
    expect(mockNavigate).toHaveBeenCalledWith('/host/lawyers/lost-keys/42');
    expect(await screen.findByText('2')).toBeInTheDocument();
  });

  it('shows Review report on a lost-key report', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <HostNotificationBell />
      </MemoryRouter>
    );
    await screen.findByText('3');
    await user.click(screen.getByLabelText('Notifications'));
    expect(await screen.findByText('Review report')).toBeInTheDocument();
  });

  it('shows the new version and the update command for a release notice', async () => {
    const user = userEvent.setup();
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/api/notifications/unread_count') return Promise.resolve({ data: { count: 1 } });
      if (url === '/api/notifications') {
        return Promise.resolve({
          data: [{
            id: 9,
            notif_type: 'release_available',
            title: 'A new MoreInLaw version is available',
            body: JSON.stringify({ version: 'v1.4.0', running: 'v1.3.0' }),
            reference_id: 1004000,
            created_at: '2026-12-11T01:00:00Z',
            read_at: null,
          }],
        });
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });
    render(
      <MemoryRouter>
        <HostNotificationBell />
      </MemoryRouter>
    );
    await screen.findByText('1');
    await user.click(screen.getByLabelText('Notifications'));

    expect(await screen.findByText(/MoreInLaw v1\.4\.0 is available\. This server runs v1\.3\.0\. See the Updates tab\./)).toBeInTheDocument();
    expect(screen.queryByText(/update\.sh/)).not.toBeInTheDocument();
  });

  it('opens the Updates tab when a release notice is clicked', async () => {
    const user = userEvent.setup();
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/api/notifications/unread_count') return Promise.resolve({ data: { count: 1 } });
      if (url === '/api/notifications') {
        return Promise.resolve({
          data: [{
            id: 9,
            notif_type: 'release_available',
            title: 'A new MoreInLaw version is available',
            body: JSON.stringify({ version: 'v1.4.0', running: 'v1.3.0' }),
            reference_id: 1004000,
            created_at: '2026-12-11T01:00:00Z',
            read_at: null,
          }],
        });
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });
    render(
      <MemoryRouter>
        <HostNotificationBell />
      </MemoryRouter>
    );
    await screen.findByText('1');
    await user.click(screen.getByLabelText('Notifications'));
    await user.click(await screen.findByText('A new MoreInLaw version is available'));

    expect(mockNavigate).toHaveBeenCalledWith('/host/updates');
  });

  it('marks everything read from Mark all as read', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <HostNotificationBell />
      </MemoryRouter>
    );
    await screen.findByText('3');
    await user.click(screen.getByLabelText('Notifications'));
    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));

    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith('/api/notifications/read_all'));
    expect(screen.queryByText('3')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument();
  });
});

describe('HostNotificationBell live updates', () => {
  const callsTo = (url: string) => mockedApi.get.mock.calls.filter(([u]) => u === url).length;
  const activityChanges = () =>
    act(async () => {
      useRealtimeStore.getState().activityChanged();
      await new Promise((r) => setTimeout(r, COALESCE_MS + 20));
    });
  const renderBell = () =>
    render(
      <MemoryRouter>
        <HostNotificationBell />
      </MemoryRouter>
    );

  beforeEach(() => {
    mockedApi.get.mockReset();
    mockedApi.get.mockImplementation((url: string) => {
      if (url === '/api/notifications/unread_count') return Promise.resolve({ data: { count: 3 } });
      if (url === '/api/notifications') return Promise.resolve({ data: [REPORTED] });
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });
  });
  afterEach(() => useRealtimeStore.getState().reset());

  it('refetches the count when an alert arrives', async () => {
    renderBell();
    await screen.findByText('3');
    expect(callsTo('/api/notifications/unread_count')).toBe(1);

    await activityChanges();

    await waitFor(() => expect(callsTo('/api/notifications/unread_count')).toBe(2));
  });

  it('refetches the open list when an alert arrives', async () => {
    const user = userEvent.setup();
    renderBell();
    await screen.findByText('3');
    await user.click(screen.getByLabelText('Notifications'));
    await screen.findByText('Lawyer reported a lost key');
    expect(callsTo('/api/notifications')).toBe(1);

    await activityChanges();

    await waitFor(() => expect(callsTo('/api/notifications')).toBe(2));
  });

  it('does not poll the count on a timer', async () => {
    jest.useFakeTimers();
    try {
      renderBell();
      await act(async () => { await Promise.resolve(); });
      const before = callsTo('/api/notifications/unread_count');
      await act(async () => { jest.advanceTimersByTime(5 * 60_000); });
      expect(callsTo('/api/notifications/unread_count')).toBe(before);
    } finally {
      jest.useRealTimers();
    }
  });
});
