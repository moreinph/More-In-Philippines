// Checks the lawyer's side of a hand-paid refund: the amount and where to send it, Copy, and
// "I have paid this refund", including the refusal when the refund can't be marked yet, that
// pressing it closes the refund straight away, and the record of who did what.

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material';
import api from '../../components/Utils/apiClient';
import RefundPayPanel, { type RelayedRefund } from '../../components/Admin/RefundPayPanel';
import { lightTheme } from '../../theme';

jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiError: (e: { response?: { data?: { error?: string } } }) => e?.response?.data?.error ?? 'failed',
  extractApiErrorCode: (e: { response?: { data?: { code?: string } } }) => e?.response?.data?.code,
}));

const mockedPost = (api as unknown as { post: jest.Mock }).post;

const base: RelayedRefund = {
  id: 7,
  slot_id: 42,
  status: 'pending',
  amount_sats: 50_000,
  original_rail: 'onchain',
  refund_destination: 'xbt1qdestination',
  settled_at: null,
  relayed: true,
};

const renderPanel = (
  overrides: Partial<RelayedRefund> = {},
  props: { onSettled?: jest.Mock; onClose?: jest.Mock } = {},
) =>
  render(
    <ThemeProvider theme={lightTheme}>
      <RefundPayPanel
        refund={{ ...base, ...overrides }}
        clientName="Maria Santos"
        onSettled={props.onSettled ?? jest.fn()}
        onClose={props.onClose}
      />
    </ThemeProvider>,
  );

const FORBIDDEN = /confirmed|verified|received/i;
const TXID = '3f9a1cdeadbeef00112233445566778899aabbccddeeff00112233445566c21e';
const PAID = 'I have paid this refund';

describe('RefundPayPanel', () => {
  beforeEach(() => mockedPost.mockReset());

  it('shows what is owed, the destination and both steps', () => {
    renderPanel();
    expect(screen.getByText('Refund owed')).toBeInTheDocument();
    expect(screen.getByText('50,000 sats')).toBeInTheDocument();
    expect(screen.getByText('xbt1qdestination')).toBeInTheDocument();
    expect(screen.getByText('Copy what Maria Santos gave and pay it from your own wallet or node.')).toBeInTheDocument();
    expect(screen.getByText('Once the payment has left your wallet, tell Maria Santos.')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(FORBIDDEN);
  });

  it.each(['onchain', 'lightning'])('says a %s refund is not checked, with no network wording', (rail) => {
    renderPanel({ original_rail: rail });
    expect(screen.getByText('MoreInLaw does not check the payment. Pressing this tells Maria Santos you paid.')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/network|watch/i);
  });

  it('copies the destination', async () => {
    const user = userEvent.setup();
    const writeText = jest.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('xbt1qdestination');
  });

  it('marks an on-chain refund as paid, which settles it', async () => {
    const onSettled = jest.fn();
    const marked = { ...base, status: 'settled', marked_paid_at: '2026-11-12T10:00:00Z', settled_at: '2026-11-12T10:00:00Z' };
    mockedPost.mockResolvedValueOnce({ data: marked });
    renderPanel({}, { onSettled });

    await userEvent.click(screen.getByRole('button', { name: PAID }));

    expect(mockedPost).toHaveBeenCalledWith('/db_api/refund/7/mark-paid');
    await waitFor(() => expect(onSettled).toHaveBeenCalledWith(marked));
  });

  it('explains a refusal and keeps the panel', async () => {
    const onSettled = jest.fn();
    mockedPost.mockRejectedValueOnce({ response: { status: 409, data: { error: 'no', code: 'REFUND_NOT_PAYABLE' } } });
    renderPanel({}, { onSettled });

    await userEvent.click(screen.getByRole('button', { name: PAID }));

    expect(await screen.findByText("This refund can't be marked as paid right now. Reopen it to see where it stands.")).toBeInTheDocument();
    expect(onSettled).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: PAID })).toBeInTheDocument();
  });

  it('says the client has not given a destination yet, with nothing to press', () => {
    renderPanel({ refund_destination: null, status: 'needs_client_destination' });
    expect(screen.getByText('Maria Santos has not said where to send it yet. You will be told when they do.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: PAID })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument();
  });

  it.each(['onchain', 'lightning'])('says a settled %s refund was marked as sent', (rail) => {
    renderPanel({ status: 'settled', original_rail: rail, settled_at: '2026-11-12T10:00:00Z' });
    expect(screen.getByText(/You marked this refund as sent/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: PAID })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(FORBIDDEN);
    expect(document.body.textContent).not.toMatch(/network/i);
  });

  // Wording round (X8/S6): the heading no longer says "owed" once it's sent.
  it('heads a sent refund Refund sent, and an open one Refund owed', () => {
    const { unmount } = renderPanel();
    expect(screen.getByText('Refund owed')).toBeInTheDocument();
    unmount();
    renderPanel({ status: 'settled', settled_at: '2026-11-12T10:00:00Z' });
    expect(screen.getByText('Refund sent')).toBeInTheDocument();
    expect(screen.queryByText('Refund owed')).not.toBeInTheDocument();
  });

  it('says Refunded with the transaction once the network confirmed it', () => {
    renderPanel({ status: 'settled', refund_txid: TXID, settled_at: '2026-11-12T15:02:00Z' });
    expect(screen.getByText('Refunded.')).toBeInTheDocument();
    expect(screen.getByText('3f9a1c…c21e')).toBeInTheDocument();
  });

  it('records who did what and when, only for steps that happened', () => {
    renderPanel({
      status: 'settled',
      refund_txid: TXID,
      destination_given_at: '2026-11-11T13:58:00Z',
      marked_paid_at: '2026-11-11T14:20:00Z',
      settled_at: '2026-11-11T15:02:00Z',
    });
    expect(screen.getByText('Record')).toBeInTheDocument();
    expect(screen.getByText(/Destination given by Maria Santos · /)).toBeInTheDocument();
    expect(screen.getByText(/Marked paid by you · /)).toBeInTheDocument();
    expect(screen.getByText(/Confirmed on the network · /)).toBeInTheDocument();
  });

  it('leaves out record lines for steps that have not happened', () => {
    renderPanel({ destination_given_at: '2026-11-11T13:58:00Z' });
    expect(screen.getByText(/Destination given by Maria Santos · /)).toBeInTheDocument();
    expect(screen.queryByText(/Marked paid by you/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Confirmed on the network/)).not.toBeInTheDocument();
  });

  it('offers Close only when given one', async () => {
    const onClose = jest.fn();
    const { unmount } = renderPanel({}, { onClose });
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
    unmount();
    renderPanel();
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
  });
});
