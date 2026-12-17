import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import AgendaRow from '../../components/Client/AgendaRow';
import type { Consultation } from '../../components/Client/Home';
import { lightTheme } from '../../theme';

jest.mock('nostr-tools', () => ({
  SimplePool: jest.fn().mockImplementation(() => ({ subscribeMany: jest.fn(), close: jest.fn() })),
  nip19: { decode: jest.fn(() => ({ type: 'npub', data: 'pk' })) },
}));
jest.mock('../../components/Utils/NostrUtilsGlobal', () => ({
  DEFAULT_RELAYS: [],
  fetchMetadataMany: jest.fn(() => new Promise(() => {})),
}));
jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));
// config/api.ts reads import.meta.env, which ts-jest cannot transform.
jest.mock('../../config/api', () => ({ PAYWALL_SERVER_URL: 'http://localhost:8084' }));
// @event-calendar/core is Svelte ESM that Jest cannot parse.
jest.mock('../../components/Calendar/AppCalendar', () => ({ __esModule: true, default: () => null }));
// Pulls in an AudioWorklet noise suppressor that jsdom lacks.
jest.mock('../../components/Video/JoinSessionPreview', () => ({ __esModule: true, default: () => null }));

// Monday 9 Nov 2026, 11:20; the booking starts at noon the same day.
const NOW = new Date(2026, 10, 9, 11, 20);
const START = new Date(2026, 10, 9, 12, 0);

const base: Consultation = {
  id: 'b1',
  slotId: 1,
  lawyerId: '7',
  lawyerNpub: null,
  lawyerName: 'Saul Goodman',
  date: '11/09/2026',
  time: '12:00 PM',
  startTime: START.toISOString(),
  duration: 50,
  status: 'upcoming',
  room: 'room-1',
};

const refund = (overrides: Partial<NonNullable<Consultation['pendingRefund']>> = {}): NonNullable<Consultation['pendingRefund']> => ({
  id: 7, status: 'needs_client_destination', amountSats: 50_000, originalRail: 'onchain',
  refundDestination: null, settledAt: null, relayed: true, ...overrides,
});

const renderRow = (overrides: Partial<Consultation> = {}) =>
  render(
    <MemoryRouter>
      <ThemeProvider theme={lightTheme}>
        <AgendaRow consultation={{ ...base, ...overrides }} />
      </ThemeProvider>
    </MemoryRouter>,
  );

describe('AgendaRow', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('shows the time as a range and the channel', () => {
    renderRow();
    expect(screen.getByText(/12:00\s*–\s*12:50\s*PM/)).toBeInTheDocument();
    expect(screen.getByText(/Virtual Room/)).toBeInTheDocument();
  });

  it("shows the lawyer's initials", () => {
    renderRow();
    expect(screen.getByText('SG')).toBeInTheDocument();
  });

  it('marks a booking that is today with "Today" in place of the weekday', () => {
    renderRow();
    expect(screen.getByText('Today')).toBeInTheDocument();
    expect(screen.queryByText('Mon')).not.toBeInTheDocument();
  });

  it('shows the weekday for a booking on another day', () => {
    renderRow({ startTime: new Date(2026, 10, 12, 12, 0).toISOString() });
    expect(screen.getByText('Thu')).toBeInTheDocument();
    expect(screen.queryByText('Today')).not.toBeInTheDocument();
  });

  it('shows when Join opens for an upcoming booking', () => {
    renderRow();
    expect(screen.getByText('Join opens at 11:55 AM')).toBeInTheDocument();
  });

  it('shows no Join time for a completed booking', () => {
    renderRow({ status: 'completed' });
    expect(screen.queryByText(/Join opens/)).not.toBeInTheDocument();
  });

  it('shows the matter only when there is one', () => {
    const { unmount } = renderRow({ matter: 'Contract review' });
    expect(screen.getByText('§ Contract review')).toBeInTheDocument();
    unmount();
    renderRow();
    expect(screen.queryByText(/§/)).not.toBeInTheDocument();
  });

  it('disables Reschedule but not Cancel while a reschedule is pending', () => {
    // Two days out: outside the 36-hour cutoff, Cancel is open whatever the reschedule state.
    renderRow({
      startTime: new Date(2026, 10, 11, 12, 0).toISOString(),
      pendingReschedule: { id: 1, requestedStartTime: START.toISOString(), requestedEndTime: START.toISOString() },
    });
    expect(screen.getByRole('button', { name: /Reschedule pending/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeEnabled();
  });

  it('names when Cancel closes while it still works', () => {
    renderRow({ startTime: new Date(2026, 10, 12, 12, 0).toISOString() });
    expect(screen.getByText(/^Cancel by Wed, Nov 11, 12:00\sAM\.$/)).toBeInTheDocument();
    expect(screen.queryByTestId('LockOutlinedIcon')).not.toBeInTheDocument();
  });

  it('gives the closing rule with a lock, not a deadline, once Cancel is locked', () => {
    renderRow();
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeDisabled();
    expect(screen.getByText('Cancelling closes 36 hours before the consultation.')).toBeInTheDocument();
    expect(screen.getByTestId('LockOutlinedIcon')).toBeInTheDocument();
    expect(screen.queryByText(/^Cancel by/)).not.toBeInTheDocument();
  });

  it('gives a completed booking no actions', () => {
    renderRow({ status: 'completed' });
    expect(screen.queryByRole('button', { name: /Reschedule/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel/ })).not.toBeInTheDocument();
  });

  it('still says "Reschedule requested" when a request is open', () => {
    renderRow({ pendingReschedule: { id: 1, requestedStartTime: START.toISOString(), requestedEndTime: START.toISOString() } });
    expect(screen.getByText('Reschedule requested')).toBeInTheDocument();
  });

  // Sweep F17: the website showed a hold that ran out unpaid as a plain "Cancelled".
  it('says a hold that ran out unpaid expired', () => {
    renderRow({ status: 'cancelled', lapsed: true });
    expect(screen.getByText('Expired · not paid')).toBeInTheDocument();
  });

  it('shows the refund, not "not paid", for a hold paid after it ran out', () => {
    renderRow({ status: 'cancelled', lapsed: true, pendingRefund: refund() });
    expect(screen.getByText('Cancelled · refund pending')).toBeInTheDocument();
    expect(screen.queryByText('Expired · not paid')).not.toBeInTheDocument();
  });

  it('says refunded once the refund is settled', () => {
    renderRow({ status: 'cancelled', pendingRefund: refund({ status: 'settled', relayed: false }) });
    expect(screen.getByText('Cancelled · refunded')).toBeInTheDocument();
  });

  it('opens the refund panel under a hand-paid refund, with a chevron to fold it', async () => {
    jest.useRealTimers();
    renderRow({ status: 'cancelled', pendingRefund: refund() });
    const chevron = screen.getByRole('button', { name: 'Collapse refund for Saul Goodman' });
    expect(chevron).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Refund address')).toBeInTheDocument();

    await userEvent.click(chevron);
    expect(screen.getByRole('button', { name: 'Expand refund for Saul Goodman' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('adds nothing for a refund the app verifies itself', () => {
    renderRow({ status: 'cancelled', pendingRefund: refund({ relayed: false }) });
    expect(screen.getByText('Cancelled · refund pending')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /refund for/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Refund address')).not.toBeInTheDocument();
  });
});
