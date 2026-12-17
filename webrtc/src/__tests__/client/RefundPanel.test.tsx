// Checks the client's refund panel: the named step for each refund status, giving and changing
// where the refund goes, that a refund the lawyer marked paid is shown as sent with no network
// steps, the Okay that hides a sent refund for good in this browser, and that a refund the app
// verifies itself (the old Lightning flow) shows no panel at all.

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material';
import api from '../../components/Utils/apiClient';
import RefundPanel from '../../components/Client/RefundPanel';
import type { Consultation } from '../../components/Client/Home';
import { lightTheme } from '../../theme';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiError: (e: { response?: { data?: { error?: string } } }) => e?.response?.data?.error ?? 'failed',
  extractApiErrorCode: (e: { response?: { data?: { code?: string } } }) => e?.response?.data?.code,
}));

const mockedPost = (api as unknown as { post: jest.Mock }).post;

type Refund = NonNullable<Consultation['pendingRefund']>;
const base: Refund = {
  id: 7,
  status: 'needs_client_destination',
  amountSats: 50_000,
  originalRail: 'onchain',
  refundDestination: null,
  settledAt: null,
  relayed: true,
};

const panel = (overrides: Partial<Refund> = {}, onChanged = jest.fn()) => (
  <MemoryRouter>
    <ThemeProvider theme={lightTheme}>
      <RefundPanel refund={{ ...base, ...overrides }} lawyerName="Reyes" lawyerNpub="npub1reyes" onChanged={onChanged} />
    </ThemeProvider>
  </MemoryRouter>
);

const renderPanel = (overrides: Partial<Refund> = {}, onChanged = jest.fn()) => render(panel(overrides, onChanged));

const FORBIDDEN = /confirmed|verified|received/i;
const TXID = '3f9a1cdeadbeef00112233445566778899aabbccddeeff00112233445566c21e';
const ADDRESS = 'xbt1q7k2m8v4n9p3r5t7w0y2a4c6e8g0j2l4n6q8s9f2m';

