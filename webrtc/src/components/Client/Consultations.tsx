// The client's My Consultations page: a one-line summary, a Ready-to-join card, an agenda
// grouped by what still needs the client's attention (Not confirmed yet, Upcoming, Past,
// Cancelled), a getting-started panel with "Find a lawyer" when the account has nothing booked
// yet, and a payment history. On the phone the same bookings sit under three pills: Upcoming,
// Completed and Cancelled.
//
// This runs when a client opens My Consultations. It goes wrong as: a warning "Could not load your
// consultations. Please refresh to try again.", the getting-started panel showing for a client who
// already has bookings (or not showing for one who doesn't), Join now missing when a session
// should be starting, a booking landing in the wrong agenda group, Load more missing or not adding
// older consultations, or a payment history that says "No payments yet. Completed consultations
// will appear here once settled." or shows an error because the payment server could not be reached.

import { useEffect, useMemo, useState } from 'react';
import { Box, Container, Typography, Button, Card, CardContent, Chip, CircularProgress, Alert, ToggleButton, ToggleButtonGroup } from '@mui/material';
import { useAppNavigate, useIsEmbedded } from '../../hooks/useAppNavigate';
import { ConsultationCard, type Consultation } from './Home';
import EmbedConsultationCard from './EmbedConsultationCard';
import ProBonoRequests from './ProBonoRequests';
import { embedTitleSx } from '../Routes/embedPatterns';
import { EmbedCardSkeletons } from '../Routes/EmbedSkeletons';
import { useMyConsultations } from './useMyConsultations';
import AgendaRow from './AgendaRow';
import { CollapsibleSection } from '../Utils/LawyerPrimitives';
import { PhonePager } from '../SuperAdmin/hostChrome';

// Five cards fit a phone screen; more turns the list into a long scroll.
const EMBED_PAGE_SIZE = 5;
import { paywallFetch } from '../Utils/paywallClient';
import JoinSessionPreview from '../Video/JoinSessionPreview';
import { usePageTitle } from '../Chat/unreadTitle';
import { historyServiceLabel, historyStatusLabel, type PaymentRail } from './historyServiceLabel';

/** "0h" / "45m" / "1h 45m" — split out so the summary line and tests agree on the wording,
 *  and so a bare "h" after an old-style zero (Cormorant Garamond's "0" reads as "o") is never
 *  the only digit shown; the page root also forces lining figures as a second layer. */
