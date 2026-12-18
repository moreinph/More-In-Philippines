import { act, renderHook, waitFor } from '@testing-library/react';
import { useRealtimeStore, COALESCE_MS } from '../../components/States/RealtimeStore';

import api from '../../components/Utils/apiClient';
import { useLawyerNotifications } from '../../components/Admin/useLawyerNotifications';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const mockedGet = (api as unknown as { get: jest.Mock }).get;
const mockedPost = (api as unknown as { post: jest.Mock }).post;

/** Routes each endpoint to its own payload, so a test can fail one independently. */
function respond(
  approvals: unknown,
  screening: unknown = [],
  referrals: unknown = [],
  notifications: unknown = [],
) {
  const settle = (payload: unknown) =>
    payload instanceof Error ? Promise.reject(payload) : Promise.resolve({ data: payload });

  mockedGet.mockImplementation((url: string) => {
    if (url.includes('lawyer_bookings')) return Promise.reject(new Error('the bell no longer lists bookings'));
    if (url.includes('screening/submissions')) return settle(screening);
    // Routed explicitly rather than left to the fallback: the hook gained a fourth source, and
    // a catch-all returning `approvals` fed the same rows in twice.
    if (url.includes('/api/referrals')) return settle(referrals);
    if (url.includes('/api/notifications')) return settle(notifications);
    return settle(approvals);
  });
}