describe('RefundPanel', () => {
  beforeEach(() => mockedPost.mockReset());
  afterEach(() => localStorage.clear());

  it('shows nothing for a refund the app verifies itself', () => {
    const { container } = renderPanel({ relayed: false });
    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing for a cancelled refund', () => {
    const { container } = renderPanel({ status: 'cancelled' });
    expect(container).toBeEmptyDOMElement();
  });

  it('names every step and marks the current one', () => {
    renderPanel();
    expect(screen.getByText('Where to send it')).toBeInTheDocument();
    expect(screen.getByText('Atty. Reyes sends it')).toBeInTheDocument();
    expect(screen.getByText('Refund sent')).toBeInTheDocument();
    expect(screen.getByText('Where to send it').closest('[aria-current="step"]')).not.toBeNull();
  });

  it('asks where to send it while no destination is given', () => {
    renderPanel();
    expect(screen.getByText(/Refund of/)).toHaveTextContent('Refund of 50,000 sats');
    expect(screen.getByLabelText('Refund address')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Send to Atty. Reyes' })).toBeDisabled();
    expect(screen.getByText('What happens next')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(FORBIDDEN);
  });

  it('asks for a Lightning invoice when the client paid over Lightning', () => {
    renderPanel({ originalRail: 'lightning' });
    expect(screen.getByLabelText('Lightning invoice')).toBeInTheDocument();
    expect(screen.getByText('An invoice for exactly 50,000 sats.')).toBeInTheDocument();
  });

  it('says the payment is still confirming, and still takes the destination', () => {
    renderPanel({ status: 'awaiting_original_confirmation' });
    expect(screen.getByText('Waiting for your payment to confirm.')).toBeInTheDocument();
    expect(screen.getByLabelText('Refund address')).toBeInTheDocument();
  });

  it('saves the destination and reloads', async () => {
    const onChanged = jest.fn();
    mockedPost.mockResolvedValueOnce({ data: { id: 7, status: 'pending' } });
    renderPanel({}, onChanged);

    await userEvent.type(screen.getByLabelText('Refund address'), 'xbt1qdest');
    await userEvent.click(screen.getByRole('button', { name: 'Send to Atty. Reyes' }));

    expect(mockedPost).toHaveBeenCalledWith('/db_api/refund/7/destination', { destination: 'xbt1qdest' });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('refuses a destination with spaces without asking the server', async () => {
    renderPanel();
    await userEvent.type(screen.getByLabelText('Refund address'), 'xbt1 qdest');
    await userEvent.click(screen.getByRole('button', { name: 'Send to Atty. Reyes' }));

    expect(mockedPost).not.toHaveBeenCalled();
    expect(screen.getByText('Enter it without spaces, up to 512 characters.')).toBeInTheDocument();
  });

  it("shows the server's refusal of a destination", async () => {
    mockedPost.mockRejectedValueOnce({ response: { status: 400, data: { error: 'bad', code: 'INVALID_DESTINATION' } } });
    renderPanel();
    await userEvent.type(screen.getByLabelText('Refund address'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Send to Atty. Reyes' }));

    expect(await screen.findByText('Enter it without spaces, up to 512 characters.')).toBeInTheDocument();
  });

  it('shows the stored destination while waiting for the lawyer, and lets it be changed', async () => {
    renderPanel({ status: 'pending', refundDestination: 'xbt1qstored' });
    expect(screen.getByText('Waiting for Atty. Reyes to send it.')).toBeInTheDocument();
    expect(screen.getByText('xbt1qstored')).toBeInTheDocument();
    expect(screen.getByText('Atty. Reyes sends it').closest('[aria-current="step"]')).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(screen.getByLabelText('Refund address')).toHaveValue('xbt1qstored');
    expect(document.body.textContent).not.toMatch(FORBIDDEN);
  });

  it('says the lawyer marked it as sent, and Okay hides it for good', async () => {
    const first = renderPanel({ status: 'settled', refundDestination: 'xbt1qstored', settledAt: '2026-11-12T10:00:00Z' });
    expect(screen.getByText(/Atty\. Reyes marked your refund of 50,000 sats as sent/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(FORBIDDEN);

    await userEvent.click(screen.getByRole('button', { name: 'Okay' }));
    expect(screen.queryByText(/marked your refund/)).not.toBeInTheDocument();

    first.unmount();
    const again = renderPanel({ status: 'settled', refundDestination: 'xbt1qstored' });
    expect(again.container).toBeEmptyDOMElement();
  });

  it('warns that only typos are checked, and the destination is passed on as typed', () => {
    renderPanel();
    expect(screen.getByText(/Check it carefully\. MoreInLaw only catches typos/)).toBeInTheDocument();
    expect(screen.queryByText(/does not check it/)).not.toBeInTheDocument();
  });

  it('shows the typo the server found in a pasted invoice (sweep F14)', async () => {
    mockedPost.mockRejectedValueOnce({ response: { status: 400, data: {
      error: 'That address or invoice has a typo in it. Copy it again from your wallet.', code: 'DESTINATION_TYPO' } } });
    renderPanel();
    await userEvent.type(screen.getByLabelText('Refund address'), 'bcrt1qbroken');
    await userEvent.click(screen.getByRole('button', { name: 'Send to Atty. Reyes' }));

    expect(await screen.findByText('That address or invoice has a typo in it. Copy it again from your wallet.')).toBeInTheDocument();
  });

  it.each(['onchain', 'lightning'])('says a %s refund is not watched, with no network steps', (rail) => {
    renderPanel({ originalRail: rail });
    expect(screen.getByText(/doesn't watch the payment/)).toBeInTheDocument();
    expect(screen.getByText(`You are told when Atty. Reyes has sent it.`)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/network|confirms/i);
  });

  it('shows an on-chain refund the lawyer marked paid as sent, with Okay and no network wording', () => {
    renderPanel({ status: 'settled', originalRail: 'onchain', refundDestination: ADDRESS, settledAt: '2026-11-12T10:00:00Z' });
    expect(screen.getByText('Refund sent').closest('[aria-current="step"]')).not.toBeNull();
    expect(screen.getByText(/Atty\. Reyes marked your refund of 50,000 sats as sent/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Okay' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/network|confirmations/i);
  });

  it('shows nothing for a refund still on a retired network-watch status', () => {
    const { container } = renderPanel({ status: 'marked_paid', refundDestination: ADDRESS });
    expect(container).toBeEmptyDOMElement();
  });

  it('says a watched refund has confirmed, with its transaction', () => {
    renderPanel({ status: 'settled', refundDestination: ADDRESS, refundTxid: TXID, settledAt: '2026-11-12T10:00:00Z' });
    expect(screen.getByText("Atty. Reyes's refund of 50,000 sats has confirmed.")).toBeInTheDocument();
    expect(screen.getByText('3f9a1c…c21e')).toBeInTheDocument();
    expect(screen.queryByText(/does not check the payment/)).not.toBeInTheDocument();
  });

  it('says how much arrived on an old watched refund when it was less than owed', () => {
    renderPanel({ status: 'settled', refundDestination: ADDRESS, refundTxid: TXID, receivedSats: 49_000, settledAt: '2026-11-12T10:00:00Z' });
    expect(screen.getByText('Received 49,000 of 50,000 sats.')).toBeInTheDocument();
  });
});