function formatAdviceTime(minutes: number): string {
  if (minutes <= 0) return '0h';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/**
 * Bookings page (`/consultations`) — real data from GET /db_api/my_client_bookings
 * via the shared useMyConsultations hook (also used by the Dashboard's upcoming-
 * conference ribbon, so both reflect one real fetch rather than two copies that
 * could drift). Uses the same ConsultationCard as Home.tsx's own strip so both
 * views render identically.
 */
// Shows the client's consultations grouped by status. The up-next card is the one ready to join;
// the agenda below it groups the rest into Not confirmed yet, Upcoming, Past and Cancelled,
// with past and cancelled paged a screen at a time. The summary line and Past/Cancelled counts
// use the server's totals, not just what has loaded. The payment history loads separately and can
// fail without hiding the rest.
export default function ConsultationsPage() {
  usePageTitle("My Consultations");
  const {
    consultations, completed: past, cancelled, totals, hasMore, loadMore, loadingMore,
    loading, error, refetch, resolveLawyerNames, lawyerNameFor,
  } = useMyConsultations({ history: true });
  const embedded = useIsEmbedded();
  const appNavigate = useAppNavigate();
  // Phone only: one list at a time instead of four stacked sections.
  const [tab, setTab] = useState<'upcoming' | 'completed' | 'cancelled'>('upcoming');
  const CardView = embedded ? EmbedConsultationCard : ConsultationCard;

  const upNext = useMemo(
    () => consultations.find(c => c.status === 'ready'),
    [consultations]
  );
  const scheduled = useMemo(
    () => consultations.filter(c => c.status === 'ready' || c.status === 'upcoming'),
    [consultations]
  );
  const pendingVerification = useMemo(
    () => consultations.filter(c => c.status === 'pending_verification'),
    [consultations]
  );
  // Everything scheduled except the one already shown in the Ready card, split by whether
  // the client is still waiting on their lawyer to answer a reschedule request.
  const restOfScheduled = useMemo(
    () => scheduled.filter(c => c.id !== upNext?.id),
    [scheduled, upNext]
  );
  const waitingRows = useMemo(
    () => [...pendingVerification, ...restOfScheduled.filter(c => c.pendingReschedule)],
    [pendingVerification, restOfScheduled]
  );
  const upcomingRows = useMemo(
    () => restOfScheduled.filter(c => !c.pendingReschedule),
    [restOfScheduled]
  );
  // Past and cancelled are paged, so their counts come from the server's totals; the loaded
  // rows are only a fallback for the moment before the totals arrive.
  const completedCount = totals?.completed ?? past.length;
  const cancelledCount = totals?.cancelled ?? cancelled.length;
  const [embedPageIndex, setEmbedPageIndex] = useState(0);
  const embedPage = useMemo(() => {
    const loaded = tab === 'upcoming' ? [...pendingVerification, ...scheduled]
      : tab === 'completed' ? past : cancelled;
    const total = tab === 'upcoming' ? loaded.length : tab === 'completed' ? completedCount : cancelledCount;
    const pages = Math.max(1, Math.ceil(total / EMBED_PAGE_SIZE));
    const page = Math.min(embedPageIndex, pages - 1);
    const end = (page + 1) * EMBED_PAGE_SIZE;
    return { items: loaded.slice(page * EMBED_PAGE_SIZE, end), total, pages, page, short: loaded.length < Math.min(total, end) };
  }, [tab, pendingVerification, scheduled, past, cancelled, completedCount, cancelledCount, embedPageIndex]);
  const historyTab = tab === 'upcoming' ? null : tab;
  const tabHasMore = historyTab !== null && hasMore[historyTab];
  const tabLoadingMore = historyTab !== null && loadingMore[historyTab];
  useEffect(() => {
    if (embedded && historyTab && embedPage.short && tabHasMore && !tabLoadingMore) void loadMore(historyTab);
  }, [embedded, historyTab, embedPage.short, tabHasMore, tabLoadingMore, loadMore]);
  const adviceMinutes = totals?.completedMinutes ?? past.reduce((sum, c) => sum + c.duration, 0);
  const adviceText = formatAdviceTime(adviceMinutes);
  const summaryText = [
    `${scheduled.length} upcoming`,
    ...(waitingRows.length > 0 ? [`${waitingRows.length} not confirmed yet`] : []),
    `${completedCount} completed`,
    `${adviceText} of advice so far`,
  ].join(' · ');
  // The getting-started panel replaces the agenda only once there is truly nothing: no active
  // booking, and neither history page has ever had anything in it.
  const isEmpty = !loading && consultations.length === 0 && completedCount === 0 && cancelledCount === 0;

  /** One row of GET /client-payments — both payment rails, newest first. */
  interface PaymentHistoryRow {
    id: string;
    lawyerName: string;
    service: string;
    date: string;
    status: string;
    amountSats: number;
  }
  interface ClientPaymentApiRow {
    id: string;
    rail: PaymentRail;
    lawyer_id: number;
    lawyer_npub: string | null;
    amount_sats: number;
    status: string;
    created_at: string;
  }

  const [payments, setPayments] = useState<ClientPaymentApiRow[]>([]);
  const [paymentsError, setPaymentsError] = useState<string | null>(null);

  // The paywall owns both rails, so this is one call rather than a join across two services.
  // Failure is surfaced but non-blocking: payment history is a supporting panel, and the
  // consultations above it must still render if the paywall is down.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await paywallFetch('/client-payments');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rows: ClientPaymentApiRow[] = await res.json();
        if (!cancelled) {
          setPayments(rows);
          resolveLawyerNames(rows.map((p) => p.lawyer_npub));
        }
      } catch (err) {
        // `paywallFetch` is raw fetch, not Axios, so there is no API error envelope for
        // `extractApiError` to narrow — same handling as GainPage's own fetch.
        console.error('[consultations] payment history failed:', err);
        if (!cancelled) setPaymentsError('Could not load payment history.');
      }
    })();
    return () => { cancelled = true; };
  }, [resolveLawyerNames]);

  // Each payment names its own lawyer by npub: the consultations are paged, so a payment for an
  // older one may have no loaded consultation to borrow a name from.
  const paymentHistory = useMemo<PaymentHistoryRow[]>(
    () => payments.map((p) => ({
      id: p.id,
      lawyerName:
        lawyerNameFor(p.lawyer_npub)
        ?? [...consultations, ...past, ...cancelled].find((c) => String(c.lawyerId) === String(p.lawyer_id))?.lawyerName
        ?? `Attorney #${p.lawyer_id}`,
      service: historyServiceLabel(p.rail),
      date: new Date(p.created_at).toLocaleDateString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric',
      }),
      status: p.status,
      amountSats: p.amount_sats,
    })),
    [payments, consultations, past, cancelled, lawyerNameFor]
  );

  return (
    <Box sx={{ minHeight: embedded ? 'auto' : '100vh', display: 'flex', flexDirection: 'column', fontVariantNumeric: 'lining-nums' }}>
      <Container maxWidth="lg" sx={{ py: embedded ? 2 : 4, px: embedded ? 2 : undefined, flex: 1 }}>
        {!embedded && <Typography variant="h4" sx={{ fontWeight: 700, mb: 3 }}>Your Consultations.</Typography>}

        {error && <Alert severity="warning" sx={{ mb: 3 }}>{error}</Alert>}

        {loading && embedded ? (
          <EmbedCardSkeletons count={4} height={76} />
        ) : loading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
            <CircularProgress />
          </Box>
        ) : (
          <>
            {embedded && <Typography component="h1" sx={[embedTitleSx, { mb: 2 }]}>Consultations</Typography>}
            {!embedded && <ProBonoRequests />}
            {embedded && (
              <ToggleButtonGroup
                exclusive
                fullWidth
                value={tab}
                onChange={(_, v) => { if (v) { setTab(v); setEmbedPageIndex(0); } }}
                aria-label="Consultation list"
                // The phone app's filter pills, not a segmented box.
                sx={{
                  mb: 2, gap: 1,
                  '& .MuiToggleButton-root': {
                    minHeight: 44, border: '1px solid', borderColor: 'divider', borderRadius: '999px !important', textTransform: 'none',
                    fontSize: 14, fontWeight: 500, color: 'text.primary',
                    '&.Mui-selected, &.Mui-selected:hover': { bgcolor: 'primary.main', color: 'primary.contrastText', borderColor: 'primary.main' },
                  },
                }}
              >
                <ToggleButton value="upcoming">Upcoming</ToggleButton>
                <ToggleButton value="completed">Completed</ToggleButton>
                <ToggleButton value="cancelled">Cancelled</ToggleButton>
              </ToggleButtonGroup>
            )}

            {/* Summary line: one sentence instead of the five-tile row it replaced. */}
            {!embedded && (
              <Typography data-testid="summary-line" variant="body2" color="text.secondary" sx={{ mb: 4 }}>
                {summaryText}
              </Typography>
            )}

            {embedded && (
              <Box sx={{ display: 'grid', gap: 1.75, mb: 4 }}>
                {embedPage.total === 0
                  ? <EmptyNote text={`No ${tab} consultations.`} />
                  : embedPage.items.map(c => <CardView key={c.id} consultation={c} onChanged={refetch} />)}
                <PhonePager page={embedPage.page} pageCount={embedPage.pages} onChange={setEmbedPageIndex} />
              </Box>
            )}
            {!embedded && (isEmpty ? (
              <EmptyGettingStarted onFindLawyer={() => appNavigate('/home')} />
            ) : (
              <>
                {upNext && <UpNextCard consultation={upNext} />}

                {/* Not confirmed yet: a payment still confirming on the network, plus a scheduled
                    booking with an open reschedule request. Hidden when there is nothing to wait on. */}
                {waitingRows.length > 0 && (
                  <Box data-testid="agenda-waiting" sx={{ mb: 4 }}>
                    <AgendaGroupHeading title="Not confirmed yet" count={waitingRows.length} />
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                      {waitingRows.map(c => <AgendaRow key={c.id} consultation={c} onChanged={refetch} />)}
                    </Box>
                  </Box>
                )}

                {/* Upcoming: scheduled bookings not already shown in the Ready card or Waiting. */}
                {upcomingRows.length > 0 && (
                  <Box data-testid="agenda-upcoming" sx={{ mb: 4 }}>
                    <AgendaGroupHeading title="Upcoming" count={upcomingRows.length} />
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                      {upcomingRows.map(c => <AgendaRow key={c.id} consultation={c} onChanged={refetch} />)}
                    </Box>
                  </Box>
                )}

                {/* Past: completed consultations, paged. Always shown, even empty, so a client
                    with nothing past yet still sees the section exists. */}
                <Box data-testid="agenda-past" sx={{ mb: 4 }}>
                  <AgendaGroupHeading title="Past" count={completedCount} />
                  {past.length === 0 ? (
                    <Typography variant="body2" color="text.secondary">Nothing here yet.</Typography>
                  ) : (
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                      {past.map(c => <AgendaRow key={c.id} consultation={c} onChanged={refetch} />)}
                    </Box>
                  )}
                  {hasMore.completed && (
                    <LoadMoreButton
                      remaining={completedCount - past.length}
                      loading={loadingMore.completed}
                      onClick={() => { void loadMore('completed'); }}
                    />
                  )}
                </Box>

                {/* Cancelled: its own group and its own paging, separate from Past, matching how
                    the server pages the two kinds of history. Hidden when there are none. */}
                {cancelledCount > 0 && (
                  <Box data-testid="agenda-cancelled" sx={{ mb: 4 }}>
                    <AgendaGroupHeading title="Cancelled" count={cancelledCount} />
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                      {cancelled.map(c => <AgendaRow key={c.id} consultation={c} onChanged={refetch} />)}
                    </Box>
                    {hasMore.cancelled && (
                      <LoadMoreButton
                        remaining={cancelledCount - cancelled.length}
                        loading={loadingMore.cancelled}
                        onClick={() => { void loadMore('cancelled'); }}
                      />
                    )}
                  </Box>
                )}
              </>
            ))}
          </>
        )}

        {/* Payment history — hidden by default, expandable. Ready for real payment data. */}
        <CollapsibleSection
          label="Payment History"
          description="Payments for your consultations."
          countLabel={paymentHistory.length > 0 ? `${paymentHistory.length} transaction${paymentHistory.length === 1 ? '' : 's'}` : 'None yet'}
        >
          {paymentsError ? (
            <Alert severity="warning" sx={{ my: 1 }}>{paymentsError}</Alert>
          ) : paymentHistory.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
              No payments yet. Completed consultations will appear here once settled.
            </Typography>
          ) : (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {paymentHistory.map((p) => (
                <Box
                  key={p.id}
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
                  <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 140, gap: 0.25 }}>
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      {p.lawyerName}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {p.service} · {p.date}
                    </Typography>
                  </Box>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, flexShrink: 0 }}>
                    <Chip
                      label={historyStatusLabel(p.status).label}
                      size="small"
                      color={historyStatusLabel(p.status).color}
                      sx={{ flexShrink: 0 }}
                    />
                    <Typography variant="body2" sx={{ fontWeight: 600, minWidth: 80, textAlign: 'right' }}>
                      {(p.amountSats || 0).toLocaleString()} sats
                    </Typography>
                  </Box>
                </Box>
              ))}
            </Box>
          )}
        </CollapsibleSection>
      </Container>
    </Box>
  );
}

