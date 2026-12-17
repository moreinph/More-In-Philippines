// Lets a client pay for a consultation with a pro bono code or with Bitcoin: XBTPay over
// Lightning or on-chain, or from their own wallet to the lawyer's address. When it fails, the
// client sees no way to pay or an error instead of the QR, or isn't booked after paying.
// This runs when the user picks a time and continues to payment.
import { useState, useEffect, useRef, type ReactNode } from "react";
import axios from "axios";
import {
	Dialog, DialogTitle, DialogContent, IconButton, Box, Typography, Card,
	Button, Stack, Alert, AlertTitle, TextField, Checkbox,
	FormControlLabel, CircularProgress, LinearProgress, Divider, Radio,
	useMediaQuery, useTheme,
} from "@mui/material";
import { alpha } from "@mui/material/styles";
import CloseIcon from "@mui/icons-material/Close";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutlined";
import EventBusyIcon from "@mui/icons-material/EventBusy";
import BoltIcon from "@mui/icons-material/Bolt";
import CurrencyBitcoinIcon from "@mui/icons-material/CurrencyBitcoin";
import VolunteerActivismIcon from "@mui/icons-material/VolunteerActivism";
// PAYMENT_GATE
import {
	PAYMENTS_ENABLED, PAYMENTS_DISABLED_TITLE, PAYMENTS_DISABLED_BODY, NO_BOOKING_ROUTE_BODY,
} from "./paymentsGate";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import ErrorIcon from "@mui/icons-material/Error";
import api, { extractApiError, extractApiErrorCode } from "../../Utils/apiClient";
import { paywallFetch } from "../../Utils/paywallClient";
import { isProBonoCodeFormat, normaliseProBonoCode } from "../../Utils/proBonoCode";
import ProBonoCodeBoxes from "./ProBonoCodeBoxes";
import { PendingPayment, type XbtpayInvoice, type Bolt12Invoice, type BridgeInvoice, persistPendingPayment, updatePendingPayment, clearPendingPayment, isLightningResumable, type PaymentMethod } from "./pendingPayment";
import LightningPaymentModal, { type LightningInvoiceResponse } from "./LightningPaymentModal";
import PaymentReturnView from "./PaymentReturnView";
import PhoneMethodChoice from "./PhoneMethodChoice";
import XbtpayPaymentView from "./XbtpayPaymentView";
import Bolt12PaymentView from "./Bolt12PaymentView";
import BridgePaymentView, { type BridgeState } from "./BridgePaymentView";
import SwapHorizIcon from "@mui/icons-material/SwapHoriz";
import StaticPaymentView, { type OnchainStaticInfo } from "./StaticPaymentView";
import { PaymentPaidView, PaymentSeenView } from "./PaymentOutcomeViews";
import { THICK_BAR } from "./paymentQrStyle";
import { Notice, PinnedFooter } from "./paymentScreenParts";
import { useEmbedSheetTitle } from "../../Routes/embedSheetTitle";


interface PaymentModalProps {
	isOpen: boolean;
	onClose: () => void;
    /** `method` is "bolt12" while paying a Lightning offer, so the page can label it. */
    onStepChange?: (step: PaymentStep, method?: string | null) => void;
    onSlotReleased?: () => void;
	lawyerId: string;
	lawyerNpub?: string | null; //NEW: persisted so the return page can message the lawyer
	/** Whether this lawyer holds an active verification badge. Unbadged lawyers
	 *  cannot distribute pro bono codes server-side, so the "Pro Bono Code"
	 *  payment method is hidden entirely when false. Defaults to false (fail
	 *  closed) for callers that haven't been updated to pass it. */
	lawyerBadged?: boolean;
	selectedDate: Date | null;
	timeSlotDisplay: string;
	slotStartTime: Date | null;
	slotEndTime: Date | null;
    resume?: PendingPayment | null;
	/** `paid` is set for a Bitcoin payment, so a phone host can show what was paid. */
	onPaymentSuccess?: (paid?: PaidSummary) => Promise<void>;
	/** Render inline as page content instead of a Dialog. The booking page shows
	 *  payment as its own steps (matching its schedule step) rather than an overlay;
	 *  the legacy calendar keeps the dialog. Same flow either way — only the shell
	 *  differs, so there is still one payment implementation. */
	embedded?: boolean;
	/** Phone (/app) layout of the method choice: radio cards, a Change action and a pinned
	 *  main button. Also keeps the choice up when payments are off, so the paid route shows
	 *  as disabled instead of the step being skipped. */
	phoneChoice?: boolean;
	/** The "Request pro bono" route of the phone choice; the host page owns where it goes. */
	onRequestProBono?: () => void;
	/**
	 * A pro-bono code to redeem without asking. Set when the client arrived from their
	 * "pro bono approved" notification, which already carries the code the approval reserved
	 * for them — so the payment-method choice and the code input are both skipped and the
	 * booking completes on its own.
	 *
	 * Deliberately runs the same `validateMonthlyProBonoCode` path a typed code takes, rather
	 * than a second copy of the paywall sequence. A rejection falls back to `probono-entry`
	 * with the code filled in and the server's reason shown, which is also what covers a stale
	 * notification.
	 */
	autoProBonoCode?: string | null;
	/**
	 * The paywall refused the code at the moment of redeeming it (spent in another tab, say).
	 * The parent drops its handed-over code so a remount does not try the spent one again.
	 */
	onProBonoCodeRefused?: () => void;
}

/** `confirming`: an on-chain payment seen but not yet in a block; the booking already stands. */
export type PaidSummary = { amountSats: number | null; paidVia: "onchain" | "lightning" | "bolt12" | "bridge" | null; confirming?: boolean };

interface GenerateResponse {
	id: number;
	checkout_url: string;
	/** "static" when the paywall runs ONCHAIN_PAYMENT_MODE=static: pay the lawyer's own address
	 * the exact amount below, inline, instead of opening a BTCPay checkout. */
	mode?: "static" | "xbtpay" | "btcpay" | "bolt12" | "bridge";
	address?: string | null;
	amount_sats?: number;
	fee_sats?: number;
	amount_btc?: string;
	bip21?: string | null;
	qr_svg?: string | null;
	/** Lightning offer: the lni1 invoice fetched from the lawyer's offer (`qr_svg` is its QR). */
	invoice?: string;
	payment_hash?: string;
	expires_at?: string;
	/** Bridge: what the lawyer receives in XBT, and the bridge's fee on top (client pays both). */
	lawyer_receives_sats?: number;
	bridge_fee_sats?: number;
}

/** GET /onchain-options: which routes work for this lawyer. `bridgeReason` is why the bridge is
 * greyed out right now (offline, fee out of its limits); null when it simply isn't set up. */
interface OnchainOptions { xbtpay: boolean; static: boolean; bolt12: boolean; bridge: boolean; bridgeReason: string | null }

/** The 60 s price from a lawyer's bridge is fixed by the bridge, so the pay screen renews it by
 * itself for this long (dev7, 2026-12-10), then asks the client to get a new price. */
const BRIDGE_WINDOW_MS = 150_000;
/** The error screen's heading when a payment never got going (the usual cause). */
const START_FAILED = "Payment didn't start";

/** The pay screen's quote from a generate or status reply; null when a field is missing. */
function bridgeFrom(d: { invoice?: string; qr_svg?: string | null; amount_sats?: number; lawyer_receives_sats?: number; bridge_fee_sats?: number; payment_hash?: string; expires_at?: string }): BridgeInvoice | null {
	if (!d.invoice || !d.qr_svg || typeof d.amount_sats !== "number" || typeof d.lawyer_receives_sats !== "number") return null;
	return {
		invoice: d.invoice, qrSvg: d.qr_svg, amountSats: d.amount_sats, lawyerReceivesSats: d.lawyer_receives_sats,
		bridgeFeeSats: d.bridge_fee_sats ?? d.amount_sats - d.lawyer_receives_sats,
		paymentHash: d.payment_hash ?? "", expiresAt: d.expires_at ?? "",
	};
}


// REMOVED: InvoiceResponse - handled in BTCPay Server or the repurposed LightningPaymentModal

// REMOVED: Pending-invoice persistence


// REMOVED: VerifyResponse — no longer needed, BTCPay confirms automatically
// REMOVED: ValidateProBonoResponse - redundant with ValidateMonthlyProbonoResponse

interface ValidateMonthlyProBonoResponse {
	valid: boolean;
	message: string;
	code_id: number | null;
	restrictions?: {
		already_used_this_month: boolean;
		code_valid_for_month: string;
		current_month: string;
		can_use_now: boolean;
	};
}

// REMOVED: 'verification' and 'blocked' steps — BTCPay confirms automatically, no preimage needed
export type PaymentStep =
	| 'payment-choice'
	| 'btcpay-method' //new step: separates BTCPay choices (Lightning, On Chain) from Probono
	| 'terms'
	| 'lightning'
	| 'onchain-wait'
	//'redirecting'        // replaces qr-display
	| 'probono-entry'
	//'onchain-address'
	| 'return'
    | 'slot-unavailable'
	/** Redeeming a code the client never had to type — see `autoProBonoCode`. */
	| 'probono-auto'
	| 'success'
	| 'error';

/*interface OnchainPaymentResponse {
	id: number;
	address: string;
	qr_svg: string;
	message: string;
	expires_at: string;
}*/

