import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import api, { extractApiErrorCode } from '../../components/Utils/apiClient';
import CalendarSourcesCard from '../../components/ProfileSettings/components/CalendarSourcesCard';
import ConnectedCalendars from '../../components/ProfileSettings/components/ConnectedCalendars';
import { sourceStatus } from '../../components/ProfileSettings/calendarSourceStatus';
import type { CalendarSource } from '../../components/ProfileSettings/calendarSourcesApi';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), delete: jest.fn() },
  extractApiError: jest.fn(() => 'server said no'),
  extractApiErrorCode: jest.fn(() => undefined),
}));
jest.mock('../../components/Calendar/timezone', () => ({
  getUserTimeZone: () => 'Asia/Manila',
}));

const mockedApi = api as unknown as { get: jest.Mock; post: jest.Mock; delete: jest.Mock };
const mockedCode = extractApiErrorCode as jest.Mock;

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const source = (over: Partial<CalendarSource> = {}): CalendarSource => ({
  id: 4,
  label: 'Website',
  host: 'calendar.google.com',
  timezone: 'Asia/Manila',
  detail: 'busy',
  format: 'ics',
  enabled: true,
  last_attempt_at: minutesAgo(3),
  last_ok_at: minutesAgo(3),
  last_error: null,
  created_at: minutesAgo(60),
  ...over,
});