/** "Load more" under a paged section; says how many are left when the total is known. */
function LoadMoreButton({ remaining, loading, onClick }: { remaining: number; loading: boolean; onClick: () => void }) {
  return (
    <Box sx={{ display: 'flex', justifyContent: 'center', mt: 2 }}>
      <Button variant="outlined" onClick={onClick} disabled={loading}>
        {loading ? 'Loading…' : remaining > 0 ? `Load more (${remaining} more)` : 'Load more'}
      </Button>
    </Box>
  );
}

/** Dashed placeholder for an empty phone-embed page (the full page's own empty state is
 *  `EmptyGettingStarted`, below — the embed stays a single short line since it has no room for
 *  the fuller panel). */
function EmptyNote({ text }: { text: string }) {
  return (
    <Box sx={{ textAlign: 'center', py: 2.75, px: 1.5, border: '1px dashed', borderColor: 'divider', borderRadius: 2, color: 'text.secondary', fontSize: 14 }}>
      {text}
    </Box>
  );
}

/** Section heading for one agenda group: name, its count, and a hairline that fills the rest
 *  of the row — the same pattern repeated for Waiting / Upcoming / Past / Cancelled. */
function AgendaGroupHeading({ title, count }: { title: string; count: number }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mb: 1.5 }}>
      <Typography variant="overline" color="text.secondary">{title}</Typography>
      <Typography variant="body2" color="text.secondary">{count}</Typography>
      <Box sx={{ flex: 1, height: '1px', bgcolor: 'divider' }} />
    </Box>
  );
}