interface OnchainStatusResponse {
	payment_id: number;
	address: string;
	amount_received_sats: number | null;
	paid: boolean;
	txid: string | null;
	/** `underpaid`: XBTPay saw a payment short of the fee; nothing is booked until the rest arrives. */
	status: 'waiting' | 'underpaid' | 'confirming' | 'paid' | 'expired' | 'forwarded' | 'funded' | 'settled' | 'refunded' | 'failed';
	amount_due_sats?: number;
	/** XBTPay only. For "lightning" `txid` is the payment hash, not a transaction. */
	paid_via?: 'onchain' | 'lightning' | 'bridge' | null;
	/** XBTPay: every transaction of a fee paid in more than one go (sweep F13). */
	references?: { txid: string; amount_sats: number }[];
	message: string;
	expires_at: string;
	expired: boolean;
	// Static-address payments only (see GenerateResponse.mode), plus "bolt12" for a resume.
	mode?: "static" | "bolt12" | "bridge";
	invoice?: string;
	lawyer_receives_sats?: number;
	bridge_fee_sats?: number;
	payment_hash?: string;
	amount_sats?: number;
	fee_sats?: number;
	amount_btc?: string;
	bip21?: string | null;
	qr_svg?: string | null;
}

/** Modal for booking a slot: Lightning invoice (QR/verify) or Pro Bono code; fetches user, invoice, validates and books. */
/** One radio card on the pro bono / Bitcoin step and the "Choose how to pay" step. */
function MethodCard({ name, checked, onPick, icon, title, about, points, disabled, notSetUp = false, note, outsideNote, compact = false }: {
	name: string; checked: boolean; onPick: () => void; icon: ReactNode; title: string; about: string; points: string[];
	/** The lawyer hasn't set this route up: greyed out and its words struck through. A route that is only
	 * closed for now (pro bono while logged out) is `disabled` alone, since the client can still open it. */
	disabled?: boolean; notSetUp?: boolean; note?: ReactNode; outsideNote?: ReactNode; compact?: boolean;
}) {
	const struck = notSetUp ? { textDecoration: "line-through" } : undefined;
	const card = (
		<Box
			component="label"
			sx={{
				display: "flex", alignItems: "flex-start", gap: 1.75, p: 2.5, borderRadius: 1,
				cursor: disabled || notSetUp ? "not-allowed" : "pointer", opacity: disabled || notSetUp ? 0.6 : 1,
				border: 1, borderColor: checked ? "primary.main" : (t) => alpha(t.palette.text.primary, t.palette.mode === "dark" ? 0.35 : 0.5),
				boxShadow: checked ? (t) => `0 0 0 1px ${t.palette.primary.main}` : "none",
				bgcolor: checked ? (t) => alpha(t.palette.primary.main, 0.06) : "background.paper",
			}}
		>
			<Radio checked={checked} onChange={onPick} name={name} disabled={disabled || notSetUp} sx={{ p: 0, mt: "2px", flex: "none" }} />
			<Box sx={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
				<Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
					{icon}
					<Typography component="span" sx={{ fontSize: 17, fontWeight: 600, ...struck }}>{title}</Typography>
				</Box>
				<Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.5, ...struck }}>{about}</Typography>
				{!compact && <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75, pt: 0.25 }}>
					{points.map((point) => (
						<Box key={point} sx={{ display: "flex", alignItems: "center", gap: 1 }}>
							<CheckCircleOutlineIcon aria-hidden color="success" sx={{ fontSize: 18 }} />
							<Typography variant="body2" sx={struck}>{point}</Typography>
						</Box>
					))}
				</Box>}
				{note}
			</Box>
		</Box>
	);
	if (!outsideNote) return card;
	// Below the border rather than inside, where the card's fading made the reason easy to miss.
	return (
		<Box sx={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
			{card}
			{outsideNote}
		</Box>
	);
}