describe('useLawyerNotifications', () => {
  beforeEach(() => mockedGet.mockReset());

  // A paid booking is final: the lawyer is told it landed, with nothing to decide.
  it('tells the lawyer about every new booking, linking the booking page', async () => {
    respond([], [], [], [{
      id: 30, notif_type: 'booking_created', title: 'New booking', body: '{"client_npub":"npub1client"}',
      reference_id: 12, created_at: '2026-11-19T07:00:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.bookings).toBe(1);
    expect(result.current.items).toEqual([
      expect.objectContaining({
        id: 'notification-30', kind: 'booking', title: 'New booking',
        detail: 'A client booked and paid. No action needed.', href: '/admin/bookings/12',
      }),
    ]);
    expect(result.current.items.some((i) => /verification/.test(i.title))).toBe(false);
  });

  it('surfaces an undecided pro bono request and ignores settled ones', async () => {
    respond([
      { id: 7, status: 'pending', created_at: '2026-08-18T09:00:00Z' },
      { id: 8, status: 'approved', created_at: '2026-08-17T09:00:00Z' },
      { id: 9, status: 'rejected', created_at: '2026-08-16T09:00:00Z' },
    ]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.proBono).toBe(1);
    expect(result.current.items[0]).toMatchObject({ kind: 'pro_bono', href: '/lawyer/screening' });
  });

  it('surfaces a pending screening submission on the same queue as approvals', async () => {
    // Both land on /lawyer/screening, so they share the `pro_bono` kind and its badge.
    respond([], [
      { id: 11, status: 'pending', created_at: '2026-08-19T09:00:00Z' },
      { id: 12, status: 'approved', created_at: '2026-08-18T09:00:00Z' },
    ]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.proBono).toBe(1);
    expect(result.current.items[0]).toMatchObject({
      id: 'screening-11',
      kind: 'pro_bono',
      href: '/lawyer/screening',
    });
  });

  it('keeps approvals when the screening source fails', async () => {
    respond([{ id: 7, status: 'pending', created_at: null }], new Error('screening down'));

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.proBono).toBe(1);
  });

  it('accepts the wrapped `{ approvals: [...] }` shape as well as a bare array', async () => {
    respond({ approvals: [{ id: 7, status: 'pending', created_at: null }] });

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.proBono).toBe(1);
  });

  it('keeps one source when another fails, rather than blanking all', async () => {
    respond(new Error('approvals down'), [{ id: 11, status: 'pending', created_at: null }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items.map((i) => i.id)).toEqual(['screening-11']);
  });

  it('asks each source only for the items the bell can show', async () => {
    // Runs every minute on every lawyer page: downloading whole histories to discard most of
    // them in the browser is what this guards against.
    respond([]);

    renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(mockedGet).toHaveBeenCalledTimes(4));
    expect(mockedGet).not.toHaveBeenCalledWith('/db_api/lawyer_bookings', expect.anything());
    expect(mockedGet).toHaveBeenCalledWith('/db_api/approvals', { params: { pending: true } });
    expect(mockedGet).toHaveBeenCalledWith('/screening/submissions', {
      params: { role: 'lawyer', status: 'pending' },
    });
    expect(mockedGet).toHaveBeenCalledWith('/api/referrals', {
      params: { role: 'received', status: 'pending' },
    });
    expect(mockedGet).toHaveBeenCalledWith('/api/notifications', {
      params: { limit: 50, offset: 0, unread: true },
    });
  });

  it.each([
    ['referral_accepted', 'Referral accepted'],
    ['referral_declined', 'Referral declined'],
  ])('tells the referring lawyer about a %s from the server, linking to Counsel', async (notifType, title) => {
    // Replaces the chat message the colleague's browser used to send, which never showed
    // inside an end-to-end encrypted conversation.
    respond([], [], [], [{
      id: 41, notif_type: notifType, title, body: '{"referred_lawyer_npub":"npub1colleague"}',
      reference_id: 77, created_at: '2026-10-20T07:00:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({ id: 'notification-41', kind: 'referral', title, href: '/admin/counsel', sourceNotificationId: 41 }),
    ]);
  });

  it('tells the lawyer an on-chain payment arrived, including a hire with no booking', async () => {
    respond([], [], [], [{
      id: 52, notif_type: 'payment_received', title: 'Payment received',
      body: '{"client_npub":"npub1client","amount_sats":25000,"txid":"abc123"}',
      reference_id: 9, created_at: '2026-10-20T07:10:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({ id: 'notification-52', kind: 'payment', title: 'Payment received', href: '/admin/gain' }),
    ]);
    expect(result.current.items[0].detail).toContain('25,000 sats');
  });

  // Sweep F10: the payment watchers' notices link the Gain payment log.
  it('tells the lawyer about money to refund and a payment that matched no booking', async () => {
    respond([], [], [], [
      { id: 60, notif_type: 'payment_stray', title: 'Payment to refund',
        body: '{"client_npub":"npub1client","amount_sats":3000,"refund":true}',
        reference_id: 140, created_at: '2026-12-17T07:10:00Z', read_at: null },
      { id: 61, notif_type: 'payment_unmatched', title: 'Payment matched no booking',
        body: '{"amount_sats":50000,"txid":"abc"}',
        reference_id: 3, created_at: '2026-12-17T07:00:00Z', read_at: null },
    ]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'notification-60', kind: 'refund', title: 'Payment to refund', href: '/admin/gain' }),
      expect.objectContaining({ id: 'notification-61', kind: 'payment', title: 'Payment matched no booking', href: '/admin/gain' }),
    ]));
    const byId = Object.fromEntries(result.current.items.map((i) => [i.id, i.detail]));
    expect(byId['notification-60']).toContain('3,000 sats');
    expect(byId['notification-61']).toContain('50,000 sats reached your on-chain address');
  });

  // Refunds are reached from the bell, on the booking page, no longer from Messages.
  it("tells the lawyer a client said where to send their refund, linking the booking", async () => {
    respond([], [], [], [{
      id: 71, notif_type: 'refund_requested', title: 'Refund requested',
      body: '{"client_npub":"npub1client","amount_sats":50000}',
      reference_id: 42, created_at: '2026-11-12T07:10:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        id: 'notification-71',
        kind: 'refund',
        title: 'Refund requested',
        detail: 'A client said where to send their refund of 50,000 sats.',
        href: '/admin/bookings/42',
      }),
    ]);
  });

  // The reference is the refund id here; the booking comes in the body.
  it("tells the lawyer a client's refund confirmed, linking the booking", async () => {
    respond([], [], [], [{
      id: 72, notif_type: 'refund_confirmed', title: 'Refund confirmed',
      body: '{"client_npub":"npub1client","amount_sats":50000,"slot_id":42}',
      reference_id: 7, created_at: '2026-11-12T15:02:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        id: 'notification-72',
        kind: 'refund',
        title: 'Refund confirmed',
        detail: 'A client received their refund of 50,000 sats. Nothing more to do.',
        href: '/admin/bookings/42',
      }),
    ]);
  });

  it('tells the lawyer a refund is owed for a cancelled booking, linking the booking', async () => {
    respond([], [], [], [{
      id: 73, notif_type: 'refund_pending', title: 'Refund pending',
      body: '{"client_npub":"npub1client"}',
      reference_id: 42, created_at: '2026-11-12T15:02:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({ id: 'notification-73', kind: 'refund', title: 'Refund pending', href: '/admin/bookings/42' }),
    ]);
  });

  it('opens the dashboard for a refund notice that names no booking', async () => {
    respond([], [], [], [{
      id: 74, notif_type: 'refund_confirmed', title: 'Refund confirmed',
      body: '{"amount_sats":50000}', reference_id: 7, created_at: '2026-11-12T15:02:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items[0].href).toBe('/admin/dashboard');
  });

  it('tells the lawyer a client is waiting in their room, by name', async () => {
    respond([], [], [], [{
      id: 61, notif_type: 'room_knock', title: 'A client is waiting in your room',
      body: '{"client_name":"Ana"}',
      reference_id: 9, created_at: '2026-11-04T07:10:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        id: 'notification-61', kind: 'room', title: 'A client is waiting in your room',
        detail: 'Ana is waiting in your room.', href: '/admin/dashboard', sourceNotificationId: 61,
      }),
    ]);
  });

  // A booking the firm deleted from the connected calendar is still booked: the bell says so
  // and links the booking, never to a cancel that happened on its own.
  it('tells the lawyer about a booking removed from their calendar, linking the booking', async () => {
    respond([], [], [], [{
      id: 70, notif_type: 'calendar_event_removed', title: 'Booking removed from your calendar',
      body: 'A MoreInLaw booking was deleted from your connected calendar.',
      reference_id: 15, created_at: '2026-12-15T07:00:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        id: 'notification-70', kind: 'calendar', title: 'Booking removed from your calendar',
        href: '/admin/bookings/15', sourceNotificationId: 70,
      }),
    ]);
    expect(result.current.items[0].detail).toMatch(/still on/);
  });

  it('tells the lawyer about an overlap with their calendar, and that nothing was changed', async () => {
    respond([], [], [], [{
      id: 71, notif_type: 'calendar_conflict', title: 'Booking overlaps a calendar event',
      body: 'overlap', reference_id: 16, created_at: '2026-12-15T07:01:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({ kind: 'calendar', href: '/admin/bookings/16' }),
    ]);
    expect(result.current.items[0].detail).toMatch(/Neither was changed/);
  });

  it('tells the lawyer when writing to their calendar paused, not that a refund is pending', async () => {
    respond([], [], [], [{
      id: 72, notif_type: 'calendar_write_paused', title: 'Calendar sync paused',
      body: 'paused', reference_id: 3, created_at: '2026-12-15T07:02:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        kind: 'calendar', title: 'Calendar sync paused', href: '/admin/dashboard',
      }),
    ]);
    expect(result.current.items[0].detail).not.toMatch(/refund/i);
  });

  it('tells the lawyer a client who paid is in their room', async () => {
    respond([], [], [], [{
      id: 62, notif_type: 'room_paid_client', title: 'Your client is in your room',
      body: '{"client_name":"Ana","waiting":false}',
      reference_id: 9, created_at: '2026-11-04T07:10:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        id: 'notification-62', kind: 'room', title: 'Your client is in your room',
        detail: 'Ana paid for this consultation and is in your room.', href: '/admin/dashboard',
      }),
    ]);
  });

  it('tells the lawyer a client who paid is waiting for the earlier call to end', async () => {
    respond([], [], [], [{
      id: 63, notif_type: 'room_paid_client', title: 'Your client is in your room',
      body: '{"client_name":"Ana","waiting":true}',
      reference_id: 9, created_at: '2026-11-04T07:10:00Z', read_at: null,
    }]);

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        id: 'notification-63', kind: 'room', title: 'Your client is waiting to join',
        detail: 'Ana paid for this consultation and joins when your current call ends.',
        href: '/admin/dashboard',
      }),
    ]);
  });

  describe('dismissing', () => {
    const unread = (id: number, notif_type = 'room_knock') => ({
      id, notif_type, title: 't', body: '{"client_name":"Ana"}',
      reference_id: 9, created_at: '2026-11-04T07:10:00Z', read_at: null,
    });

    /** The server forgets a notification once it is marked read, as the real list does. */
    const serverThatRetiresReadRows = (rows: ReturnType<typeof unread>[], approvals: unknown[] = []) => {
      respond(approvals, [], [], rows);
      mockedPost.mockImplementation((url: string) => {
        const id = Number(/\/api\/notifications\/(\d+)\/read/.exec(url)?.[1]);
        const at = rows.findIndex((r) => r.id === id);
        if (at >= 0) rows.splice(at, 1);
        return Promise.resolve({ data: {} });
      });
    };

    beforeEach(() => mockedPost.mockReset());

    it('removes the item at once and marks its notification read', async () => {
      serverThatRetiresReadRows([unread(61)]);
      const { result } = renderHook(() => useLawyerNotifications());
      await waitFor(() => expect(result.current.total).toBe(1));

      await act(async () => {
        await result.current.dismiss(result.current.items[0]);
      });

      expect(mockedPost).toHaveBeenCalledWith('/api/notifications/61/read');
      expect(result.current.items).toEqual([]);
    });

    it('marks every notification-backed item read and leaves the decision items', async () => {
      serverThatRetiresReadRows([unread(61), unread(62, 'booking_cancelled')], [{ id: 5, status: 'pending', created_at: null }]);
      const { result } = renderHook(() => useLawyerNotifications());
      await waitFor(() => expect(result.current.total).toBe(3));

      await act(async () => {
        await result.current.dismissAll();
      });

      expect(mockedPost.mock.calls.map(([url]) => url).sort()).toEqual([
        '/api/notifications/61/read',
        '/api/notifications/62/read',
      ]);
      expect(result.current.items.map((i) => i.id)).toEqual(['approval-5']);
    });

    it('brings the item back when marking it read fails', async () => {
      respond([], [], [], [unread(61)]);
      mockedPost.mockRejectedValue(new Error('offline'));
      const { result } = renderHook(() => useLawyerNotifications());
      await waitFor(() => expect(result.current.total).toBe(1));

      await act(async () => {
        await result.current.dismiss(result.current.items[0]);
      });

      expect(result.current.items.map((i) => i.id)).toEqual(['notification-61']);
    });
  });

  it('orders newest first and sorts undated items last', async () => {
    respond(
      [
        { id: 7, status: 'pending', created_at: '2026-08-20T09:00:00Z' },
        { id: 8, status: 'pending', created_at: null },
      ],
      [{ id: 1, status: 'pending', created_at: '2026-08-10T10:00:00Z' }],
    );

    const { result } = renderHook(() => useLawyerNotifications());

    await waitFor(() => expect(result.current.total).toBe(3));
    expect(result.current.items.map((i) => i.id)).toEqual([
      'approval-7', // 20 Aug
      'screening-1', // 10 Aug
      'approval-8', // undated
    ]);
  });
});