/** Replaces the whole agenda when the account has never had a booking: a short explanation,
 *  Find a lawyer, and three cards previewing what each agenda group will hold once there's
 *  something to show — so "no bookings yet" reads as a starting point, not a dead end. */
function EmptyGettingStarted({ onFindLawyer }: { onFindLawyer: () => void }) {
  return (
    <Box data-testid="consultations-empty" sx={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Box
        sx={{
          border: '1px dashed', borderColor: 'divider', borderRadius: 2, p: 4,
          display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap',
        }}
      >
        <Box sx={{ flex: 1, minWidth: 240 }}>
          <Typography variant="h5" sx={{ fontWeight: 600, mb: 1 }}>Your first consultation starts here</Typography>
          <Typography variant="body2" color="text.secondary">
            Pick a lawyer and a time that suits you. Once it is booked and paid,
            it appears on this page, and the Join now button turns on five minutes before the start.
          </Typography>
        </Box>
        <Button
          variant="contained"
          onClick={onFindLawyer}
          sx={{ textTransform: 'none', fontWeight: 600, borderRadius: 999, px: 4, whiteSpace: 'nowrap' }}
        >
          Find a lawyer
        </Button>
      </Box>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' }, gap: 2 }}>
        <WhatYouWillSeeCard title="Not confirmed yet" text="Bookings whose payment is still confirming, and time changes you asked for." />
        <WhatYouWillSeeCard title="Upcoming" text="Confirmed sessions, with Reschedule and Cancel." />
        <WhatYouWillSeeCard title="Past" text="Completed and cancelled sessions, newest first." />
      </Box>
    </Box>
  );
}

function WhatYouWillSeeCard({ title, text }: { title: string; text: string }) {
  return (
    <Card>
      <CardContent>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 0.5 }}>{title}</Typography>
        <Typography variant="body2" color="text.secondary">{text}</Typography>
      </CardContent>
    </Card>
  );
}

