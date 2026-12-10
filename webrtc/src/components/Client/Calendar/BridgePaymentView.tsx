// Shows a client the Lightning invoice to pay in BTC; the lawyer's own bridge turns it into XBT
// and pays the lawyer. When it fails, the price runs out ("Get a new price") or the payment is
// given back to the client's wallet. This runs when the client has picked "BTC → XBT" and the
// lawyer's bridge has quoted; a client would report the QR changing or the payment returned.
import { useEffect, useState } from "react";
import { Box, Button, CircularProgress, Typography } from "@mui/material";
import type { BridgeInvoice } from "./pendingPayment";
import { PayLayout, AmountBlock, CopyField, Notice } from "./paymentScreenParts";

export type BridgeState = "waiting" | "funded" | "expired" | "refunded";

const sats = (n: number) => n.toLocaleString("en-US");

function useSecondsLeft(expiresAt: string): number {
  const end = Date.parse(expiresAt);
  const left = () => (Number.isFinite(end) ? Math.max(0, Math.ceil((end - Date.now()) / 1000)) : 0);
  const [secs, setSecs] = useState(left);
  useEffect(() => {
    setSecs(left());
    const t = setInterval(() => setSecs(left()), 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiresAt]);
  return secs;
}

/** Waiting view for a bridge payment. No receipt box: MoreInLaw sees the lawyer's own invoice
 * settle, which proves the payment, so the screen only waits. */
export default function BridgePaymentView({ invoice, state, compact = false, footerBg, onNewPrice, onChooseAnother }: {
  invoice: BridgeInvoice; state: BridgeState; compact?: boolean; footerBg?: string;
  onNewPrice: () => void; onChooseAnother: () => void;
}) {
  const secs = useSecondsLeft(invoice.expiresAt);

  if (state === "refunded") {
    return (
      <Box sx={{ display: "flex", flexDirection: "column", gap: 2, textAlign: "left" }}>
        <Notice tone="warning">
          Your payment was returned to your wallet. The lawyer&apos;s node didn&apos;t take it in time, so the bridge gave
          your BTC back. You weren&apos;t charged.
        </Notice>
        <Box>
          <Button variant="contained" fullWidth={compact} onClick={onChooseAnother} sx={{ minHeight: 48, textTransform: "none" }}>
            Choose another way to pay
          </Button>
        </Box>
      </Box>
    );
  }

  if (state === "expired") {
    return (
      <Box sx={{ display: "flex", flexDirection: "column", gap: 2, textAlign: "left" }}>
        <Notice tone="warning">
          This price ran out before a payment arrived. Prices from the lawyer&apos;s bridge last about a minute. If your
          wallet already sent it, it will be given back to you.
        </Notice>
        <Box>
          <Button variant="contained" fullWidth={compact} onClick={onNewPrice} sx={{ minHeight: 48, textTransform: "none" }}>
            Get a new price
          </Button>
        </Box>
      </Box>
    );
  }

  const walletNote = compact
    ? "Pay from any Bitcoin Lightning wallet."
    : "Pay it from any Bitcoin Lightning wallet. The lawyer's own bridge turns it into XBT and pays the lawyer; MoreInLaw never holds it.";
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2.5, textAlign: "left" }}>
      <PayLayout
        compact={compact}
        footerBg={footerBg}
        qrSvg={invoice.qrSvg}
        qrCaption="Scan with a Bitcoin Lightning wallet"
        lead={
          <>
            <AmountBlock
              label="You pay"
              sats={invoice.amountSats}
              sub={
                <Typography variant="body2" color="text.secondary">
                  The lawyer gets {sats(invoice.lawyerReceivesSats)} sats; the bridge fee is {sats(invoice.bridgeFeeSats)} sats.
                </Typography>
              }
            />
            {compact && <Notice tone="info">{walletNote}</Notice>}
          </>
        }
      >
        <CopyField label="Lightning invoice (BTC)" value={invoice.invoice} copyLabel="Copy Lightning invoice" />
        {!compact && <Notice tone="info">{walletNote}</Notice>}
        {state === "funded" ? (
          <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
            <CircularProgress size={20} />
            <Typography variant="body2">Payment received by the bridge, waiting for the lawyer&apos;s node…</Typography>
          </Box>
        ) : (
          <Notice tone="warning">
            This price holds for <strong>{clock}</strong>. If it runs out, you get a new one here, with a new QR code.
          </Notice>
        )}
      </PayLayout>
    </Box>
  );
}