describe('useLawyerNotifications live updates', () => {
  const bookingListCalls = () => mockedGet.mock.calls.filter(([url]) => String(url).includes('/api/notifications')).length;

  beforeEach(() => {
    jest.useFakeTimers();
    mockedGet.mockReset();
    respond([]);
  });
  afterEach(() => {
    useRealtimeStore.getState().reset();
    jest.useRealTimers();
  });

  const fire = (fn: () => void) =>
    act(async () => {
      fn();
      jest.advanceTimersByTime(COALESCE_MS);
    });

  it('reloads when anything the bell shows changes', async () => {
    renderHook(() => useLawyerNotifications());
    await waitFor(() => expect(bookingListCalls()).toBe(1));

    await fire(() => useRealtimeStore.getState().activityChanged());
    await waitFor(() => expect(bookingListCalls()).toBe(2));
  });

  it('reloads when a booking changes, since a new booking is announced here', async () => {
    renderHook(() => useLawyerNotifications());
    await waitFor(() => expect(bookingListCalls()).toBe(1));

    await fire(() => useRealtimeStore.getState().bookingChanged(3));
    await waitFor(() => expect(bookingListCalls()).toBe(2));
  });

  it('makes no requests over five minutes without a change', async () => {
    renderHook(() => useLawyerNotifications());
    await waitFor(() => expect(bookingListCalls()).toBe(1));

    await act(async () => { jest.advanceTimersByTime(5 * 60_000); });
    expect(bookingListCalls()).toBe(1);
  });
});