/** "starts in 4 min" / "started 2 min ago" — only while a start time is known; the Ready card
 *  renders without it rather than guessing when the server hasn't given one. */
function formatCountdown(startTime: string | undefined): string | null {
  if (!startTime) return null;
  const start = new Date(startTime).getTime();
  if (Number.isNaN(start)) return null;
  const diffMin = Math.round((start - Date.now()) / 60_000);
  if (diffMin > 0) return `starts in ${diffMin} min`;
  if (diffMin < 0) return `started ${Math.abs(diffMin)} min ago`;
  return 'starting now';
}

/** Wide highlight card for the next ready-to-join session — distinct from the Dashboard's ribbon
 *  per the design brief: a left-accent-bordered card rather than a full-width teal bar. */
function UpNextCard({ consultation }: { consultation: Consultation }) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const countdown = formatCountdown(consultation.startTime);
  return (
    <Card data-testid="upnext-card" sx={{ mb: 4, borderLeft: '4px solid', borderLeftColor: 'primary.main' }}>
      <CardContent sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
        <Box
          sx={{
            width: 10,
            height: 10,
            borderRadius: '50%',
            bgcolor: 'primary.main',
            '@keyframes upNextPulse': {
              '0%': { opacity: 1 },
              '50%': { opacity: 0.3 },
              '100%': { opacity: 1 },
            },
            animation: 'upNextPulse 1.4s ease-in-out infinite',
          }}
        />
        <Box sx={{ flex: 1, minWidth: 200, fontVariantNumeric: 'lining-nums' }}>
          <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, flexWrap: 'wrap' }}>
            <Typography variant="overline" color="primary.main" sx={{ fontWeight: 700 }}>
              Ready to join
            </Typography>
            {countdown && (
              <Typography variant="caption" color="text.secondary">{countdown}</Typography>
            )}
          </Box>
          <Typography variant="h6" sx={{ fontWeight: 600 }}>{consultation.lawyerName}</Typography>
          <Typography variant="body2" color="text.secondary">
            {consultation.date} · {consultation.time}
          </Typography>
        </Box>
        <Button
          variant="contained"
          color="primary"
          sx={{ fontWeight: 600, px: 3, borderRadius: 999 }}
          disabled={!consultation.room}
          onClick={() => {
            if (!consultation.room) return;
            setPreviewOpen(true);
          }}
        >
          Join now
        </Button>
      </CardContent>
      {consultation.room && (
        <JoinSessionPreview
          open={previewOpen}
          room={consultation.room}
          counterpartName={consultation.lawyerName}
          date={consultation.date}
          time={consultation.time}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </Card>
  );
}