export default function PaymentModal({
	isOpen,
	onClose,
    onStepChange,
    onSlotReleased,
	lawyerId,
	lawyerNpub,
	lawyerBadged = false,
	selectedDate,
	timeSlotDisplay,
	slotStartTime,
	slotEndTime,
    resume,
	onPaymentSuccess,
	embedded = false,
	phoneChoice = false,
	onRequestProBono,
	autoProBonoCode = null,
	onProBonoCodeRefused,
}: PaymentModalProps) {
	const theme = useTheme();
	const isNarrow = useMediaQuery(theme.breakpoints.down("sm"));
	// The phone layouts of the design: a full-screen dialog on a phone browser, the booking sheet
	// inside the app.
	const compact = isNarrow || phoneChoice;
	const pinBg = phoneChoice ? "background.default" : "background.paper";
	// Start on the applying screen when a code was handed to us, so the payment-method choice
	// never flashes up before being replaced.
	// PAYMENT_GATE: with payments off a pro bono code is the only route, so skip the choice.
	const normalStep: PaymentStep =
		!PAYMENTS_ENABLED && lawyerBadged && !phoneChoice ? 'probono-entry' : 'payment-choice';
	const [step, setStep] = useState<PaymentStep>(autoProBonoCode ? 'probono-auto' : normalStep);
	//const [invoiceData, setInvoiceData] = useState<InvoiceResponse | null>(null);
	// When a persisted invoice is rehydrated after a reload, its own display fields
	// (recorded at generation time) take precedence over the live props, since the
	// parent's selection state doesn't survive a reload.
	//const [resumed, setResumed] = useState<PendingInvoice | null>(null);
	// REMOVED: preimage state
	const [proBonoCode, setProBonoCode] = useState("");
	const [, setValidatedCodeId] = useState<number | null>(null);
	const [verifying, setVerifying] = useState(false);
	const [errorMessage, setErrorMessage] = useState("");
	// The error screen's heading names what went wrong (sweep X4), never a bare "Error".
	const [errorTitle, setErrorTitle] = useState(START_FAILED);
	const showError = (message: string, heading: string = START_FAILED) => {
		setErrorTitle(heading); setErrorMessage(message); setStep("error");
	};
	const [successMessage, setSuccessMessage] = useState("");
	// REMOVED: isBlocked, closeTimer states
	const [agreeToTerms, setAgreeToTerms] = useState(false);
	const [isProBono, setIsProBono] = useState(false);
	const [phoneMethod, setPhoneMethod] = useState<'code' | 'request' | 'pay' | null>(null);
	const [isOnchain, setIsOnchain] = useState(false);
	const [userId, setUserId] = useState<number | null>(null);
	const [returnCtx, setReturnCtx] = useState<PendingPayment | null>(null);
	// On-chain staged progress (mirrors the previous OnchainPaymentModal's
    const [slotProblem, setSlotProblem] = useState<'taken' | 'expired' | null>(null);
	// waiting → detected → confirmed feedback instead of a bare spinner).
	// 'seen': an XBTPay payment in the mempool, not yet confirmed. Nothing is booked: the time is
	// held until XBTPay counts it paid at 1 confirmation (sweep X2/X3).
	const [onchainStatus, setOnchainStatus] = useState<'waiting' | 'seen' | 'confirming' | 'settled'>('waiting');
	const [onchainTxid, setOnchainTxid] = useState<string | null>(null);
	const [onchainRefs, setOnchainRefs] = useState<{ txid: string; amountSats: number }[]>([]);
	const [onchainAmountSats, setOnchainAmountSats] = useState<number | null>(null);
	// Guards the one-time 0-conf booking + lawyer DM so repeated polls don't duplicate it.
	const onchainBookedRef = useRef(false);
	// Static-address mode: what to show while waiting, and what the booking must carry. The
	// refs are read inside the polling interval, where state would be stale.
	const [onchainStatic, setOnchainStatic] = useState<OnchainStaticInfo | null>(null);
	// XBTPay: the invoice shown inline, how it was paid, and which card was picked (null on a
	// resume or a retry that never saw the choice, so no `method` is sent and the paywall decides).
	const [xbtpayInvoice, setXbtpayInvoice] = useState<XbtpayInvoice | null>(null);
	const [xbtpayShort, setXbtpayShort] = useState<{ receivedSats: number; dueSats: number } | null>(null);
	const [bolt12Invoice, setBolt12Invoice] = useState<Bolt12Invoice | null>(null);
	const [bolt12Expired, setBolt12Expired] = useState(false);
	const [onchainPaidVia, setOnchainPaidVia] = useState<'onchain' | 'lightning' | 'bolt12' | 'bridge' | null>(null);
	const [bridgeInvoice, setBridgeInvoice] = useState<BridgeInvoice | null>(null);
	const [bridgeState, setBridgeState] = useState<BridgeState>('waiting');
	// When the client's 150 s of automatic renewals ends; 0 after a reload, so a resumed quote
	// that runs out asks for a new price instead of renewing unseen.
	const bridgeWindowEndRef = useRef(0);
	// Expiry of the quote on screen: a poll answer about an older quote must not renew again.
	const bridgeExpiresRef = useRef(0);
	const settledHandedOffRef = useRef(false);
	const [onchainMethod, setOnchainMethod] = useState<'xbtpay' | 'static' | 'bolt12' | 'bridge' | null>(null);
	const [coverChoice, setCoverChoice] = useState<'probono' | 'bitcoin' | null>(null);
	const [onchainOptions, setOnchainOptions] = useState<OnchainOptions | null>(null);
	const [optionsFailed, setOptionsFailed] = useState(false);
	const onchainStaticRef = useRef(false);
	const onchainPaymentIdRef = useRef<number | null>(null);
	// The hold reserve_slot returned, so the paywall can keep it once the payment is seen.
	const holdIdRef = useRef<number | null>(null);
    const lightningMetaRef = useRef<{ paymentTier?: string; lightningPaymentHash?: string }>({});

    // Once payment confirms we must NOT release the hold on close.
    const confirmedRef = useRef(false);
    const paymentStartedRef = useRef(false); // true once we've shown an invoice / opened a checkout

    // Effective booking context. On resume the parent's selection props are gone (a reload
    // wiped them), so the persisted record is the source of truth; live props otherwise.
    const ctxDateISO  = resume?.selectedDateISO ?? (selectedDate ? selectedDate.toISOString() : null);
    const ctxTimeSlot = resume?.timeSlotDisplay ?? timeSlotDisplay;
    const ctxStartISO = resume?.slotStartISO ?? (slotStartTime ? slotStartTime.toISOString() : null);
    const ctxEndISO   = resume?.slotEndISO   ?? (slotEndTime   ? slotEndTime.toISOString()   : null);
    // The calendar finds the time among the free slots, which a just-booked slot leaves, so keep
    // the last time we were given for the summary and the "You're booked" screen.
    const [lastTimeSlot, setLastTimeSlot] = useState(ctxTimeSlot);
    if (ctxTimeSlot && ctxTimeSlot !== lastTimeSlot) setLastTimeSlot(ctxTimeSlot);
    const bookingTime = ctxTimeSlot || lastTimeSlot;

    const releaseHold = () => {
        if (confirmedRef.current) return;        // paid — the hold is now a real booking
        if (paymentStartedRef.current) return;   // payment in flight elsewhere — keep holding the slot
        if (!ctxStartISO || !ctxEndISO) return;
        api.post("/db_api/release_slot", {
            lawyer_id: parseInt(lawyerId, 10),
            start_time: ctxStartISO,
            end_time: ctxEndISO,
        }).catch((e) => console.error("release_slot failed:", e));
    };

    // Only a hold this mount took is released on unmount: the header close, Back and leaving the
    // page skip handleClose, and an untaken hold here may be a resumed payment's (F6).
    const holdTakenRef = useRef(false);
    const releaseHoldRef = useRef(releaseHold);
    releaseHoldRef.current = releaseHold;
    useEffect(() => () => { if (holdTakenRef.current) releaseHoldRef.current(); }, []);


    // A resume has the invoice but not the choice, so either one means a Lightning offer.
    const payingByOffer = onchainMethod === 'bolt12' || bolt12Invoice !== null;
    const payingByBridge = onchainMethod === 'bridge' || bridgeInvoice !== null;
    useEffect(() => { onStepChange?.(step, payingByOffer ? 'bolt12' : payingByBridge ? 'bridge' : onchainMethod); }, [step, payingByOffer, payingByBridge, onchainMethod, onStepChange]);

    // The paywall says which Bitcoin routes this lawyer has; a card for one that doesn't work
    // would send the client into a payment that fails.
    const loadOnchainOptions = async () => {
        setOnchainOptions(null); setOptionsFailed(false);
        try {
            const r = await paywallFetch(`/onchain-options/${lawyerId}`);
            const o = await r.json();
            setOnchainOptions({
                xbtpay: o?.xbtpay === true, static: o?.static === true, bolt12: o?.bolt12 === true, bridge: o?.bridge === true,
                bridgeReason: typeof o?.bridge_reason_text === "string" ? o.bridge_reason_text : null,
            });
        } catch {
            setOptionsFailed(true);
        }
    };
    // The card selected on the choice step: the client's pick while that route still works,
    // else the first one on offer, so Continue always has something to continue with.
    // Preselect only when one route is open: with both, pre-ticking either would choose for
    // the client whether they pay.
    const canUseProBono = lawyerBadged && Boolean(userId);
    // Known only once the options load; until then (or if the check fails) Bitcoin stays open
    // and the next step says what is wrong.
    const noBitcoinRoute = onchainOptions !== null && !onchainOptions.xbtpay && !onchainOptions.static && !onchainOptions.bolt12 && !onchainOptions.bridge;
    const bitcoinOpen = PAYMENTS_ENABLED && !noBitcoinRoute;
    const chosenCover: 'probono' | 'bitcoin' | null =
        coverChoice === 'probono' && canUseProBono ? 'probono'
        : coverChoice === 'bitcoin' && bitcoinOpen ? 'bitcoin'
        : canUseProBono && !bitcoinOpen ? 'probono'
        : bitcoinOpen && !canUseProBono ? 'bitcoin'
        : null;
    // The bridge comes last: it costs the client the bridge's fee on top.
    const chosenMethod: 'xbtpay' | 'static' | 'bolt12' | 'bridge' | null =
        !onchainOptions ? null
        : onchainMethod && onchainOptions[onchainMethod] ? onchainMethod
        : onchainOptions.bolt12 ? 'bolt12'
        : onchainOptions.xbtpay ? 'xbtpay'
        : onchainOptions.static ? 'static'
        : onchainOptions.bridge ? 'bridge'
        : null;
    // Loaded on the first step too, so a route the lawyer never set up is greyed out there.
    useEffect(() => {
        if (isOpen && PAYMENTS_ENABLED && (step === 'btcpay-method' || step === 'payment-choice')) void loadOnchainOptions();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, step, lawyerId]);


    // Fetch the user ID when the modal opens (unchanged)
	useEffect(() => {
		const fetchUser = async () => {
			try {
				const { data } = await api.get(`/db_api/user`);
				if (data.user && data.user.id) {
					setUserId(data.user.id);
				}
			} catch (err) {
				console.error("Failed to fetch user for pro bono booking:", err);
			}
		};

		if (isOpen) {
			fetchUser();
		}
	}, [isOpen]);

    // Resume a payment the parent has validated (same lawyer, live TTL, real method).
    useEffect(() => {
        if (!isOpen || !resume) return;
        paymentStartedRef.current = true;   // a real payment exists → never release the hold
        if (resume.method === "onchain") {
            setIsProBono(false); setIsOnchain(true);
            setOnchainTxid(null); setOnchainAmountSats(null);
            setOnchainStatus("waiting"); setStep("onchain-wait");
            setXbtpayInvoice(resume.xbtpayInvoice ?? null);
            setBolt12Invoice(resume.bolt12Invoice ?? null);
            setBridgeInvoice(resume.bridgeInvoice ?? null); setBridgeState('waiting');
            onchainBookedRef.current = resume.booked === true;
            startOnchainPoll(resume.invoiceId);   // re-watch the same payment; no new one, no new tab
            return () => stopOnchainPoll();
        }
        // Lightning with a cached invoice: reopen straight into it, same as onchain above
        // — reusing the already-cached invoice, never calling reserve_slot/generate-invoice
        // again. Applies to every sub-tier (bolt11/manual-confirm), not just the ones that can
        // never auto-resolve — a dropped record leaves the hold intact but no UI left to finish
        // paying.
        if (resume.method === "lightning" && isLightningResumable(resume)) {
            setIsProBono(false); setIsOnchain(false);
            lightningMetaRef.current = {
                paymentTier: resume.paymentTier,
                lightningPaymentHash: resume.lightningPaymentHash,
            };
            setStep("lightning");
            return;
        }
        // No cached invoice to resume against (legacy record, or caching failed) — nothing
        // to render, so go straight to settle-or-expire.
        setReturnCtx(resume); setStep("return");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, resume]);

    // REMOVED: resumption QR code -> handled elsewhere

    // REMOVED: isBlocked auto-close timer effect
    // REMOVED: closeTimer cleanup effect

    // REMOVED: QR Code display logic and invoice fetching logic -> handled in BTCPay Server redirect

    // Build the booking context once, from live props (single source of truth for the in-modal path).
    const buildCtx = (method: PaymentMethod, invoiceId: number, checkoutUrl?: string): PendingPayment => ({
		lawyerId, method, invoiceId, isHire: false, lawyerNpub: lawyerNpub ?? null,
		checkoutUrl,
		selectedDateISO: ctxDateISO,
		timeSlotDisplay: ctxTimeSlot,
		slotStartISO: ctxStartISO,
		slotEndISO: ctxEndISO,
		createdAtISO: new Date().toISOString(),
		...(method === 'lightning' ? lightningMetaRef.current : {}),
	});


    /**
     * `overrideCode` lets the auto-redeem path (see `autoProBonoCode`) run without waiting a
     * render for `proBonoCode` state to land. Same function either way, so a typed code and a
     * handed-over one take exactly one path through the paywall.
     */
    const validateMonthlyProBonoCode = async (overrideCode?: string) => {
        if (verifying) return;
        const trimmedCode = (overrideCode ?? proBonoCode).trim();

        if (!isProBonoCodeFormat(trimmedCode)) {
        setErrorMessage("Invalid code format (expected XXXX-XXXX-XXXX-XXXX)");
        return;
        }

        if (!userId) {
        setErrorMessage("You must be logged in to use pro bono codes.");
        return;
        }

        setVerifying(true);
        setErrorMessage("");

        try {
        const response = await paywallFetch(`/validate-monthly-probono-code`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
            code: trimmedCode,
            lawyer_id: parseInt(lawyerId),
            user_id: userId,
            }),
        });

        const result: ValidateMonthlyProBonoResponse = await response.json();

        if (result.valid && result.code_id) {
            setValidatedCodeId(result.code_id);
            await bookSlotWithMonthlyProBono(trimmedCode);
        } else {
            let message = result.message;
            if (result.restrictions && !result.restrictions.can_use_now) {
                message += `\n\n💡 This code is for ${result.restrictions.code_valid_for_month}. Current month is ${result.restrictions.current_month}.`;
            }
            setErrorMessage(message);
        }
        } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : 'Failed to validate code');
        } finally {
        setVerifying(false);
        }
    };

    const bookSlotWithMonthlyProBono = async (code: string) => {
        try {
        const bookingId = await bookSlot(code);

        // The booking id lets the paywall confirm this booking as it redeems the code.
        const res = await paywallFetch(`/use-monthly-probono-code`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
            code,
            user_id: userId,
            booking_id: bookingId,
            }),
        });

        // `paywallFetch` is a bare fetch, so a refusal arrives as a response, not a throw. Without
        // this check a spent code still showed "confirmed" over a booking the paywall had cancelled.
        // The hold is only a real booking once the paywall accepted the code, hence the late flag.
        if (!res.ok) {
            const body = await res.json().catch(() => null) as { error?: string } | null;
            setErrorMessage(body?.error || "This pro bono code could not be used.");
            setIsProBono(false);
            setProBonoCode("");
            setValidatedCodeId(null);
            setStep(normalStep);
            onProBonoCodeRefused?.();
            return;
        }
        confirmedRef.current = true;

        setSuccessMessage("Pro bono booking confirmed! Your consultation is scheduled.");
        setStep('success');

        if (onPaymentSuccess) {
            try { await onPaymentSuccess(); } catch (err) { console.error(err); }
        }

        setTimeout(() => handleClose(), 10000);
        } catch (error) {
        showError(extractApiError(error), "Code not applied");
        }
    };

    /**
     * Redeem a code the client never typed. Fires once, on mount, when `autoProBonoCode` is
     * set — the ref guard matters because redeeming spends the code, so a re-fired effect
     * would spend a second one.
     *
     * On failure it drops to `probono-entry` with the code filled in: `validate` reports every
     * rejection as a 200 with `valid: false`, and the reason has to be visible rather than
     * leaving the client on a spinner. That fallback is also what covers a stale notification.
     */
    const autoRedeemRan = useRef(false);
    useEffect(() => {
        if (!isOpen || !autoProBonoCode || autoRedeemRan.current) return;
        // Nothing to book against — the caller should not have got here, but redeeming without
        // a slot would burn the code for nothing.
        if (!slotStartTime || !slotEndTime) return;
        // `userId` arrives from its own async fetch above. Waiting for it is load-bearing, not
        // defensive: firing first means `validate` bails at its logged-in guard while the ref
        // below has already been set, so the redemption would silently never happen again.
        if (!userId) return;

        autoRedeemRan.current = true;
        setProBonoCode(autoProBonoCode);
        setIsProBono(true);

        void (async () => {
            await validateMonthlyProBonoCode(autoProBonoCode);
            // `validate` signals failure only through `errorMessage`, so "did it move us off
            // this screen" is what distinguishes success from rejection here.
            setStep((s) => (s === 'probono-auto' ? 'probono-entry' : s));
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, autoProBonoCode, slotStartTime, slotEndTime, userId]);

    // REMOVED: validateProBonoCode
    // REMOVED: verifyPayment function — no preimage needed, BTCPay confirms server-side

    // Book the slot (used only by the in-modal Pro Bono flow now; BTCPay booking
    // happens on the /payment/return page after redirect).
    const bookSlot = async (probonoCode: string) => {
        //REMOVED: resume invoice -> now handled by the return page and calendar banner
        if (!ctxStartISO || !ctxEndISO) {
        console.error('Missing slot start or end time');
        return;
        }
        // UTC end-to-end: send proper UTC ISO strings (backend columns are now `timestamptz`).
        const { data } = await api.post<{ id?: number | null }>('/db_api/add_booked_slot', {
        start_time: ctxStartISO,
        end_time: ctxEndISO,
        lawyer_id: parseInt(lawyerId),
        // The server books an unpaid slot only against a code it checks itself.
        probono_code: probonoCode,
        });
        return data?.id ?? null;
    };



    const handleClose = () => {
        releaseHold();
        // The resets below lift releaseHold's guards, so the unmount must not release again.
        holdTakenRef.current = false;
        setStep('payment-choice');
        //setInvoiceData(null);
        setProBonoCode("");
        setValidatedCodeId(null);
        setErrorMessage("");
        setSuccessMessage("");
        setVerifying(false);
        setAgreeToTerms(false);
        setIsProBono(false);
        setIsOnchain(false);
        stopOnchainPoll();
        setOnchainStatus('waiting');
        setOnchainTxid(null);
        setOnchainAmountSats(null);
        onchainBookedRef.current = false;
        setOnchainStatic(null);
        setXbtpayInvoice(null);
        setXbtpayShort(null);
        setBolt12Invoice(null);
        setBolt12Expired(false);
        setOnchainPaidVia(null);
        setOnchainMethod(null);
        onchainStaticRef.current = false;
        onchainPaymentIdRef.current = null;
        holdIdRef.current = null;
        confirmedRef.current = false;
        paymentStartedRef.current = false;
        settledHandedOffRef.current = false;
        onClose();
        //window.location.reload();
    };

    // Explicit cancel: the user is abandoning this attempt, so drop the resume record and
    // free the hold immediately (the only case where a started payment releases its slot).
    const handleCancel = () => {
        paymentStartedRef.current = false;
        clearPendingPayment(lawyerId);
        handleClose();
    };


    // Re-arranged payment checkout into two branches: Lightning payment and BTCPay invoice/payment redirect to the hosted checkout.

    const handleProceedToPayment = async () => {
        if (!agreeToTerms) return;
        if (!ctxStartISO || !ctxEndISO) return;
        // Claim the slot when payment actually starts -> similar to concert ticket systems.
        try {
            const res = await api.post("/db_api/reserve_slot", {
                lawyer_id: parseInt(lawyerId, 10),
                start_time: ctxStartISO,
                end_time: ctxEndISO,
                payment_method: isOnchain ? "onchain" : "lightning",
            });
            if (res.data?.status === "already_booked") {
                showError("You've already booked this time slot.", "Already booked"); return;
            }
            holdIdRef.current = typeof res.data?.id === "number" ? res.data.id : null;
            holdTakenRef.current = true;
        } catch (err) {
            const status = axios.isAxiosError(err) ? err.response?.status : undefined;
            if (status === 409) { setSlotProblem("taken"); setStep("slot-unavailable"); return; }
            if (status === 400) { setSlotProblem("expired"); setStep("slot-unavailable"); return; }
            console.error("reserve_slot failed:", err);
            showError("Failed to reserve this slot. Please try again.");
            releaseHold();
            onSlotReleased?.();
            return;
        }
        if (isOnchain) startOnchainNewTab();
        else setStep('lightning');            // LightningPaymentModal mounts + generates invoice
        };

    // LIGHTNING: persist for resume when the invoice id arrives, then on paid → return view
    const onLightningInvoice = (invoiceId: number, paymentMethod: string, lightningPaymentHash: string, invoice: LightningInvoiceResponse) => {
        lightningMetaRef.current = {
            paymentTier: paymentMethod,
            lightningPaymentHash: lightningPaymentHash || undefined,
        };
        persistPendingPayment({ ...buildCtx('lightning', invoiceId), lightningInvoice: invoice });
    };

    const onLightningPaid = (invoiceId: number) => { confirmedRef.current = true; setReturnCtx(buildCtx('lightning', invoiceId)); setStep('return'); };

    // ON-CHAIN: open BTCPay in a NEW tab, poll in THIS tab, and surface a staged
    // waiting → detected → confirmed progress view (no bare, endless spinner).
    const onchainPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

    // Fire the booking + lawyer DM exactly once, as soon as BTCPay first sees the
    // transaction (0-conf). Full settlement still gates the lawyer payout on the
    // backend, but the client's slot is secured the moment the tx is detected.
    const completeOnchainBooking = async () => {
        if (onchainBookedRef.current) return;
        onchainBookedRef.current = true;
        if (ctxStartISO && ctxEndISO) {
            try {
                await api.post('/db_api/add_booked_slot', {
                    start_time: ctxStartISO,
                    end_time: ctxEndISO,
                    lawyer_id: parseInt(lawyerId),
                    // The backend checks this payment was seen and records it against the
                    // booking, in every mode: a cancelled booking finds its refund through it.
                    ...(onchainPaymentIdRef.current != null
                        ? { onchain_payment_id: onchainPaymentIdRef.current }
                        : {}),
                });
                confirmedRef.current = true;
                updatePendingPayment(lawyerId, { booked: true });
            } catch (e) {
                console.error('add_booked_slot failed (onchain 0-conf):', e);
                // 409 → the hold lapsed and someone else took the slot. The payment is real,
                // so keep polling it to settlement but tell the user their slot is gone.
                const status = axios.isAxiosError(e) ? e.response?.status : undefined;
                const code = extractApiErrorCode(e);
                // Sweep F18: the paywall's watcher booked this payment first (the page was
                // open), or already turned it into a refund. Neither is a slot someone took.
                if (code === 'PAYMENT_ALREADY_BOOKED') {
                    confirmedRef.current = true;
                    updatePendingPayment(lawyerId, { booked: true });
                } else if (code === 'PAYMENT_NOT_FOR_THIS_BOOKING') {
                    stopOnchainPoll();
                    clearPendingPayment(lawyerId);
                    showError(extractApiError(e), "Payment arrived late");
                }
                else if (status === 409) { setSlotProblem('taken'); setStep('slot-unavailable'); }
                // 400 → the backend hasn't recorded the payment as seen yet. Let the next
                // poll try again rather than leaving the slot unbooked.
                else if (status === 400) { onchainBookedRef.current = false; }
            }
        }
    };

    // Watch an existing on-chain payment. Used both by a fresh checkout and by resume,
    // which must NOT create a second payment.
    const startOnchainPoll = (paymentId: number) => {
        stopOnchainPoll();
        onchainPaymentIdRef.current = paymentId;
        onchainPollRef.current = setInterval(async () => {
        try {
            const r = await paywallFetch(`/check-onchain-payment?payment_id=${paymentId}`);
            const s: OnchainStatusResponse = await r.json();
            if (s.mode === 'static') {
                onchainStaticRef.current = true;
                onchainPaymentIdRef.current = paymentId;
                // After a reload the modal reopens with nothing to show; the poll brings it back.
                if (s.qr_svg && s.bip21 && typeof s.amount_sats === 'number') {
                    const info: OnchainStaticInfo = {
                        address: s.address, amountSats: s.amount_sats, amountBtc: s.amount_btc ?? "", feeSats: s.fee_sats ?? null,
                        bip21: s.bip21, qrSvg: s.qr_svg, expiresAt: s.expires_at,
                    };
                    setOnchainStatic((prev) => prev ?? info);
                }
            }
            if (s.mode === 'bolt12' && s.invoice && s.qr_svg && typeof s.amount_sats === 'number') {
                const restored: Bolt12Invoice = {
                    invoice: s.invoice, qrSvg: s.qr_svg, amountSats: s.amount_sats,
                    paymentHash: s.payment_hash ?? "", expiresAt: s.expires_at,
                };
                setBolt12Invoice((prev) => prev ?? restored);
            }
            if (s.mode === 'bridge') {
                const restored = bridgeFrom(s);
                if (restored) setBridgeInvoice((prev) => prev ?? restored);
                if (s.status === 'funded') setBridgeState('funded');
                if (s.status === 'refunded' || s.status === 'failed') {
                    stopOnchainPoll();
                    clearPendingPayment(lawyerId);
                    if (s.status === 'refunded') setBridgeState('refunded');
                    else showError("The lawyer's bridge couldn't complete this payment. Try again or choose another way to pay.", "Payment didn't complete");
                    paymentStartedRef.current = false;
                    releaseHold();
                    onSlotReleased?.();
                    return;
                }
                if (s.expired === true && !s.txid && Date.now() >= bridgeExpiresRef.current) {
                    stopOnchainPoll();
                    // A late payment can't land on the old price: the bridge refuses it and gives it back.
                    if (Date.now() < bridgeWindowEndRef.current) void newBridgeQuote(false);
                    else {
                        clearPendingPayment(lawyerId); setBridgeState('expired');
                        paymentStartedRef.current = false;
                        releaseHold();
                        onSlotReleased?.();
                    }
                    return;
                }
            }
            if (s.status === 'underpaid' && typeof s.amount_received_sats === 'number' && typeof s.amount_due_sats === 'number') {
                const due = s.amount_due_sats;
                setXbtpayShort({ receivedSats: s.amount_received_sats, dueSats: due });
                setXbtpayInvoice((prev) => prev && {
                    ...prev, amountSats: due, amountBtc: (due / 100_000_000).toFixed(8),
                    bip21: s.bip21 ?? prev.bip21, qrSvg: s.qr_svg ?? prev.qrSvg,
                });
                setOnchainStatus('waiting');
                return;
            }
            if (s.txid) {
                // Transaction detected — BTCPay has seen it (may still be 0-conf).
                setOnchainTxid(s.txid);
                if (Array.isArray(s.references)) setOnchainRefs(s.references.map((r) => ({ txid: r.txid, amountSats: r.amount_sats })));
                // A receipt-checked offer payment reads "lightning" on the server, like XBTPay's.
                setOnchainPaidVia(s.mode === 'bolt12' ? 'bolt12' : s.mode === 'bridge' ? 'bridge' : s.paid_via ?? null);
                // For the bridge, amount_received_sats is what the lawyer got in XBT; the client paid the quote.
                if (s.mode === 'bridge' && typeof s.amount_sats === 'number') setOnchainAmountSats(s.amount_sats);
                else if (typeof s.amount_received_sats === 'number') setOnchainAmountSats(s.amount_received_sats);
                // XBTPay seen but not paid: a mempool payment can still be replaced, so it books
                // nothing yet; the server refuses it too (sweep X2/X3). The static route has its
                // own watcher, which confirms a booking made on sight only once the payment is.
                const xbtpay = !onchainStaticRef.current && s.mode !== 'bolt12' && s.mode !== 'bridge';
                if (xbtpay && s.paid !== true) { setOnchainStatus('seen'); return; }
                await completeOnchainBooking();
                if (s.paid === true) {
                    setOnchainStatus('settled');
                    stopOnchainPoll();
                    clearPendingPayment(lawyerId);   // settled → must never resume again
                }
                else setOnchainStatus('confirming');
            } else if (s.expired === true && s.mode === 'bolt12') {
                // A receipt still proves payment after expiry (the paywall accepts it), and only
                // the client can bring it, so the receipt box stays and the record is kept.
                setBolt12Expired(true);
            } else if (s.expired === true) {
                stopOnchainPoll();
                clearPendingPayment(lawyerId);
                // A payment the server saw keeps its hold: release_slot refuses those itself.
                paymentStartedRef.current = false;
                releaseHold();
                onSlotReleased?.();
                const arrived = s.amount_received_sats ?? 0;
                showError(arrived > 0
                    ? `This invoice expired. ${arrived.toLocaleString()} sats reached the lawyer's XBTPay store; contact the lawyer about them.`
                    : "Payment expired before any transaction was detected.", "Payment expired");
            } else {
                setOnchainStatus('waiting');
            }
        } catch { /* transient */ }
        }, 5000);
    };

    const startOnchainNewTab = async () => {
    setStep('onchain-wait'); setErrorMessage("");
    setOnchainStatus('waiting'); setOnchainTxid(null); setOnchainAmountSats(null);
    onchainBookedRef.current = false;
    setOnchainPaidVia(null); setXbtpayInvoice(null); setXbtpayShort(null); setBolt12Invoice(null); setBolt12Expired(false);
    setBridgeInvoice(null); setBridgeState('waiting');
    if (onchainMethod === 'bridge') bridgeWindowEndRef.current = Date.now() + BRIDGE_WINDOW_MS;
    try {
        // IMPORTANT: do NOT pass a /payment/return redirect for the new tab — the ORIGINAL
        // tab is the single source of truth for booking, avoiding a cross-tab double-book.
        const res = await paywallFetch(`/generate-onchain-payment`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            lawyer_id: parseInt(lawyerId),
            ...(holdIdRef.current != null ? { slot_id: holdIdRef.current } : {}),
            ...(onchainMethod ? { method: onchainMethod } : {}),
        }),
        });
        if (!res.ok) throw new Error((await res.json()).error || "Failed to create payment");
        const data: GenerateResponse = await res.json();

        // Static mode: pay the lawyer's own address from any wallet, shown right here. No
        // second tab, so nothing to reopen.
        if (data.mode === "static") {
            if (!data.address || !data.bip21 || !data.qr_svg || typeof data.amount_sats !== "number") {
                throw new Error("The payment details are incomplete. Please try again.");
            }
            onchainStaticRef.current = true;
            onchainPaymentIdRef.current = data.id;
            setOnchainStatic({
                address: data.address, amountSats: data.amount_sats, amountBtc: data.amount_btc ?? "", feeSats: data.fee_sats ?? null,
                bip21: data.bip21, qrSvg: data.qr_svg, expiresAt: data.expires_at ?? "",
            });
            persistPendingPayment(buildCtx('onchain', data.id));
            paymentStartedRef.current = true;
            startOnchainPoll(data.id);
            return;
        }

        // XBTPay: paid right here, by QR or invoice from the client's own wallet. No checkout
        // page and no second tab, so the poll below is the only thing watching it.
        if (data.mode === "xbtpay") {
            if (!data.address || !data.qr_svg || typeof data.amount_sats !== "number") {
                throw new Error("The payment details are incomplete. Please try again.");
            }
            const invoice: XbtpayInvoice = {
                address: data.address ?? null, bip21: data.bip21 ?? null, qrSvg: data.qr_svg ?? null,
                amountSats: data.amount_sats, amountBtc: data.amount_btc ?? "", feeSats: data.fee_sats ?? data.amount_sats,
                expiresAt: data.expires_at ?? "",
            };
            setXbtpayInvoice(invoice);
            persistPendingPayment({ ...buildCtx('onchain', data.id), xbtpayInvoice: invoice });
            paymentStartedRef.current = true;
            startOnchainPoll(data.id);
            return;
        }

        // Lightning offer: the client pays the lawyer's node and pastes the receipt here; the
        // poll still runs so a reload, or a second tab, sees the row once it is paid.
        if (data.mode === "bolt12") {
            if (!data.invoice || !data.qr_svg || typeof data.amount_sats !== "number") {
                throw new Error("The payment details are incomplete. Please try again.");
            }
            const invoice: Bolt12Invoice = {
                invoice: data.invoice, qrSvg: data.qr_svg, amountSats: data.amount_sats,
                paymentHash: data.payment_hash ?? "", expiresAt: data.expires_at ?? "",
            };
            onchainPaymentIdRef.current = data.id;
            setBolt12Invoice(invoice);
            persistPendingPayment({ ...buildCtx('onchain', data.id), bolt12Invoice: invoice });
            paymentStartedRef.current = true;
            startOnchainPoll(data.id);
            return;
        }

        if (data.mode === "bridge") {
            const invoice = bridgeFrom(data);
            if (!invoice) throw new Error("The payment details are incomplete. Please try again.");
            showBridgeQuote(data.id, invoice);
            return;
        }

        if (!data.checkout_url) throw new Error("BTCPay did not return a checkout URL");

        persistPendingPayment(buildCtx('onchain', data.id, data.checkout_url));
        window.open(data.checkout_url, "_blank", "noopener,noreferrer");
        paymentStartedRef.current = true;

        startOnchainPoll(data.id);
    } catch (e) {
        showError(e instanceof Error ? e.message : "Failed to start checkout");
        // No payment exists, so nothing can claim the slot: free it for another way to pay (F6).
        releaseHold();
        onSlotReleased?.();
    }
    };

    const showBridgeQuote = (paymentId: number, invoice: BridgeInvoice) => {
        onchainPaymentIdRef.current = paymentId;
        bridgeExpiresRef.current = Date.parse(invoice.expiresAt) || 0;
        setBridgeInvoice(invoice);
        setBridgeState('waiting');
        persistPendingPayment({ ...buildCtx('onchain', paymentId), bridgeInvoice: invoice });
        paymentStartedRef.current = true;
        startOnchainPoll(paymentId);
    };

    // A renewal inside the window keeps the screen; "Get a new price" starts a fresh window.
    const newBridgeQuote = async (freshWindow: boolean) => {
        if (freshWindow) bridgeWindowEndRef.current = Date.now() + BRIDGE_WINDOW_MS;
        setBridgeState('waiting');
        try {
            const res = await paywallFetch(`/generate-onchain-payment`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    lawyer_id: parseInt(lawyerId),
                    ...(holdIdRef.current != null ? { slot_id: holdIdRef.current } : {}),
                    method: 'bridge',
                }),
            });
            const data: GenerateResponse = await res.json();
            const invoice = res.ok && data.mode === "bridge" ? bridgeFrom(data) : null;
            if (!invoice) throw new Error((data as { error?: string }).error || "The lawyer's bridge didn't give a new price.");
            showBridgeQuote(data.id, invoice);
        } catch (e) {
            clearPendingPayment(lawyerId);
            showError(e instanceof Error ? e.message : "The lawyer's bridge didn't give a new price.");
        }
    };

    const chooseAnotherWay = () => {
        stopOnchainPoll();
        paymentStartedRef.current = false;
        void releaseHold();
        clearPendingPayment(lawyerId);
        setBridgeInvoice(null); setBridgeState('waiting');
        setStep("btcpay-method");
    };

    const onBolt12Paid = async ({ paymentHash, amountSats }: { paymentHash: string; amountSats: number }) => {
        setOnchainTxid(paymentHash);
        setOnchainPaidVia('bolt12');
        setOnchainAmountSats(amountSats);
        await completeOnchainBooking();
        setOnchainStatus('settled');
        stopOnchainPoll();
        clearPendingPayment(lawyerId);
    };

    const stopOnchainPoll = () => {
        if (onchainPollRef.current) { clearInterval(onchainPollRef.current); onchainPollRef.current = null; }
        };
        useEffect(() => () => stopOnchainPoll(), []);   // clear on unmount



    const awaitingPayment = step === "onchain-wait" && onchainStatus === "waiting";
    const paymentSettled = step === "onchain-wait" && onchainStatus === "settled";

    const title =
        step === "error" ? errorTitle
        : step === "payment-choice" ? "Choose booking method"
        : step === "btcpay-method" ? "Choose how to pay"
        : awaitingPayment && payingByOffer ? "Pay with Lightning"
        : awaitingPayment && payingByBridge ? "Pay in BTC"
        : awaitingPayment && xbtpayInvoice ? "Pay with XBTPay"
        : awaitingPayment && onchainStatic ? "Send from your wallet"