describe('CalendarSourcesCard', () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    mockedApi.post.mockReset();
    mockedApi.delete.mockReset();
    mockedCode.mockReset().mockReturnValue(undefined);
  });

  it('says so when nothing is connected yet', async () => {
    mockedApi.get.mockResolvedValue({ data: [] });
    render(<CalendarSourcesCard />);
    expect(await screen.findByText(/No calendars connected yet/)).toBeInTheDocument();
    expect(mockedApi.get).toHaveBeenCalledWith('/api/calendar_sources');
  });

  it('shows the error when the list cannot be loaded', async () => {
    mockedApi.get.mockRejectedValue(new Error('boom'));
    render(<CalendarSourcesCard />);
    expect(await screen.findByText('server said no')).toBeInTheDocument();
  });

  it('lists a calendar by its name and host, with when it last synced', async () => {
    mockedApi.get.mockResolvedValue({ data: [source()] });
    render(<CalendarSourcesCard />);
    expect(await screen.findByText('Website')).toBeInTheDocument();
    expect(screen.getByText(/calendar\.google\.com/)).toBeInTheDocument();
    expect(screen.getByText('Busy only')).toBeInTheDocument();
    expect(screen.getByText('Last synced 3 min ago')).toBeInTheDocument();
  });

  it('explains a failed sync in plain words and says the old times still count', async () => {
    mockedApi.get.mockResolvedValue({ data: [source({ last_error: 'http' })] });
    render(<CalendarSourcesCard />);
    expect(await screen.findByText(/answered with an error/)).toBeInTheDocument();
    expect(screen.getByText(/still block bookings/)).toBeInTheDocument();
  });

  it('connects a calendar with the browser time zone, busy times only by default', async () => {
    mockedApi.get.mockResolvedValue({ data: [] });
    const link = 'https://calendar.google.com/calendar/ical/x/private-abc/basic.ics';
    mockedApi.post.mockResolvedValue({
      data: source({ id: 9, label: 'Calendar', last_ok_at: null, last_attempt_at: null }),
    });
    render(<CalendarSourcesCard />);
    await screen.findByText(/No calendars connected yet/);

    fireEvent.change(screen.getByLabelText(/Calendar link/), { target: { value: `  ${link}  ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect calendar' }));

    await waitFor(() =>
      expect(mockedApi.post).toHaveBeenCalledWith('/api/calendar_sources', {
        url: link,
        label: undefined,
        timezone: 'Asia/Manila',
        detail: 'busy',
        format: 'ics',
      }),
    );
    expect(await screen.findByText(/Waiting for the first sync/)).toBeInTheDocument();
    // The link is never shown back, only the host.
    expect(screen.queryByText(/private-abc/)).toBeNull();
    expect((screen.getByLabelText(/Calendar link/) as HTMLInputElement).value).toBe('');
  });

  it('sends the chosen format when connecting a spreadsheet', async () => {
    mockedApi.get.mockResolvedValue({ data: [] });
    mockedApi.post.mockResolvedValue({ data: source({ id: 9, format: 'csv' }) });
    render(<CalendarSourcesCard />);
    await screen.findByText(/No calendars connected yet/);

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Format/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Spreadsheet \(CSV\)/ }));
    expect(screen.getByText(/spreadsheet saved as CSV/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Calendar link/), {
      target: { value: 'https://example.com/appointments.csv' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect calendar' }));

    await waitFor(() =>
      expect(mockedApi.post).toHaveBeenCalledWith(
        '/api/calendar_sources',
        expect.objectContaining({ url: 'https://example.com/appointments.csv', format: 'csv' }),
      ),
    );
  });

  it('labels a CSV calendar, and no label for ICS', async () => {
    mockedApi.get.mockResolvedValue({
      data: [source(), source({ id: 5, label: 'Sheet', format: 'csv' })],
    });
    render(<CalendarSourcesCard />);
    expect(await screen.findByText('Sheet')).toBeInTheDocument();
    expect(screen.getAllByText('CSV')).toHaveLength(1);
    expect(screen.queryByText('ICS')).toBeNull();
  });

  it('says how many calendars are allowed when the limit is reached', async () => {
    mockedApi.get.mockResolvedValue({ data: [] });
    mockedApi.post.mockRejectedValue(new Error('409'));
    mockedCode.mockReturnValue('calendar_limit');
    render(<CalendarSourcesCard />);
    await screen.findByText(/No calendars connected yet/);

    fireEvent.change(screen.getByLabelText(/Calendar link/), {
      target: { value: 'https://cal.example.com/a.ics' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect calendar' }));
    expect(await screen.findByText(/up to 5 calendars/)).toBeInTheDocument();
  });

  it('removes a calendar only after confirming', async () => {
    mockedApi.get.mockResolvedValue({ data: [source()] });
    mockedApi.delete.mockResolvedValue({});
    render(<CalendarSourcesCard />);

    fireEvent.click(await screen.findByRole('button', { name: 'Remove Website' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/no longer block bookings/)).toBeInTheDocument();
    expect(mockedApi.delete).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockedApi.delete).toHaveBeenCalledWith('/api/calendar_sources/4'));
    await waitFor(() => expect(screen.queryByText('Website')).toBeNull());
  });
});

describe('ConnectedCalendars onChange', () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    mockedApi.post.mockReset();
    mockedApi.delete.mockReset();
    mockedCode.mockReset().mockReturnValue(undefined);
  });

  it('tells the page after a calendar is connected', async () => {
    mockedApi.get.mockResolvedValue({ data: [] });
    mockedApi.post.mockResolvedValue({ data: source({ id: 9, last_ok_at: null, last_attempt_at: null }) });
    const onChange = jest.fn();
    render(<ConnectedCalendars onChange={onChange} />);
    await screen.findByText(/No calendars connected yet/);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Calendar link/), { target: { value: 'https://cal.example.com/a.ics' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect calendar' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  });

  it('tells the page after a calendar is removed', async () => {
    mockedApi.get.mockResolvedValue({ data: [source()] });
    mockedApi.delete.mockResolvedValue({});
    const onChange = jest.fn();
    render(<ConnectedCalendars onChange={onChange} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Website' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  });

  it('does not tell the page when a failed add changed nothing', async () => {
    mockedApi.get.mockResolvedValue({ data: [] });
    mockedApi.post.mockRejectedValue(new Error('nope'));
    const onChange = jest.fn();
    render(<ConnectedCalendars onChange={onChange} />);
    await screen.findByText(/No calendars connected yet/);
    fireEvent.change(screen.getByLabelText(/Calendar link/), { target: { value: 'https://cal.example.com/a.ics' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect calendar' }));
    await screen.findByText('server said no');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('tells the page when a waiting calendar finishes its first sync', async () => {
    jest.useFakeTimers();
    try {
      const waiting = source({ last_ok_at: null, last_attempt_at: null });
      mockedApi.get
        .mockResolvedValueOnce({ data: [waiting] })
        .mockResolvedValue({ data: [source({ last_ok_at: new Date().toISOString() })] });
      const onChange = jest.fn();
      render(<ConnectedCalendars onChange={onChange} />);
      expect(await screen.findByText(/Waiting for the first sync/)).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(20_000);
      });
      await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    } finally {
      jest.useRealTimers();
    }
  });

  it('can leave out its own heading when a dialog already has one', async () => {
    mockedApi.get.mockResolvedValue({ data: [] });
    render(<ConnectedCalendars hideIntro />);
    await screen.findByText(/No calendars connected yet/);
    expect(screen.queryByText('Connected calendars')).toBeNull();
  });
});

describe('sourceStatus', () => {
  const now = Date.now();

  it('waits until the first read', () => {
    expect(sourceStatus(source({ last_ok_at: null }), now).kind).toBe('waiting');
  });

  it('warns when the last good read is old, even without an error', () => {
    const status = sourceStatus(source({ last_ok_at: minutesAgo(45) }), now);
    expect(status.kind).toBe('warning');
  });

  it('turns an unknown error code into a general sentence', () => {
    const status = sourceStatus(source({ last_error: 'something_new' }), now);
    expect(status).toEqual(expect.objectContaining({ kind: 'warning' }));
  });
});
