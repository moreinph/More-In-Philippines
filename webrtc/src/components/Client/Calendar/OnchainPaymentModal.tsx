// OnchainPaymentModal.tsx
import { useState, useEffect, useRef } from 'react';
import confetti from 'canvas-confetti';
import {
  Dialog, DialogTitle, DialogContent, IconButton, Box, Typography, Card, CardContent,
  CardActionArea, Button, Stack, Alert, TextField, Checkbox, FormControlLabel,
  CircularProgress, LinearProgress, Link, InputAdornment,
  useMediaQuery, useTheme,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import CurrencyBitcoinIcon from '@mui/icons-material/CurrencyBitcoin';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import CheckIcon from '@mui/icons-material/Check';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import AccessTimeIcon from '@mui/icons-material/AccessTime';
import HistoryIcon from '@mui/icons-material/History';
import RefreshIcon from '@mui/icons-material/Refresh';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ErrorIcon from '@mui/icons-material/Error';
import { paywallFetch } from '../../Utils/paywallClient';

interface OnchainPaymentSuccessData {
  incoming_txid: string;
  amount_sats: number;
  confirmations: number;
}

interface OnchainPaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  lawyerId: string;
  lawyerNpub: string | null;
  onPaymentSuccess?: (data?: OnchainPaymentSuccessData) => Promise<void>;
  onOpenChat?: () => void;
}

interface OnchainPaymentResponse {
  id: number;
  address: string;
  qr_svg: string;
  message: string;
  expires_at: string;
}

interface PaymentStatusResponse {
  payment_id: number;
  address: string;
  amount_received_sats: number | null;
  lawyer_amount_sats: number | null;
  // BTCPay uses paid=true for "Settled" — does NOT return raw confirmation counts
  paid: boolean;
  confirmations: number | null;
  txid: string | null;
  status: 'waiting' | 'confirming' | 'paid' | 'expired' | 'forwarded';
  message: string;
  expires_at: string;
  expired: boolean;
}

// Removed 'forwarding' — paid=true jumps straight to success from user's perspective
type Step = 'agreement' | 'loading' | 'address-display' | 'checking' | 'confirming' | 'success' | 'expired' | 'history';

