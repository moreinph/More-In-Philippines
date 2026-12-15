// The lawyer's Gain tab: the monthly pro bono quota and code generator, and a Payment Log of the
// five most recent on-chain payments.
//
// This runs when a lawyer opens the Gain tab. It goes wrong as: "Could not load your lawyer
// profile." (the account lookup failed, so nothing below it loads), the payment log showing an error
// such as "Failed to load payment history" because the payment server could not be reached, or
// "No payments yet." for a lawyer who was paid (only on-chain payments are listed, not Lightning).

import { useEffect, useState } from 'react';
import { Box, Container, Typography, Chip, Alert, Skeleton } from '@mui/material';
import api from '../../Utils/apiClient';
import { PAYWALL_SERVER_URL } from '../../../config/api';
import { CollapsibleSection } from '../../Utils/LawyerPrimitives';
import MonthlyProBonoCodeManager from '../../ProfileSettings/components/ProBonoCodeManager';
import { useIsEmbedded } from '../../../hooks/useAppNavigate';
import { embedRowsSx, embedSectionSx, embedTitleSx } from '../../Routes/embedPatterns';
import { usePageTitle } from '../../Chat/unreadTitle';
import { EmbedRowSkeletons } from '../../Routes/EmbedSkeletons';

interface OnchainPayment {
  payment_id: number;
  address: string;
  amount_received_sats: number;
  platform_fee_sats: number;
  lawyer_amount_sats: number;
  paid: boolean;
  txid: string | null;
  status: 'forwarded' | 'paid' | 'confirming' | 'expired' | 'waiting';
  expired: boolean;
  expires_at: string;
}

const STATUS_TONE: Record<OnchainPayment['status'], string> = {
  forwarded: 'success.main',
  paid: 'info.main',
  confirming: 'warning.main',
  expired: 'text.secondary',
  waiting: 'text.secondary',
};

const STATUS_COLOR: Record<OnchainPayment['status'], 'success' | 'info' | 'warning' | 'default'> = {
  forwarded: 'success',
  paid: 'info',
  confirming: 'warning',
  expired: 'default',
  waiting: 'default',
};

/**
 * Gain tab — pro-bono quota/generator and payment log. Per the Lawyer View
 * brief's non-negotiable rule: no total-earnings figure anywhere, ever — this
 * page never sums `lawyer_amount_sats`.
 *
 * The pro-bono generator reuses the real, already backend-wired
 * `MonthlyProBonoCodeManager`, the only place codes are generated.
 *
 * The payment log is real data from `GET /user-onchain-payments` (paywall
 * server), capped server-side at the 5 most recent — no fabricated rows, no
 * Lightning-invoice history (no list endpoint exists for that yet).
 */
