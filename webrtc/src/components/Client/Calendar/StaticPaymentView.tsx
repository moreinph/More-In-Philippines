// Shows a client the QR code, address and exact amount for paying a lawyer's own Bitcoin
// address from any wallet. When it fails the client sees no code to scan, or pays an amount
// that can't be matched to the booking. This runs when the client has picked "Your own
// Bitcoin wallet" and the payment is being awaited. On a phone the amount comes first and
// "Open in wallet" stays at the bottom of the screen.
import { Box, Typography, IconButton } from "@mui/material";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import {
  PayLayout, AmountBlock, CopyField, OpenInWalletButton, Notice,
  copyText, formatDeadline, monoSx,
} from "./paymentScreenParts";

export interface OnchainStaticInfo {
  address: string;
  amountSats: number;
  /** The lawyer's full fee; null when the paywall didn't send it. */
  feeSats: number | null;
  amountBtc: string;
  bip21: string;
  qrSvg: string;
  expiresAt: string;
}

export default function StaticPaymentView({ info, compact = false, footerBg }: {
  info: OnchainStaticInfo; compact?: boolean; footerBg?: string;
}) {
  const sats = info.amountSats.toLocaleString();
  const fee = info.feeSats != null ? `the ${info.feeSats.toLocaleString()}-sat fee` : "the fee";
  const deadline = info.expiresAt ? formatDeadline(info.expiresAt) : null;
  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2.5, textAlign: "left" }}>
      <PayLayout
        compact={compact}
        footerBg={footerBg}
        qrSvg={info.qrSvg}
        qrCaption="Scan with an XBT wallet"
        footer={compact ? <OpenInWalletButton fullWidth href={info.bip21} /> : undefined}
        lead={
          <AmountBlock label="Send exactly" sats={info.amountSats}
            sub={
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                <Typography variant="body2" color="text.secondary" sx={monoSx}>{info.amountBtc} XBT</Typography>
                <IconButton aria-label="Copy amount in XBT" color="primary" sx={{ width: 44, height: 44, borderRadius: 1 }} onClick={() => copyText(info.amountBtc)}>
                  <ContentCopyIcon sx={{ fontSize: 18 }} />
                </IconButton>
              </Box>
            } />
        }
      >
        <CopyField wrap label="Lawyer's XBT address" value={info.address} copyLabel="Copy address" />
        {/* The static route is XBT: a regular wallet pays BTC the lawyer never sees (sweep F3). */}
        <Notice tone="warning">A regular Bitcoin wallet will send the wrong coin.</Notice>
        <Notice tone="info">
          Send exactly {sats} sats, in one payment. It is a few sats under {fee} so we can match it to your
          booking: a different amount, or a payment split in two, can&apos;t be matched.
        </Notice>
        {deadline && <Notice tone="warning">Pay before <strong>{deadline}</strong>.</Notice>}
        {!compact && <OpenInWalletButton href={info.bip21} />}
      </PayLayout>
    </Box>
  );
}
