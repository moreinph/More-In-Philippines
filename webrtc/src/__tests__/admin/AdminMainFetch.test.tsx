import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import AdminMain from '../../components/Admin/AdminMain';
import { useRealtimeStore, COALESCE_MS } from '../../components/States/RealtimeStore';
import api from '../../components/Utils/apiClient';
import { fetchMetadataMany } from '../../components/Utils/NostrUtilsGlobal';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

jest.mock('../../components/Utils/NostrUtilsGlobal', () => ({
  fetchMetadata: jest.fn().mockResolvedValue({ display_name: 'Lawyer Alice' }),
  fetchMetadataMany: jest.fn(),
  convertToHex: jest.fn((npub: string) => `hex-${npub}`),
}));

const mockedGet = (api as unknown as { get: jest.Mock }).get;
const mockedMany = fetchMetadataMany as jest.Mock;

const reschedule = {
  id: 9,
  slot_id: 2,
  client_id: 6,
  client_npub: 'npub1clientb',
  current_start_time: '2030-01-11T02:00:00Z',
  current_end_time: '2030-01-11T03:00:00Z',
  requested_start_time: '2030-01-12T02:00:00Z',
  requested_end_time: '2030-01-12T03:00:00Z',
  reason: null,
  created_at: '2026-10-20T00:00:00Z',
};

describe('AdminMain dashboard fetches', () => {
  beforeEach(() => {
    mockedGet.mockReset();
    mockedMany.mockReset();
    mockedMany.mockImplementation(async (pubkeys: string[]) => {
      const names: Record<string, string> = { 'hex-npub1clienta': 'Client Ana', 'hex-npub1clientb': 'Client Ben' };
      return new Map(pubkeys.filter((p) => names[p]).map((p) => [p, { display_name: names[p] }]));
    });
    mockedGet.mockImplementation((url: string) => {
      if (url === '/db_api/lawyer_bookings/reschedule_requests') return Promise.resolve({ data: [reschedule] });
      if (url === '/db_api/lawyer_unavailable_slots') return Promise.resolve({ data: [] });
      if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1lawyer', role: 'lawyer' } } });
      if (url === '/db_api/user_room') {
        return Promise.resolve({ data: { room_id: 1, room_name: 'npub1lawyer', active: true, user_count: 1 } });
      }
      return Promise.resolve({ data: [] });
    });
  });

  // A paid booking is final, so there is no list of bookings waiting on the lawyer to load.
  it('does not ask for bookings waiting on the lawyer', async () => {
    render(<MemoryRouter><AdminMain /></MemoryRouter>);

    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/db_api/lawyer_bookings/reschedule_requests'));
    expect(mockedGet).not.toHaveBeenCalledWith('/db_api/lawyer_bookings', expect.anything());
  });

  it('asks for calendar entries from the start of today, not the whole history', async () => {
    render(<MemoryRouter><AdminMain /></MemoryRouter>);

    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    await waitFor(() =>
      expect(mockedGet).toHaveBeenCalledWith('/db_api/lawyer_unavailable_slots', {
        params: { from: midnight.toISOString() },
      })
    );
  });

  it('resolves client names in batches instead of one relay request per row', async () => {
    render(<MemoryRouter><AdminMain /></MemoryRouter>);

    expect(await screen.findByText('Client Ben')).toBeInTheDocument();
    const asked = mockedMany.mock.calls.flatMap(([pubkeys]) => pubkeys as string[]);
    expect(asked).toEqual(['hex-npub1clientb']);
  });

  // A lawyer created in bulk has no Nostr profile yet; the Host-given name beats the npub.
  it('greets a lawyer without a profile by the name the Host entered', async () => {
    const { fetchMetadata } = jest.requireMock('../../components/Utils/NostrUtilsGlobal');
    (fetchMetadata as jest.Mock).mockResolvedValue(null);
    const usual = mockedGet.getMockImplementation()!;
    mockedGet.mockImplementation((url: string, ...rest: unknown[]) => {
      if (url === '/db_api/user') {
        return Promise.resolve({ data: { user: { npub: 'npub1lawyer', role: 'lawyer', verified_name: 'Ana Existing Key' } } });
      }
      return usual(url, ...rest);
    });
    render(<MemoryRouter><AdminMain /></MemoryRouter>);

    try {
      expect((await screen.findAllByText(/, Ana Existing Key$/)).length).toBeGreaterThan(0);
    } finally {
      (fetchMetadata as jest.Mock).mockResolvedValue({ display_name: 'Lawyer Alice' });
    }
  });
});

describe('AdminMain live booking updates', () => {
  const BOOKING_URLS = [
    '/db_api/lawyer_bookings/reschedule_requests',
    '/db_api/lawyer_unavailable_slots',
  ];
  const bookingCalls = (url: string) => mockedGet.mock.calls.filter(([u]) => u === url).length;

  beforeEach(() => {
    jest.useFakeTimers();
    mockedGet.mockReset();
    mockedMany.mockReset();
    mockedMany.mockResolvedValue(new Map());
    mockedGet.mockImplementation((url: string) => {
      if (url === '/db_api/user') return Promise.resolve({ data: { user: { npub: 'npub1lawyer', role: 'lawyer' } } });
      if (url === '/db_api/user_room') {
        return Promise.resolve({ data: { room_id: 1, room_name: 'npub1lawyer', active: true, user_count: 1 } });
      }
      return Promise.resolve({ data: [] });
    });
  });
  afterEach(() => {
    useRealtimeStore.getState().reset();
    jest.useRealTimers();
  });

  it('refetches reschedules and the week when a booking changes', async () => {
    render(<MemoryRouter><AdminMain /></MemoryRouter>);
    await waitFor(() => BOOKING_URLS.forEach((u) => expect(bookingCalls(u)).toBe(1)));

    await act(async () => {
      useRealtimeStore.getState().bookingChanged(1);
      jest.advanceTimersByTime(COALESCE_MS);
    });

    await waitFor(() => BOOKING_URLS.forEach((u) => expect(bookingCalls(u)).toBe(2)));
  });

  it('makes no booking requests over five minutes without a change', async () => {
    render(<MemoryRouter><AdminMain /></MemoryRouter>);
    await waitFor(() => BOOKING_URLS.forEach((u) => expect(bookingCalls(u)).toBe(1)));

    await act(async () => { jest.advanceTimersByTime(5 * 60_000); });

    BOOKING_URLS.forEach((u) => expect(bookingCalls(u)).toBe(1));
  });
});