: step === "onchain-wait" && onchainStatus === "seen" ? "Payment seen"
        : step === "onchain-wait" && onchainStatus === "confirming" ? "Payment sent"
        : step === "slot-unavailable" ? "Time slot unavailable"
        : step === "terms" ? "Consultation agreement"
        : isProBono ? "Pro bono booking"
        : isOnchain ? "On-chain Bitcoin payment"
        : "Lightning Network payment";

    useEmbedSheetTitle(phoneChoice ? title : null);

    // The phone has no result screen of its own: the app's Done sheet is the confirmation, so a
    // settled payment goes straight there instead of waiting for a tap on "Done".
    useEffect(() => {
        if (!isOpen || !phoneChoice || !paymentSettled || settledHandedOffRef.current) return;
        settledHandedOffRef.current = true;
        void finishOnchain();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, phoneChoice, paymentSettled]);

    if (!isOpen) return null;

    const bookingWhen = ctxDateISO ? new Date(ctxDateISO)?.toLocaleDateString("en-US", {
        weekday: "long", year: "numeric", month: "long", day: "numeric",
    }): undefined;


    // Mirrors the booking page's step eyebrow so the handoff reads as one journey
    // rather than a separate dialog appearing over it.
    const stepEyebrow =
        step === "payment-choice" ? "Step 2 of 2 · Choose booking method"
        : step === "btcpay-method" ? "Pay in Bitcoin"
        : step === "onchain-wait" && payingByOffer ? "Pay in Bitcoin · Lightning offer"
        : step === "onchain-wait" && payingByBridge ? "Pay in Bitcoin · BTC → XBT"
        : awaitingPayment && xbtpayInvoice ? "Pay in Bitcoin · XBTPay"
        : awaitingPayment && onchainStatic ? "Pay in Bitcoin · Your XBT wallet"
        : step === "terms" ? "Pay in Bitcoin · Review terms"
        : step === "probono-auto" ? "Applying your pro bono code"
        : step === "probono-entry" ? "Redeem Pro Bono Code"
        : step === "lightning" ? "Pay in Bitcoin · Lightning"
        : step === "onchain-wait" ? "Pay in Bitcoin · On-chain"
        : step === "slot-unavailable" ? "Slot no longer available"
        : step === "error" ? (isProBono ? "Pro bono booking" : "Pay in Bitcoin")
        : "Booking Confirmed";

    const maxWidth = step === "onchain-wait" && (onchainStatic || xbtpayInvoice || bolt12Invoice || bridgeInvoice) ? "md"
        : step === "lightning" || step === "onchain-wait" || step === "return" ? "sm" : "md";

    const finishOnchain = async () => {
        stopOnchainPoll();
        if (onPaymentSuccess) {
            const confirming = onchainStatus === "confirming";
            try { await onPaymentSuccess({ amountSats: onchainAmountSats, paidVia: onchainPaidVia, ...(confirming && { confirming }) }); } catch (e) { console.error(e); }
        }
        handleClose();
    };

    // Why a crossed-out way to pay can't be picked, under its card (sweep C1). The bridge gives its
    // own reason from the server; the others are off because the lawyer hasn't set them up.
    const notSetUpNote = (
        <Typography variant="body2" color="text.secondary" sx={{ px: 0.5 }}>The lawyer hasn&apos;t set this up.</Typography>
    );

    const body = (
        <>
            {/* Booking summary — same quiet strip the booking page uses. */}
            <Box sx={{ p: 2, bgcolor: "action.hover", borderRadius: 1, mb: 3, ...(phoneChoice && { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }) }}>
            <Typography variant="body2">
                {[bookingWhen, bookingTime].filter(Boolean).join(" · ")}
            </Typography>
            {phoneChoice && (step === "payment-choice" || step === "btcpay-method") && (
                <Button size="small" onClick={handleClose} sx={{ minHeight: 44, flexShrink: 0, textTransform: "none" }}>Change</Button>
            )}
            </Box>

            {step === "payment-choice" && errorMessage && (
                <Alert severity="error" sx={{ mb: 2, whiteSpace: "pre-line" }}>{errorMessage}</Alert>
            )}

            {/* payment-choice, phone layout */}
            {step === "payment-choice" && phoneChoice && (
            <PhoneMethodChoice
                lawyerBadged={lawyerBadged}
                canUseCode={Boolean(userId)}
                payUnavailable={noBitcoinRoute}
                method={phoneMethod}
                onMethod={setPhoneMethod}
                onContinue={() => {
                    if (phoneMethod === 'code') { setIsProBono(true); setStep('probono-entry'); }
                    else if (phoneMethod === 'request') onRequestProBono?.();
                    else if (phoneMethod === 'pay') setStep('btcpay-method');
                }}
            />
            )}

            {/* payment-choice */}
            {step === "payment-choice" && !phoneChoice && (
            <>
                <Box component="fieldset" sx={{ m: 0, p: 0, border: 0, minWidth: 0 }}>
                <Typography component="legend" sx={{ p: 0, mb: 1.5, fontSize: 13, fontWeight: 600, color: "text.secondary" }}>
                    How do you want to book?
                </Typography>
                <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "minmax(0, 1fr)", md: lawyerBadged ? "repeat(2, minmax(0, 1fr))" : "minmax(0, 1fr)" } }}>
                {lawyerBadged && (
                <MethodCard
                    name="cover-method"
                    checked={chosenCover === "probono"} onPick={() => setCoverChoice("probono")}
                    disabled={!userId}
                    icon={<VolunteerActivismIcon aria-hidden color="success" sx={{ fontSize: 20 }} />}
                    title="Pro Bono Code" about="Book a free consultation with a lawyer-provided code."
                    points={["No payment required", "Lawyer-provided code", "One-time use code"]}
                    note={!userId && (
                        <Typography variant="body2" color="warning.main">Log in to use a pro bono code.</Typography>
                    )}
                />
                )}

                {/* PAYMENT_GATE: the paid route, replaced by a notice while it is withheld. */}
                {PAYMENTS_ENABLED ? (
                <MethodCard
                    name="cover-method"
                    checked={chosenCover === "bitcoin"} onPick={() => setCoverChoice("bitcoin")}
                    notSetUp={noBitcoinRoute}
                    icon={<CurrencyBitcoinIcon aria-hidden color="warning" sx={{ fontSize: 20 }} />}
                    title="Pay in Bitcoin (XBT)" about="Straight to the lawyer: Lightning offer, XBTPay or their own XBT address."
                    points={["Self-hosted, no middleman", "Paid straight to the lawyer", "No processing fees"]}
                    outsideNote={noBitcoinRoute && (
                        <Notice tone="warning" info>This lawyer hasn&apos;t set up Bitcoin payments yet.</Notice>
                    )}
                />
                ) : (
                <Alert severity="info">
                    <AlertTitle>{PAYMENTS_DISABLED_TITLE}</AlertTitle>
                    {lawyerBadged ? PAYMENTS_DISABLED_BODY : NO_BOOKING_ROUTE_BODY}
                </Alert>
                )}
                </Box>
                </Box>
                <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, mt: 3 }}>
                <Button onClick={handleClose} sx={{ flex: "1 1 0", minHeight: 48 }}>
                Cancel
                </Button>
                <Button
                    variant="contained" sx={{ flex: "1 1 0", minHeight: 48 }}
                    disabled={!chosenCover}
                    onClick={() => {
                        if (chosenCover === "probono") { setIsProBono(true); setStep("probono-entry"); }
                        else if (chosenCover === "bitcoin") setStep("btcpay-method");
                    }}
                >
                    Continue
                </Button>
                </Box>
            </>
            )}

            {/* btcpay-method */}
            {step === "btcpay-method" && (
            <>
                {!onchainOptions && !optionsFailed && (
                <Box sx={{ textAlign: "center", py: 3 }}><CircularProgress size={28} /></Box>
                )}
                {optionsFailed && (
                <Alert severity="warning" action={<Button color="inherit" size="small" onClick={() => void loadOnchainOptions()}>Try again</Button>}>
                    We couldn&apos;t check how this lawyer takes Bitcoin payments.
                </Alert>
                )}
                {onchainOptions && noBitcoinRoute && (
                <Alert severity="info">This lawyer hasn&apos;t set up a way to receive Bitcoin payments yet.</Alert>
                )}
                {onchainOptions && (
                <Box component="fieldset" sx={{ m: 0, p: 0, border: 0, minWidth: 0 }}>
                <Typography component="legend" sx={{ p: 0, mb: 1.5, fontSize: 13, fontWeight: 600, color: "text.secondary" }}>
                    How do you want to pay?
                </Typography>
                <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "repeat(2, minmax(0, 1fr))" } }}>
                <MethodCard
                    name="bitcoin-method"
                    checked={chosenMethod === "bolt12"} onPick={() => setOnchainMethod("bolt12")}
                    notSetUp={!onchainOptions.bolt12}
                    icon={<BoltIcon aria-hidden color="primary" sx={{ fontSize: 20 }} />}
                    compact={compact}
                    title="Lightning offer"
                    about={phoneChoice ? "Straight to the lawyer's node. Your wallet gives you a receipt."
                        : "Pay straight to the lawyer's own node from a Lightning Fork wallet."}
                    points={["Confirmed in seconds", "Your wallet gives you a receipt"]}
                    outsideNote={!onchainOptions.bolt12 && notSetUpNote}
                />
                <MethodCard
                    name="bitcoin-method"
                    checked={chosenMethod === "xbtpay"} onPick={() => setOnchainMethod("xbtpay")}
                    notSetUp={!onchainOptions.xbtpay}
                    icon={<CurrencyBitcoinIcon aria-hidden color="primary" sx={{ fontSize: 20 }} />}
                    compact={compact}
                    title="XBTPay"
                    about={phoneChoice ? "On-chain through the lawyer's XBTPay store."
                        : "Pay on-chain through the lawyer's own XBTPay store."}
                    points={["A wallet that holds XBT", "An address made for your booking"]}
                    outsideNote={!onchainOptions.xbtpay && notSetUpNote}
                />
                <MethodCard
                    name="bitcoin-method"
                    checked={chosenMethod === "bridge"} onPick={() => setOnchainMethod("bridge")}
                    notSetUp={!onchainOptions.bridge}
                    icon={<SwapHorizIcon aria-hidden color="primary" sx={{ fontSize: 20 }} />}
                    compact={compact}
                    title="BTC → XBT"
                    about={phoneChoice ? "Pay BTC over Lightning. The lawyer's bridge pays them XBT."
                        : "Pay in BTC over Lightning. The lawyer's own bridge turns it into XBT and pays the lawyer."}
                    points={["Any Bitcoin Lightning wallet", "A small bridge fee on top"]}
                    outsideNote={!onchainOptions.bridge && (onchainOptions.bridgeReason ? (
                        <Typography variant="body2" color="text.secondary" sx={{ px: 0.5 }}>{onchainOptions.bridgeReason}</Typography>
                    ) : notSetUpNote)}
                />
                <MethodCard
                    name="bitcoin-method"
                    checked={chosenMethod === "static"} onPick={() => setOnchainMethod("static")}
                    notSetUp={!onchainOptions.static}
                    icon={<CurrencyBitcoinIcon aria-hidden color="primary" sx={{ fontSize: 20 }} />}
                    compact={compact}
                    title="Your own XBT wallet"
                    about={phoneChoice ? "On-chain to the lawyer's address. You have 24 hours to pay."
                        : compact ? "Send on-chain straight to the lawyer's address. You have 24 hours to pay."
                        : "Send on-chain straight to the lawyer's address."}
                    points={["A wallet that holds XBT", "Scan a QR code or copy the address", "24 hours to pay"]}
                    outsideNote={!onchainOptions.static && notSetUpNote}
                />
                </Box>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 2.5, lineHeight: 1.5 }}>
                    A crossed-out option says why it can&apos;t be used right now.
                </Typography>
                </Box>
                )}
                {(() => {
                    const buttons = (
                    <>
                    <Button onClick={() => setStep("payment-choice")} sx={{ flex: "1 1 0", minHeight: 48 }}>
                    Back
                    </Button>
                    <Button
                        variant="contained" sx={{ flex: "1 1 0", minHeight: 48 }}
                        disabled={!chosenMethod}
                        onClick={() => { if (!chosenMethod) return; setIsProBono(false); setIsOnchain(true); setOnchainMethod(chosenMethod); setStep("terms"); }}
                    >
                        Continue
                    </Button>
                    </>
                    );
                    return compact
                        ? <PinnedFooter bg={pinBg}>{buttons}</PinnedFooter>
                        : <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, mt: 3 }}>{buttons}</Box>;
                })()}
            </>
            )}

            {/* terms (platform fee removed) */}
            {step === "terms" && (
            <>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                Please review before continuing to payment.
                </Typography>
                <Card variant="outlined" sx={{ p: 3, mb: 2 }}>
                <Typography variant="body2" sx={{ mb: 1.25 }}>
                    {isOnchain
                        ? onchainMethod === "bolt12"
                            ? <>· You&apos;ll pay from a Lightning Fork wallet and paste the receipt it gives you.</>
                            : onchainMethod === "bridge"
                            ? <>· You&apos;ll pay in BTC from a Lightning wallet. The lawyer&apos;s bridge turns it into XBT, and its fee is shown before you pay.</>
                            : <>· You&apos;ll be shown where to send the payment and the exact amount, and you&apos;ll pay from your own Bitcoin wallet.</>
                        : <>· You&apos;ll be redirected to BTCPay&apos;s secure checkout to complete payment.</>}
                </Typography>
                <Typography variant="body2" sx={{ mb: 1.25 }}>
                    · The consultation fee is paid directly to the lawyer — no platform fee.
                </Typography>
                <Typography variant="body2">
                    · Ensure you&apos;re available at the scheduled time; no-shows are not credited.
                </Typography>
                </Card>
                <Box sx={{ display: "flex", justifyContent: "center", mb: 2 }}>
                <FormControlLabel
                    control={<Checkbox checked={agreeToTerms} onChange={(e) => setAgreeToTerms(e.target.checked)} />}
                    label={
                    <Typography variant="body2">
                        I agree to the consultation terms and wish to proceed to payment.
                    </Typography>
                    }
                    sx={{ mx: 0 }}
                />
                </Box>
                {(() => {
                    const buttons = (
                    <>
                    {/* Label still states WHY it's disabled rather than just greying out. */}
                    <Button
                        variant="contained" size="large"
                        disabled={!agreeToTerms}
                        onClick={handleProceedToPayment}
                        sx={{ textTransform: "none", fontWeight: 600 }}
                    >
                        {agreeToTerms ? "Proceed to payment" : "Accept the terms to continue"}
                    </Button>
                    <Button onClick={() => setStep("btcpay-method")} sx={{ textTransform: "none" }}>
                        ← Choose a different method
                    </Button>
                    </>
                    );
                    return compact
                        ? <PinnedFooter bg={pinBg}><Stack spacing={1} sx={{ width: "100%" }}>{buttons}</Stack></PinnedFooter>
                        : <Stack spacing={1}>{buttons}</Stack>;
                })()}
            </>
            )}

            {/* probono-entry */}
            {step === "probono-auto" && (
            <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2, py: 5 }}>
                <CircularProgress size={28} />
                <Typography variant="body2" color="text.secondary" sx={{ textAlign: "center" }}>
                    Applying your approved pro bono code…
                </Typography>
            </Box>
            )}

            {step === "probono-entry" && (
            <>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                Enter your pro bono code (XXXX-XXXX-XXXX-XXXX). Valid for the current month,
                for one booking with this lawyer.
                </Typography>
                {/* Boxes in the app only; a legacy 64-character code cannot fit them, so it keeps the field. */}
                {embedded && normaliseProBonoCode(proBonoCode).length <= 16 ? (
                <ProBonoCodeBoxes
                    code={proBonoCode}
                    disabled={verifying}
                    onChange={(code) => { setProBonoCode(code); setErrorMessage(""); }}
                />
                ) : (
                <TextField
                fullWidth
                label="Pro Bono Code"
                placeholder="XXXX-XXXX-XXXX-XXXX"
                value={proBonoCode}
                onChange={(e) => { setProBonoCode(e.target.value); setErrorMessage(""); }}
                slotProps={{ htmlInput: { maxLength: 64, autoCapitalize: "characters", style: { fontFamily: "monospace", fontSize: "0.85rem" } } }}
                disabled={verifying}
                helperText="16 letters and digits, with or without dashes"
                sx={{ mb: 2 }}
                />
                )}
                {errorMessage && <Alert severity="error" sx={{ mb: 2, whiteSpace: "pre-line" }}>{errorMessage}</Alert>}
                <Stack spacing={1}>
                <Button
                    variant="contained" color="success"
                    disabled={verifying || !isProBonoCodeFormat(proBonoCode)}
                    // Wrapped, not passed directly: the function now takes an optional override
                    // code, and React would hand it the click event as that argument.
                    onClick={() => validateMonthlyProBonoCode()}
                    startIcon={verifying ? <CircularProgress size={18} color="inherit" /> : undefined}
                    sx={{ textTransform: "none", fontWeight: 600 }}
                >
                    {verifying ? "Validating…" : "Redeem & book"}
                </Button>
                <Button disabled={verifying} onClick={() => setStep("payment-choice")} sx={{ textTransform: "none" }}>
                    ← Back
                </Button>
                </Stack>
            </>
            )}

            {/* redirecting */}
            {step === "lightning" && (
            <LightningPaymentModal
                lawyerId={lawyerId}
                resumeInvoice={
                    resume?.method === "lightning" && isLightningResumable(resume) && resume.lightningInvoice
                        ? { invoice: resume.lightningInvoice }
                        : undefined
                }
                onInvoiceCreated={onLightningInvoice}
                onPaid={onLightningPaid}
                onError={(m) => showError(m)}
                onBack={() => {
                    paymentStartedRef.current = false;
                    void releaseHold(); // frees the slot
                    clearPendingPayment(lawyerId);
                    setStep("btcpay-method");}}
            />
            )}

            {step === "onchain-wait" && (
            <Box sx={{ textAlign: "center", py: 1 }}>
                {onchainStatus === "waiting" && onchainStatic && !xbtpayInvoice && <StaticPaymentView info={onchainStatic} compact={compact} footerBg={pinBg} />}

                {onchainStatus === "waiting" && bolt12Invoice && onchainPaymentIdRef.current != null && (
                    <Bolt12PaymentView invoice={bolt12Invoice} paymentId={onchainPaymentIdRef.current} expired={bolt12Expired} compact={compact} footerBg={pinBg} onPaid={(r) => void onBolt12Paid(r)} />
                )}

                {onchainStatus === "waiting" && bridgeInvoice && (
                    <BridgePaymentView invoice={bridgeInvoice} state={bridgeState} compact={compact} footerBg={pinBg}
                        onNewPrice={() => void newBridgeQuote(true)} onChooseAnother={chooseAnotherWay} />
                )}

                {onchainStatus === "waiting" && xbtpayInvoice && <XbtpayPaymentView invoice={xbtpayInvoice} compact={compact} footerBg={pinBg} underpaid={xbtpayShort ?? undefined} />}

                {onchainStatus === "waiting" && !bolt12Invoice && payingByOffer && (
                <>
                    <CircularProgress sx={{ mb: 2 }} />
                    <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 1 }}>Asking the lawyer&apos;s node for an invoice…</Typography>
                    <Typography variant="body2" color="text.secondary">This usually takes a few seconds.</Typography>
                </>
                )}

                {onchainStatus === "waiting" && !bridgeInvoice && payingByBridge && (
                <>
                    <CircularProgress sx={{ mb: 2 }} />
                    <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 1 }}>Asking the lawyer&apos;s bridge for a price…</Typography>
                    <Typography variant="body2" color="text.secondary">This usually takes a few seconds.</Typography>
                </>
                )}

                {onchainStatus === "waiting" && !onchainStatic && !xbtpayInvoice && !payingByOffer && !payingByBridge && (
                <>
                    <CircularProgress sx={{ mb: 2 }} />
                    <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 2 }}>Waiting for your payment…</Typography>
                    <Box sx={{ maxWidth: 360, mx: "auto", mb: 2 }}><LinearProgress sx={THICK_BAR} /></Box>
                    <Typography variant="body2" color="text.secondary">
                    We&apos;ll confirm your payment here automatically once it arrives.
                    </Typography>
                    {resume?.checkoutUrl && (
                    <Button
                        variant="outlined" sx={{ mt: 2 }}
                        component="a" href={resume.checkoutUrl} target="_blank" rel="noopener noreferrer"
                    >
                        Reopen BTCPay checkout
                    </Button>
                    )}

                </>
                )}

                {onchainStatus === "seen" && (
                <PaymentSeenView
                    when={[bookingWhen, bookingTime].filter(Boolean).join(" · ")}
                    amountSats={onchainAmountSats} reference={onchainTxid}
                    onDone={handleClose}
                />
                )}
                {onchainStatus === "confirming" && (
                <PaymentPaidView
                    confirming
                    when={[bookingWhen, bookingTime].filter(Boolean).join(" · ")}
                    amountSats={onchainAmountSats} paidVia={onchainPaidVia} reference={onchainTxid} references={onchainRefs}
                    onDone={finishOnchain}
                />
                )}
                {onchainStatus === "settled" && (
                <PaymentPaidView
                    when={[bookingWhen, bookingTime].filter(Boolean).join(" · ")}
                    amountSats={onchainAmountSats} paidVia={onchainPaidVia} reference={onchainTxid} references={onchainRefs}
                    onDone={finishOnchain}
                />
                )}

                {onchainStatus === "waiting" && (
                <Box sx={{ mt: 3 }}>
                    <Button onClick={() => { stopOnchainPoll(); handleCancel(); setStep("btcpay-method"); }} sx={{ textTransform: "none" }}>Cancel</Button>
                </Box>
                )}
            </Box>
            )}

            {step === "return" && returnCtx && (
            <PaymentReturnView
                pending={returnCtx}
                doneLabel="View my consultations"
                onDone={async () => { if (onPaymentSuccess) { try { await onPaymentSuccess(); } catch (e) { console.error(e); } } handleClose(); }}
            />
            )}

            {step === "success" && (
            <Box sx={{ textAlign: "center", py: 4 }}>
                <CheckCircleIcon color="success" sx={{ fontSize: 64, mb: 1 }} />
                <Typography variant="h6" color="success.main" sx={{ mb: 2, fontWeight: 700 }}>
                🎁 Pro Bono Booking Confirmed!
                </Typography>
                <Alert severity="success" sx={{ textAlign: "left" }}>{successMessage}</Alert>
            </Box>
            )}


            {/* error */}
            {step === "error" && (
            <Box sx={{ textAlign: "center", py: 4 }}>
                <ErrorIcon color="error" sx={{ fontSize: 64, mb: 1 }} />
                {/* The dialog header and the phone's sheet bar already carry the title. */}
                {embedded && !phoneChoice && (
                <Typography variant="h6" color="error" sx={{ mb: 1 }}>{errorTitle}</Typography>
                )}
                <Typography color="text.secondary" sx={{ whiteSpace: "pre-line", mb: 3 }}>{errorMessage}</Typography>
                <Divider sx={{ mb: 2 }} />
                <Stack spacing={1}>
                {/* Retries into whichever rail the user actually chose. */}
                <Button variant="contained"
                sx={{ textTransform: "none", fontWeight: 600 }}
                onClick={() => {
                    if (isProBono) setStep("probono-entry");
                    // Through reserve_slot again: the failed start freed the hold, or it lapsed (F8).
                    else void handleProceedToPayment();
                }}>
                    Try again
                </Button>
                {!isProBono && (
                <Button variant="outlined" onClick={chooseAnotherWay} sx={{ textTransform: "none" }}>
                    Choose another way to pay
                </Button>
                )}
                <Button onClick={handleCancel} sx={{ textTransform: "none" }}>Close</Button>
                </Stack>
            </Box>
            )}

            {step === "slot-unavailable" && (
            <Box sx={{ textAlign: "center", py: 4 }}>
                <EventBusyIcon color="warning" sx={{ fontSize: 64, mb: 1 }} />
                <Typography variant="h6" sx={{ mb: 1 }}>
                {slotProblem === "expired" ? "This time slot has already passed" : "Someone else booked this time slot"}
                </Typography>
                {confirmedRef.current || onchainTxid ? (
                <Alert severity="warning" sx={{ textAlign: "left", mb: 2 }}>
                    Your payment is confirmed and the lawyer has been notified, but the slot was taken
                    while the payment was in progress. Please pick another time — the lawyer will
                    reschedule you without paying again.
                </Alert>
                ) : (
                <Typography color="text.secondary" sx={{ mb: 2 }}>
                    Please choose another time.
                </Typography>
                )}
                <Button variant="contained" onClick={handleCancel} sx={{ textTransform: "none", fontWeight: 600 }}>
                Pick another time
                </Button>
            </Box>
            )}

        </>
    );

    // Embedded: render as page content so the booking page can show payment as its
    // own steps rather than an overlay. The host page owns the header (it already
    // renders the lawyer identity + step eyebrow, fed by onStepChange), so this
    // deliberately contributes no title or close affordance.
    if (embedded) return <Box>{body}</Box>;

    return (
    // Full screen on a phone: a QR code and a full invoice string do not survive being
    // margined down to ~296px, and this is the one flow where unreadable means unpayable.
    <Dialog
        open={isOpen}
        onClose={handleClose}
        maxWidth={maxWidth}
        fullWidth
        fullScreen={isNarrow}
        slotProps={{ paper: { sx: { borderRadius: isNarrow ? 0 : 3 } } }}
    >
        <DialogTitle sx={{ pr: 6, pb: 1 }}>
            {!paymentSettled && (
            <>
            <Typography variant="overline" color="primary.main" sx={{ display: "block", lineHeight: 1.6 }}>
                {stepEyebrow}
            </Typography>
            <Typography variant="h5" sx={{ fontWeight: 600 }}>{title}</Typography>
            </>
            )}
            <IconButton onClick={handleClose} sx={{ position: "absolute", right: 8, top: 8 }}>
            <CloseIcon />
            </IconButton>
        </DialogTitle>
        <DialogContent>{body}</DialogContent>
    </Dialog>
  );
}