export default function OnchainPaymentModal({
  isOpen,
  onClose,
  lawyerId,
  onPaymentSuccess,
  onOpenChat,
}: OnchainPaymentModalProps) {
  const theme = useTheme();
  const isNarrow = useMediaQuery(theme.breakpoints.down('sm'));
  const [step, setStep] = useState<Step>('agreement');
  const [agreed, setAgreed] = useState(false);
  const [paymentData, setPaymentData] = useState<OnchainPaymentResponse | null>(null);
  const [status, setStatus] = useState<PaymentStatusResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [cameFromHistory, setCameFromHistory] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [timeRemaining, setTimeRemaining] = useState<string>('');
  const [previousPayments, setPreviousPayments] = useState<PaymentStatusResponse[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // Ref mirrors paymentData — fixes stale closure in polling/refresh
  const paymentDataRef = useRef<OnchainPaymentResponse | null>(null);
  const setPaymentDataSynced = (data: OnchainPaymentResponse | null) => {
    paymentDataRef.current = data;
    setPaymentData(data);
  };

  const calculateTimeRemaining = (expiresAt: string) => {
    const now = new Date();
    const expiry = new Date(expiresAt);
    const diff = expiry.getTime() - now.getTime();
    if (diff <= 0) return 'Expired';
    const hours = Math.floor(diff / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((diff % (1000 * 60)) / 1000);
    if (hours > 0) return `${hours}h ${minutes}m`;
    else if (minutes > 0) return `${minutes}m ${seconds}s`;
    else return `${seconds}s`;
  };

  useEffect(() => {
    if (!paymentData?.expires_at) return;
    const interval = setInterval(() => {
      const remaining = calculateTimeRemaining(paymentData.expires_at);
      setTimeRemaining(remaining);
      if (remaining === 'Expired' && (step === 'address-display' || step === 'checking')) {
        setStep('expired');
        clearInterval(interval);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [paymentData?.expires_at, step]);

  const triggerConfetti = () => {
    const duration = 3 * 1000;
    const animationEnd = Date.now() + duration;
    const defaults = { startVelocity: 30, spread: 360, ticks: 60, zIndex: 10000 };
    function randomInRange(min: number, max: number) { return Math.random() * (max - min) + min; }
    const interval = setInterval(function() {
      const timeLeft = animationEnd - Date.now();
      if (timeLeft <= 0) return clearInterval(interval);
      const particleCount = 50 * (timeLeft / duration);
      confetti({ ...defaults, particleCount, origin: { x: randomInRange(0.1, 0.3), y: Math.random() - 0.2 } });
      confetti({ ...defaults, particleCount, origin: { x: randomInRange(0.7, 0.9), y: Math.random() - 0.2 } });
    }, 250);
  };

  const createPayment = async () => {
    setStep('loading');
    setError(null);
    try {
      const response = await paywallFetch(`/generate-onchain-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lawyer_id: parseInt(lawyerId) })
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => null);
        console.error('generate-onchain-payment failed:', response.status, errorData);
        throw new Error(errorData?.error || 'Failed to create payment');
      }
      const data: OnchainPaymentResponse = await response.json();
      setPaymentDataSynced(data);
      setStep('address-display');
      startPolling(data.id);
      await doStatusCheck(data.id);
    } catch (err) {
      console.error('Onchain payment creation failed:', err);
      const message = err instanceof Error ? err.message : 'Failed to create payment';
      // The backend is expected to return short, display-safe messages already — this is
      // a defense-in-depth guard so an unexpected verbose/multi-line upstream leak never
      // reaches the UI; full detail is always in the console above regardless.
      const safeMessage =
        message.includes('\n') || message.length > 200
          ? 'Failed to create payment. Please try again or contact support.'
          : message;
      setError(safeMessage);
      // Go back to agreement so the error renders outside the paymentData guard
      setStep('agreement');
    }
  };

  const handleStatusData = async (data: PaymentStatusResponse) => {
    setStatus(data);

    if (data.expired && !data.txid) {
      stopPolling();
      setStep('expired');
      return;
    }

    if (data.txid) {
      // BTCPay paid=true means fully settled, so success shows at once.
      if (data.paid) {
        stopPolling();
        setStep('success');
        triggerConfetti();
        if (onPaymentSuccess) {
          try {
            await onPaymentSuccess({
              incoming_txid: data.txid || '',
              amount_sats: data.amount_received_sats || 0,
              confirmations: data.confirmations || 0,
            });
          } catch (err) { console.error('Error in onPaymentSuccess callback:', err); }
        }
        return;
      }

      // CONFIRMING: txid seen but not yet settled by BTCPay
      setStep('confirming');
      if (!pollRef.current) startPolling(paymentDataRef.current?.id);
    } else {
      setStep('address-display');
    }
  };

  // Core fetch — accepts paymentId directly, never reads from state
  const doStatusCheck = async (paymentId: number): Promise<void> => {
    const response = await paywallFetch(`/check-onchain-payment?payment_id=${paymentId}`);
    if (!response.ok) throw new Error('Failed to check payment status');
    const data: PaymentStatusResponse = await response.json();
    await handleStatusData(data);
  };

  // Reads from ref (always current), not from state (may be stale)
  const checkPaymentStatus = async () => {
    const id = paymentDataRef.current?.id;
    if (!id) return;
    setIsRefreshing(true);
    setError(null);
    try {
      await doStatusCheck(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to check status');
    } finally {
      setIsRefreshing(false);
    }
  };

  // Accepts explicit paymentId so the interval closure is never stale
  const startPolling = (paymentId?: number) => {
    if (pollRef.current) return;
    const id = paymentId ?? paymentDataRef.current?.id;
    if (!id) return;
    pollRef.current = setInterval(async () => {
      try {
        await doStatusCheck(id);
      } catch (err) {
        console.error('Polling error:', err);
      }
    }, 15000);
  };

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const fetchPreviousPayments = async () => {
    setLoadingHistory(true);
    try {
      const response = await paywallFetch(`/user-onchain-payments?lawyer_id=${lawyerId}&limit=1000`);
      if (response.ok) {
        const payments: PaymentStatusResponse[] = await response.json();
        setPreviousPayments(payments);
        setStep('history');
      } else {
        throw new Error('Failed to load payment history');
      }
    } catch (err) {
      console.error('Failed to fetch previous payments:', err);
      setError('Unable to load payment history. Please try again.');
    } finally {
      setLoadingHistory(false);
    }
  };

  const loadPaymentById = async (paymentId: number) => {
    setCameFromHistory(true);
    try {
      const response = await paywallFetch(`/check-onchain-payment?payment_id=${paymentId}`);
      if (response.ok) {
        const data: PaymentStatusResponse = await response.json();
        setPaymentDataSynced({
          id: data.payment_id,
          address: data.address,
          qr_svg: '',
          message: '',
          expires_at: data.expires_at
        });
        await handleStatusData(data);
      }
    } catch (err) {
      console.error('Failed to load payment:', err);
      setError('Failed to load payment details');
    }
  };

  const copyAddress = () => {
    if (paymentData) {
      navigator.clipboard.writeText(paymentData.address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleClose = () => {
    stopPolling();
    onClose();
  };

  useEffect(() => {
    if (isOpen) {
      setStep('agreement');
      setAgreed(false);
      setError(null);
      setCameFromHistory(false);
    } else {
      stopPolling();
      setStep('agreement');
      setPaymentDataSynced(null);
      setStatus(null);
      setError(null);
      setTimeRemaining('');
      setCameFromHistory(false);
    }
  }, [isOpen]);

  useEffect(() => {
    return () => stopPolling();
  }, []);

  if (!isOpen) return null;

  const canClose =
    step === 'agreement' ||
    step === 'history' ||
    step === 'success' ||
    step === 'expired' ||
    step === 'address-display' ||
    step === 'confirming';

  // Two-state progress bar: detected → confirmed
  const renderProgressBar = () => {
    if (!status?.txid) return null;
    const percentage = status.paid ? 100 : 33;
    const label = status.paid ? 'Payment Confirmed!' : 'Transaction Detected';
    const barColor: 'success' | 'primary' = status.paid ? 'success' : 'primary';

    return (
      <Box>
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 0.5 }}>
          <Typography variant="caption" sx={{ fontWeight: 600 }}>Status</Typography>
          <Typography variant="caption" color="text.secondary">{label}</Typography>
        </Box>
        <LinearProgress variant="determinate" value={percentage} color={barColor} sx={{ height: 8, borderRadius: 1 }} />
        <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 0.5 }}>
          <Typography variant="caption" color="text.secondary">Detected</Typography>
          <Typography variant="caption" color={status.paid ? 'success.main' : 'text.secondary'} sx={{ fontWeight: status.paid ? 600 : 400 }}>Confirmed</Typography>
        </Box>
      </Box>
    );
  };

  const renderRefreshButton = () => (
    <Button
      variant="contained"
      fullWidth
      onClick={checkPaymentStatus}
      disabled={isRefreshing}
      startIcon={isRefreshing ? <CircularProgress size={16} color="inherit" /> : <RefreshIcon />}
    >
      {isRefreshing ? 'Refreshing…' : 'Refresh Status'}
    </Button>
  );

  // Transaction-ID link, shared by confirming + success screens.
  const renderTxidLink = (txid: string) => (
    <Link
      href={`https://mempool.space/testnet/tx/${txid}`}
      target="_blank"
      rel="noopener noreferrer"
      sx={{
        display: 'flex', alignItems: 'center', gap: 0.5, fontFamily: 'monospace',
        fontSize: '0.72rem', wordBreak: 'break-all', border: 1, borderColor: 'divider',
        borderRadius: 1, p: 1, textDecoration: 'none', bgcolor: 'background.paper',
      }}
    >
      <Box component="span" sx={{ flex: 1 }}>{txid}</Box>
      <OpenInNewIcon sx={{ fontSize: 14, flexShrink: 0 }} />
    </Link>
  );

  // Show exactly 3 cards then scroll — 68px card + 8px gap each, plus half a 4th card as peek
  const CARD_HEIGHT = 68;
  const CARD_GAP = 8;
  const HISTORY_PREVIEW = 3;
  const historyMaxHeight = CARD_HEIGHT * HISTORY_PREVIEW + CARD_GAP * (HISTORY_PREVIEW - 1) + CARD_HEIGHT * 0.5;

  // Full screen on a phone — an on-chain address and its QR are unusable once a dialog is
  // margined down to ~296px.
  return (
    <Dialog open={isOpen} onClose={() => { if (canClose) handleClose(); }} maxWidth="sm" fullWidth fullScreen={isNarrow}>
      <DialogTitle sx={{ fontWeight: 700, pr: 6 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <CurrencyBitcoinIcon color="warning" />
          Bitcoin Payment
        </Box>
        <IconButton onClick={handleClose} disabled={!canClose} sx={{ position: 'absolute', right: 8, top: 8 }}>
          <CloseIcon />
        </IconButton>
      </DialogTitle>

      <DialogContent dividers>

        {/* HISTORY */}
        {step === 'history' && (
          <Stack spacing={2}>
            <Button startIcon={<ArrowBackIcon />} onClick={() => setStep('agreement')} sx={{ alignSelf: 'flex-start' }}>
              Back
            </Button>
            <Box sx={{ textAlign: 'center' }}>
              <HistoryIcon color="primary" sx={{ fontSize: 48, mb: 1 }} />
              <Typography variant="h6">Payment History</Typography>
              <Typography variant="body2" color="text.secondary">
                {previousPayments.length > 0
                  ? `${previousPayments.length} transaction${previousPayments.length !== 1 ? 's' : ''} found`
                  : 'Your Bitcoin payments for this lawyer'}
              </Typography>
            </Box>

            {loadingHistory ? (
              <Box sx={{ textAlign: 'center', py: 3 }}><CircularProgress /></Box>
            ) : previousPayments.length === 0 ? (
              <Alert severity="info">No previous payments found</Alert>
            ) : (
              <Stack spacing={1} sx={{ maxHeight: historyMaxHeight, overflowY: 'auto', pr: 0.5 }}>
                {previousPayments.map((payment) => {
                  const isPaid = payment.paid;
                  const accent = isPaid ? 'success.main' : payment.txid ? 'primary.main' : 'text.disabled';
                  return (
                    <Card key={payment.payment_id} variant="outlined" className="accent-edge" sx={{ borderLeft: 4, borderLeftColor: accent, flexShrink: 0 }}>
                      <CardActionArea onClick={() => loadPaymentById(payment.payment_id)}>
                        <CardContent sx={{ py: 1, px: 1.5, '&:last-child': { pb: 1 } }}>
                          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 0.5 }}>
                            <Typography variant="caption" sx={{ fontWeight: 600 }}>Payment #{payment.payment_id}</Typography>
                            <Typography
                              variant="caption"
                              sx={{ fontWeight: 600 }}
                              color={isPaid ? 'success.main' : payment.txid ? 'primary' : 'text.secondary'}
                            >
                              {isPaid ? '✓ Confirmed' : payment.txid ? 'Pending' : payment.status}
                            </Typography>
                          </Box>
                          {payment.amount_received_sats !== null && (
                            <Typography variant="caption" sx={{color:"text.secondary", display:"block"}}>{payment.amount_received_sats.toLocaleString()} sats</Typography>
                          )}
                          <Typography variant="caption" sx={{color:"text.secondary", display:"block", fontSize: 10 }}>
                            {payment.txid
                              ? `${payment.txid.substring(0, 20)}...`
                              : payment.address.substring(0, 20) + '...'}
                          </Typography>
                        </CardContent>
                      </CardActionArea>
                    </Card>
                  );
                })}
              </Stack>
            )}

            {previousPayments.length > HISTORY_PREVIEW && (
              <Typography variant="caption" color="text.secondary" align="center">
                ↑ Scroll to see all {previousPayments.length} transactions
              </Typography>
            )}

            <Stack spacing={1}>
              <Button
                variant="outlined"
                onClick={fetchPreviousPayments}
                disabled={loadingHistory}
                startIcon={loadingHistory ? <CircularProgress size={14} color="inherit" /> : <RefreshIcon />}
              >
                {loadingHistory ? 'Reloading…' : 'Reload History'}
              </Button>
              <Button variant="contained" onClick={() => setStep('agreement')}>Create New Payment</Button>
              <Button color="inherit" onClick={handleClose}>Close</Button>
            </Stack>
          </Stack>
        )}

        {/* AGREEMENT */}
        {step === 'agreement' && (
          <Stack spacing={2}>
            {error && <Alert severity="error">{error}</Alert>}
            <Typography variant="h6">User Agreement</Typography>
            <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5, maxHeight: 200, overflowY: 'auto' }}>
              <Typography component="ul" variant="body2" color="text.secondary" sx={{ pl: 2, m: 0 }}>
                <li>This is a Bitcoin on-chain payment</li>
                <li>Transactions are irreversible</li>
                <li>Network confirmation may take time</li>
                <li>No refunds after payment is sent</li>
                <li>This payment does not guarantee legal outcome</li>
              </Typography>
            </Box>
            <FormControlLabel
              control={<Checkbox checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />}
              label="I have read and agree to the terms above"
            />
            <Stack spacing={1}>
              <Button variant="contained" disabled={!agreed} onClick={() => createPayment()}>
                Agree &amp; Generate Address
              </Button>
              <Button
                variant="outlined"
                onClick={fetchPreviousPayments}
                disabled={loadingHistory}
                startIcon={loadingHistory ? <CircularProgress size={16} color="inherit" /> : <HistoryIcon />}
              >
                {loadingHistory ? 'Loading...' : 'View Previous Payments'}
              </Button>
              <Button color="inherit" onClick={handleClose}>Cancel</Button>
            </Stack>
          </Stack>
        )}

        {/* LOADING */}
        {step === 'loading' && (
          <Box sx={{ textAlign: 'center', py: 5 }}>
            <CircularProgress sx={{ mb: 2 }} />
            <Typography color="text.secondary">Generating Bitcoin address...</Typography>
          </Box>
        )}

        {/* ADDRESS DISPLAY */}
        {step === 'address-display' && paymentData && (
          <Stack spacing={2}>
            <Alert severity="warning" icon={<AccessTimeIcon />} sx={{ '& .MuiAlert-message': { width: '100%' } }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>Expires in:</Typography>
                <Typography variant="body2" sx={{ fontWeight: 700 }}>{timeRemaining}</Typography>
              </Box>
            </Alert>
            <Alert severity="info">
              <strong>💡 Tip:</strong> You can safely close this window after sending payment. Check your payment status anytime by clicking "View Previous Payments".
            </Alert>
            <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 2, textAlign: 'center' }}>
              <div dangerouslySetInnerHTML={{ __html: paymentData.qr_svg }} />
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>Scan with your Bitcoin wallet</Typography>
            </Box>
            <TextField
              label="Bitcoin Address (Testnet) — click to copy"
              value={paymentData.address}
              fullWidth
              size="small"
              onClick={copyAddress}
              title="Click to copy"
              sx={{ cursor: "pointer", "& .MuiInputBase-root, & input": { cursor: "pointer" } }}
              slotProps={{
                htmlInput: {
                  maxLength: 64,
                  readOnly: true,
                  style: { fontFamily: "monospace", fontSize: "0.75rem", cursor: "pointer" },
                },
                // endAdornment belongs on the OutlinedInput (`input` slot), NOT on the raw
                // <input> (`htmlInput`) — putting it there drops it and warns in the console.
                input: {
                  readOnly: true,
                  endAdornment: (
                    <InputAdornment position="end">
                      {copied ? <CheckIcon color="success" /> : <ContentCopyIcon fontSize="small" color="action" />}
                    </InputAdornment>
                  ),
                },
              }}
            />
            {copied && <Typography variant="body2" color="success.main" sx={{ fontWeight: 500 }}>✓ Address copied!</Typography>}
            <Button
              variant="contained"
              onClick={checkPaymentStatus}
              disabled={isRefreshing}
              startIcon={isRefreshing ? <CircularProgress size={16} color="inherit" /> : <RefreshIcon />}
            >
              {isRefreshing ? 'Checking…' : 'Check Payment Status'}
            </Button>
            {error && <Alert severity="error">{error}</Alert>}
          </Stack>
        )}

        {/* CHECKING */}
        {step === 'checking' && (
          <Box sx={{ textAlign: 'center', py: 5 }}>
            <CircularProgress sx={{ mb: 2 }} />
            <Typography color="text.secondary">Checking BTCPay Server...</Typography>
          </Box>
        )}

        {/* CONFIRMING — txid detected, waiting for BTCPay to settle */}
        {step === 'confirming' && status && (
          <Stack spacing={2}>
            {cameFromHistory && (
              <Button startIcon={<ArrowBackIcon />} onClick={() => { setCameFromHistory(false); setStep('history'); }} sx={{ alignSelf: 'flex-start' }}>
                Back to History
              </Button>
            )}
            <Box sx={{ textAlign: 'center' }}>
              <Box sx={{
                width: 64, height: 64, borderRadius: '50%', display: 'inline-flex',
                alignItems: 'center', justifyContent: 'center', mb: 1,
                bgcolor: error ? 'error.light' : 'primary.light',
              }}>
                {error
                  ? <ErrorIcon color="error" sx={{ fontSize: 32 }} />
                  : <AccessTimeIcon color="primary" sx={{ fontSize: 32 }} />}
              </Box>
              <Typography variant="h6" color={error ? 'error' : 'text.primary'}>
                {error ? 'Payment Issue Detected' : 'Transaction Detected'}
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {error ? 'Checking this payment failed. Try Refresh.' : 'Waiting for network confirmation…'}
              </Typography>
            </Box>
            {!error && (
              <Alert severity="info">
                <strong>💡 You can close this window!</strong> Your payment is being processed. Check back anytime via "View Previous Payments".
              </Alert>
            )}
            {renderProgressBar()}
            <Card variant="outlined">
              <CardContent>
                <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1.5 }}>Payment Details</Typography>
                {status.amount_received_sats !== null && (
                  <Box sx={{ mb: 1.5 }}>
                    <Typography variant="caption" sx={{color:"text.secondary", display:"block"}}>Amount Received:</Typography>
                    <Typography variant="body2" color="primary" sx={{ fontWeight: 600 }}>{status.amount_received_sats.toLocaleString()} sats</Typography>
                  </Box>
                )}
                {status.txid && (
                  <Box>
                    <Typography variant="caption" sx={{ color:"text.secondary", display:"block", mb: 0.5 }}>Transaction ID:</Typography>
                    {renderTxidLink(status.txid)}
                  </Box>
                )}
              </CardContent>
            </Card>
            {error && (
              <Alert severity="error" icon={<ErrorIcon />}>
                <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>{error}</Typography>
              </Alert>
            )}
            {renderRefreshButton()}
            <Button color="inherit" onClick={handleClose}>Close</Button>
          </Stack>
        )}

        {/* SUCCESS — paid=true from BTCPay */}
        {step === 'success' && status && (
          <Box sx={{ textAlign: 'center' }}>
            {cameFromHistory && (
              <Box sx={{ textAlign: 'left', mb: 1 }}>
                <Button startIcon={<ArrowBackIcon />} onClick={() => { setCameFromHistory(false); setStep('history'); }}>
                  Back to History
                </Button>
              </Box>
            )}
            <CheckCircleIcon color="success" sx={{ fontSize: 64, mb: 1 }} />
            <Typography variant="h5" color="success.main" sx={{ fontWeight: 700, mb: 0.5 }}>Payment Successful!</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>Your payment has been confirmed</Typography>
            {renderProgressBar()}
            <Alert severity="success" sx={{ textAlign: 'left', mt: 2, mb: 2 }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>Payment Confirmed</Typography>
              {status.amount_received_sats !== null && (
                <Box sx={{ mb: 1 }}>
                  <Typography variant="caption" sx={{ color:"text.secondary", display:"block" }}>Amount Received:</Typography>
                  <Typography variant="body2"  sx={{ color:"primary", fontWeight: 700 }}>{status.amount_received_sats.toLocaleString()} sats</Typography>
                </Box>
              )}
              {status.txid && (
                <Box>
                  <Typography variant="caption" sx={{ color:"text.secondary", display:"block", mb: 0.5 }}>Your Payment TXID:</Typography>
                  {renderTxidLink(status.txid)}
                </Box>
              )}
            </Alert>
            <Stack spacing={1}>
              <Button variant="contained" onClick={() => { handleClose(); onOpenChat?.(); }}>💬 Message Lawyer</Button>
              <Button variant="outlined" onClick={handleClose}>📅 Pick a Booking Slot</Button>
            </Stack>
          </Box>
        )}

        {/* EXPIRED */}
        {step === 'expired' && (
          <Box sx={{ textAlign: 'center' }}>
            {cameFromHistory && (
              <Box sx={{ textAlign: 'left', mb: 1 }}>
                <Button startIcon={<ArrowBackIcon />} onClick={() => { setCameFromHistory(false); setStep('history'); }}>
                  Back to History
                </Button>
              </Box>
            )}
            <ErrorIcon color="error" sx={{ fontSize: 64, mb: 1 }} />
            <Typography variant="h5" color="error" sx={{ fontWeight: 700, mb: 0.5 }}>Payment Expired</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              This payment address has expired without receiving funds
            </Typography>
            <Stack spacing={1}>
              <Button
                variant="contained"
                onClick={() => { setAgreed(false); setPaymentDataSynced(null); setStatus(null); setError(null); setStep('agreement'); }}
              >Create New Payment</Button>
              <Button color="inherit" onClick={handleClose}>Cancel</Button>
            </Stack>
          </Box>
        )}
      </DialogContent>
    </Dialog>
  );
}
