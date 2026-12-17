// The bell sentences for the payment watcher (sweep F10): money that reached a lawyer but
// couldn't book, and a static payment that matched no booking. If these fail, a client is not
// told their payment will come back, or a lawyer doesn't learn money arrived with no booking.
import { render, screen } from '@testing-library/react';

import NotificationBody from '../../components/Client/NotificationBody';
import type { NotificationItem, NotificationType } from '../../components/Utils/notificationsApi';

jest.mock('../../components/Client/useLawyerDisplayName', () => ({
  useLawyerDisplayName: (npub?: string | null) => (npub === 'npub1client' ? 'Maria' : npub === 'npub1lawyer' ? 'Reyes' : null),
}));

const item = (notif_type: NotificationType, body: object): NotificationItem => ({
  id: 1, notif_type, title: 't', body: JSON.stringify(body), reference_id: 5, created_at: new Date().toISOString(), read_at: null,
});

it("tells the lawyer a client's payment couldn't book and is owed back", () => {
  render(<NotificationBody n={item('payment_stray', { client_npub: 'npub1client', amount_sats: 3000, refund: true })} />);
  expect(screen.getByText("Maria's payment of 3,000 sats reached you but couldn't book a time. Refund it once they say where to send it.")).toBeInTheDocument();
});

it('tells the client their payment couldn\'t book and how to get it back', () => {
  render(<NotificationBody n={item('payment_stray', { lawyer_npub: 'npub1lawyer', amount_sats: 3000 })} />);
  expect(screen.getByText("Your payment of 3,000 sats to Atty. Reyes arrived but couldn't book a time. You'll get it back: open Consultations and paste where to send it.")).toBeInTheDocument();
});

it('tells the lawyer a static payment matched no booking', () => {
  render(<NotificationBody n={item('payment_unmatched', { amount_sats: 50000, txid: 'ab'.repeat(32) })} />);
  expect(screen.getByText('50,000 sats reached your on-chain address but matched no booking. Refund whoever asks about it.')).toBeInTheDocument();
});