// Shows pro bono codes and the lawyer's recent on-chain payments. The payment log is read from the
// payment server, so it can fail on its own while the rest of the page loads.
export default function GainPage() {
  usePageTitle("Gain");
  const embedded = useIsEmbedded();
  const [lawyerId, setLawyerId] = useState<number | null>(null);
  const [payments, setPayments] = useState<OnchainPayment[]>([]);
  const [paymentsLoading, setPaymentsLoading] = useState(true);
  const [paymentsError, setPaymentsError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const { data } = await api.get('/db_api/user');
        const user = data.user;
        if (!mounted) return;
        setLawyerId(user.id);
      } catch (err) {
        console.warn('Could not load lawyer profile for Gain tab', err);
      }
    })();
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (lawyerId === null) return;
    let mounted = true;
    (async () => {
      setPaymentsLoading(true);
      setPaymentsError(null);
      try {
        const res = await fetch(`${PAYWALL_SERVER_URL}/user-onchain-payments?lawyer_id=${lawyerId}`);
        if (!res.ok) throw new Error('Failed to load payment history');
        const rows: OnchainPayment[] = await res.json();
        if (mounted) setPayments(rows);
      } catch (err) {
        if (mounted) setPaymentsError(err instanceof Error ? err.message : 'Failed to load payment history');
      } finally {
        if (mounted) setPaymentsLoading(false);
      }
    })();
    return () => { mounted = false; };
  }, [lawyerId]);

  return (
    <Box sx={{ minHeight: embedded ? 'auto' : '100vh', bgcolor: 'background.default', display: 'flex', flexDirection: 'column' }}>
      <Box sx={{ flex: 1, overflowY: 'auto' }}>
        <Container maxWidth={false} sx={{ maxWidth: 1100, py: embedded ? 2 : { xs: 3, md: 4 }, px: embedded ? 2 : undefined }}>
          {embedded && <Typography component="h1" sx={[embedTitleSx, { mb: 1 }]}>Gain</Typography>}
          {!embedded && <>
          <Typography variant="caption" color="text.secondary" sx={{ textTransform: 'uppercase', letterSpacing: '0.18em' }}>
            Payout &amp; Pro Bono
          </Typography>
          <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: '2.3rem', mt: 0.5, mb: 3 }}>
            Gain
          </Typography>
          </>}

          {/* Pro-bono quota + generator — real, reused from Profile settings */}
          <Box sx={{ mb: 4 }}>
            {embedded ? (
              <Typography component="h2" sx={[embedSectionSx, { mb: 1 }]}>Pro Bono</Typography>
            ) : (
              <Typography variant="overline" color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
                Pro Bono
              </Typography>
            )}
            {lawyerId !== null ? (
              <MonthlyProBonoCodeManager lawyerId={lawyerId} />
            ) : (
              <Alert severity="warning">Could not load your lawyer profile.</Alert>
            )}
          </Box>


          {/* Discreet payment log — collapsed by default, no aggregate/total
              ever rendered, per the brief's non-negotiable rule. */}
          {embedded ? (
            <Box component="section" role="region" aria-label="Payment Log" sx={{ display: 'grid', gap: 1 }}>
              <Typography component="h2" sx={[embedSectionSx, { mt: 0 }]}>Payment Log · latest 5</Typography>
              {paymentsLoading ? (
                <EmbedRowSkeletons count={2} />
              ) : paymentsError ? (
                <Alert severity="error">{paymentsError}</Alert>
              ) : payments.length === 0 ? (
                <Typography variant="body2" color="text.secondary">No payments yet.</Typography>
              ) : (
                <Box sx={embedRowsSx}>
                  {payments.map((p) => (
                    <Box key={p.payment_id} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minHeight: 56, py: 1 }}>
                      <Box sx={{ flex: 1, minWidth: 0 }}>
                        <Typography sx={{ fontSize: 13, fontWeight: 600, color: STATUS_TONE[p.status], textTransform: 'capitalize' }}>{p.status}</Typography>
                        <Typography noWrap sx={{ fontFamily: '"DM Mono", monospace', fontSize: 12, color: 'text.secondary' }}>
                          {p.txid || '—'}
                        </Typography>
                      </Box>
                      <Typography sx={{ fontFamily: '"DM Mono", monospace', fontSize: 15, fontWeight: 500, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                        {p.lawyer_amount_sats.toLocaleString()} sats
                      </Typography>
                    </Box>
                  ))}
                </Box>
              )}
              <Typography variant="body2" color="text.secondary">
                Your consultation payments forwarded to your account. No running total is shown, by design.
              </Typography>
            </Box>
          ) : (
          <CollapsibleSection
            label="Payment Log"
            description="Your 5 most recent on-chain payments."
            countLabel={paymentsLoading ? '…' : `${payments.length} payment${payments.length === 1 ? '' : 's'}`}
          >
            {paymentsLoading ? (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {[0, 1].map((i) => <Skeleton key={i} variant="rectangular" height={46} sx={{ borderRadius: 1 }} />)}
              </Box>
            ) : paymentsError ? (
              <Alert severity="error">{paymentsError}</Alert>
            ) : payments.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
                No payments yet.
              </Typography>
            ) : (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {payments.map((p) => (
                  <Box
                    key={p.payment_id}
                    sx={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: 1.25,
                      p: '10px 12px',
                      border: '1px solid',
                      borderColor: 'divider',
                      borderRadius: 1,
                    }}
                  >
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, flexShrink: 0 }}>
                      <Chip label={p.status} size="small" color={STATUS_COLOR[p.status]} sx={{ flexShrink: 0, textTransform: 'capitalize' }} />
                      <Typography variant="body2" sx={{ fontWeight: 600, flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                        {p.lawyer_amount_sats.toLocaleString()} sats
                      </Typography>
                    </Box>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      noWrap
                      sx={{ flex: 1, minWidth: 120, fontFamily: 'monospace' }}
                    >
                      {p.txid || '—'}
                    </Typography>
                  </Box>
                ))}
              </Box>
            )}
          </CollapsibleSection>
          )}
        </Container>
      </Box>
    </Box>
  );
}
