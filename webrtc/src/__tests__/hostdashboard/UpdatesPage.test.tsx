import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import api from '../../components/Utils/apiClient';
import UpdatesPage from '../../components/SuperAdmin/Updates/UpdatesPage';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn() },
  extractApiError: jest.fn(() => 'The server said no'),
}));

const mockedApi = api as unknown as { get: jest.Mock };

const COMMAND = 'sudo /opt/moreinlaw/scripts/standard-setup/update.sh --web';
const BASE = {
  status: 'available',
  off_reason: null,
  running: 'v0.9.22',
  latest: 'v0.9.23',
  newer: [{ version: 'v0.9.23', notes: '# Highlights\n- **video:** one red Leave button' }],
  checked_at: '2026-12-14T09:00:00Z',
};

const serve = (over: Record<string, unknown>) =>
  mockedApi.get.mockResolvedValue({ data: { ...BASE, ...over } });

describe('UpdatesPage', () => {
  beforeEach(() => mockedApi.get.mockReset());

  it('shows the new version with its notes, and Copy puts the command on the clipboard', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    serve({
      newer: [
        { version: 'v0.9.23', notes: '# Highlights\n- **video:** one red Leave button' },
        { version: 'v0.9.22b', notes: null },
      ],
    });

    render(<UpdatesPage />);

    expect(await screen.findByText('MoreInLaw v0.9.23 is ready')).toBeInTheDocument();
    expect(screen.getByText('Update available')).toBeInTheDocument();
    expect(screen.getByText(/This server runs v0\.9\.22\./)).toBeInTheDocument();
    expect(screen.getByText('Highlights')).toBeInTheDocument();
    expect(screen.getByText('video:').tagName).toBe('STRONG');
    expect(screen.getByText(/one red Leave button/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /v0\.9\.22b/ }));
    expect(await screen.findByText('No release notes to show.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /copy/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(COMMAND));
  });

  it('keeps the update command when a check fails after an update was found', async () => {
    serve({ status: 'unreachable', checked_at: '2026-12-13T09:00:00Z' });

    render(<UpdatesPage />);

    expect(await screen.findByText(/Last reached/)).toBeInTheDocument();
    expect(screen.queryByText(/Checked/)).not.toBeInTheDocument();
    expect(screen.getByText(COMMAND)).toBeInTheDocument();
  });

  it('says how to copy by hand when the clipboard refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: jest.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    serve({});

    render(<UpdatesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /copy/i }));

    expect(await screen.findByText('Copy failed: select the command and copy it')).toBeInTheDocument();
  });

  it('says the server is on the latest version, without the update command', async () => {
    serve({ status: 'up_to_date', latest: 'v0.9.22', newer: [] });

    render(<UpdatesPage />);

    expect(await screen.findByText("You're on the latest version")).toBeInTheDocument();
    expect(screen.queryByText(COMMAND)).not.toBeInTheDocument();
  });

  it('explains in plain words why checks are off', async () => {
    serve({ status: 'off', off_reason: 'private_registry', latest: null, newer: [] });

    render(<UpdatesPage />);

    expect(await screen.findByText("This server can't check for updates")).toBeInTheDocument();
    expect(screen.getByText(/needs a sign-in/)).toBeInTheDocument();
    expect(screen.queryByText(COMMAND)).not.toBeInTheDocument();
  });

  it('still offers the update command on a test build', async () => {
    serve({ status: 'off', off_reason: 'not_a_release', running: 'v0.0.0-test.1', latest: null, newer: [] });

    render(<UpdatesPage />);

    expect(await screen.findByText(/test build \(v0\.0\.0-test\.1\)/)).toBeInTheDocument();
    expect(screen.getByText(COMMAND)).toBeInTheDocument();
  });

  it("shows the API's own error message when the request fails", async () => {
    mockedApi.get.mockRejectedValue(new Error('network down'));

    render(<UpdatesPage />);

    expect(await screen.findByText('The server said no')).toBeInTheDocument();
  });

  it('renders release notes as plain text, never as markup', async () => {
    serve({ newer: [{ version: 'v0.9.23', notes: '- <b>x</b> and <img src=x onerror=alert(1)>' }] });

    const { container } = render(<UpdatesPage />);

    expect(await screen.findByText(/<b>x<\/b>/)).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });
});
