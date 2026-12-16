// Shows a client the QR code and details for paying a lawyer's XBTPay invoice on-chain, with the
// full fee. When it fails the client sees no code to scan. This runs when the client has picked
// XBTPay and the invoice is made, and while the payment is awaited. Paying from a regular
// Bitcoin wallet sends the wrong coin, so the payment is never seen. A payment short of the fee
// books nothing: the screen shows what is still to pay at the same address.
// On a phone the amount comes first and "Open in wallet" stays at the bottom of the screen.
import { Box, Typography } from "@mui/material";
import type { XbtpayInvoice } from "./pendingPayment";
import { PayLayout, AmountBlock, CopyField, OpenInWalletButton, Notice, formatDeadline, monoSx } from "./paymentScreenParts";

/** Waiting view for an XBTPay invoice. On-chain only: Lightning is paid to the lawyer's own
 * offer instead (see Bolt12PaymentView). */
export default function XbtpayPaymentView({ invoice, compact = false, footerBg, underpaid }: {
  /** After a part payment, `amountSats`, `bip21` and `qrSvg` are for what is still due. */
  invoice: XbtpayInvoice; compact?: boolean; footerBg?: string;
  underpaid?: { receivedSats: number; dueSats: number };
}) {
  const sats = invoice.amountSats.toLocaleString();
  const deadline = invoice.expiresAt ? formatDeadline(invoice.expiresAt) : null;

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2.5, textAlign: "left" }}>
      <PayLayout
        compact={compact}
        footerBg={footerBg}
        qrSvg={invoice.qrSvg ?? ""}
        qrCaption="Scan with a wallet that holds XBT"
        footer={compact && invoice.bip21 ? <OpenInWalletButton fullWidth href={invoice.bip21} /> : undefined}
        lead={
          <AmountBlock
            label={underpaid ? "Still to pay" : "You pay"}
            sats={invoice.amountSats}
            sub={
              <Typography variant="body2" color="text.secondary">
                <Box component="span" sx={monoSx}>{invoice.amountBtc} XBT</Box> · {underpaid ? "the rest of the fee" : "the full consultation fee"}
              </Typography>
            }
          />
        }
      >
        <CopyField wrap label="Lawyer's XBTPay address" value={invoice.address ?? ""} copyLabel="Copy address" />
        {underpaid && (
          <Notice tone="warning">
            We received {underpaid.receivedSats.toLocaleString()} sats, short of the fee. Send the remaining {underpaid.dueSats.toLocaleString()} sats to the same address to book.
          </Notice>
        )}
        <Notice tone="warning">A regular Bitcoin wallet will send the wrong coin.</Notice>
        <Notice tone="info">
          {underpaid
            ? `Send exactly ${sats} sats.`
            : `Send exactly ${sats} sats, in one payment. This address is unique to your booking, so the full fee is shown.`}
        </Notice>
        {!compact && invoice.bip21 && <OpenInWalletButton href={invoice.bip21} />}
        {deadline && <Notice tone="warning">This invoice expires at <strong>{deadline}</strong>.</Notice>}
      </PayLayout>
    </Box>
  );
}
