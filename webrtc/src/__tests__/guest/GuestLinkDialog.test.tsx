import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import GuestLinkDialog from '../../components/Admin/GuestLinkDialog';
import api, { extractApiError } from '../../components/Utils/apiClient';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), delete: jest.fn() },
  extractApiError: jest.fn(() => 'error'),
}));

const mockedApi = api as unknown as { get: jest.Mock; post: jest.Mock; delete: jest.Mock };

describe('GuestLinkDialog', () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    mockedApi.post.mockReset();
    mockedApi.delete.mockReset();
    mockedApi.get.mockResolvedValue({ data: { links: [] } });
  });

  it('makes a link with the chosen lifetime and shows the full address to copy', async () => {
    mockedApi.post.mockResolvedValue({
      data: { id: 5, token: 'TOK', path: '/join/TOK', expires_at: '2026-11-06T09:00:00Z' },
    });
    const writeText = jest.fn();
    Object.assign(navigator, { clipboard: { writeText } });
    render(<GuestLinkDialog open onClose={() => {}} />);

    await userEvent.click(screen.getByRole('radio', { name: '1 hour' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create link' }));

    expect(mockedApi.post).toHaveBeenCalledWith('/api/guest_links', { expires_in_hours: 1 });
    const link = `${window.location.origin}/join/TOK`;
    expect(await screen.findByDisplayValue(link)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith(link);
    expect(screen.getByText(/anyone you want to meet/i)).toBeInTheDocument();
    expect(screen.queryByText(/one person/i)).not.toBeInTheDocument();
  });

  it("says why no link can be made while a client who paid is booked in the room", async () => {
    const refusal = 'This consultation is private to the client who booked it. Guest links are off until it ends.';
    mockedApi.post.mockRejectedValue({ response: { status: 409, data: { code: 'PAID_SESSION_PRIVATE', error: refusal } } });
    (extractApiError as jest.Mock).mockReturnValueOnce(refusal);
    render(<GuestLinkDialog open onClose={() => {}} />);

    await userEvent.click(screen.getByRole('button', { name: 'Create link' }));

    expect(await screen.findByText(refusal)).toBeInTheDocument();
  });

  it('defaults to 24 hours', async () => {
    mockedApi.post.mockResolvedValue({ data: { id: 5, token: 'T', path: '/join/T', expires_at: '2026-11-06T09:00:00Z' } });
    render(<GuestLinkDialog open onClose={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create link' }));
    expect(mockedApi.post).toHaveBeenCalledWith('/api/guest_links', { expires_in_hours: 24 });
  });

  it('lists open links with how many guests are in the room, and cancels one', async () => {
    mockedApi.get.mockResolvedValue({
      data: {
        links: [
          { id: 9, created_at: '2026-11-05T08:00:00Z', expires_at: '2026-11-06T08:00:00Z', guests_inside: 0 },
          { id: 10, created_at: '2026-11-05T09:00:00Z', expires_at: '2026-11-06T09:00:00Z', guests_inside: 2 },
        ],
      },
    });
    mockedApi.delete.mockResolvedValue({});
    render(<GuestLinkDialog open onClose={() => {}} />);

    expect(await screen.findByText('2 guests in the room')).toBeInTheDocument();
    const row = screen.getByText('No one has used it yet').closest('li') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Cancel link' }));

    expect(mockedApi.delete).toHaveBeenCalledWith('/api/guest_links/9');
  });

  it('says one guest in the singular', async () => {
    mockedApi.get.mockResolvedValue({
      data: { links: [{ id: 9, created_at: '2026-11-05T08:00:00Z', expires_at: '2026-11-06T08:00:00Z', guests_inside: 1 }] },
    });
    render(<GuestLinkDialog open onClose={() => {}} />);

    expect(await screen.findByText('1 guest in the room')).toBeInTheDocument();
  });
});
