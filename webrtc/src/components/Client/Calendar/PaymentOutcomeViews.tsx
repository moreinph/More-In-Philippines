// Tells a client their Bitcoin payment was seen and the consultation is booked. An on-chain
// payment (XBTPay or the lawyer's own address) reads "You're booked" with a "Payment confirming"
// note while the network confirms it, then the same screen without the note once it is paid. When it fails the client pays but
// sees no confirmation. This runs when the user's payment is detected and again when it settles.
import type { ReactNode } from "react";
import { Box, Typography, Button, Alert } from "@mui/material";
import { alpha, keyframes } from "@mui/material/styles";
import CheckIcon from "@mui/icons-material/Check";
import { monoSx, Notice } from "./paymentScreenParts";

const paidPulse = (colour: string) => keyframes`
  0% { box-shadow: 0 0 0 0 ${colour}; }
  70% { box-shadow: 0 0 0 16px rgba(0,0,0,0); }
  100% { box-shadow: 0 0 0 0 rgba(0,0,0,0); }
`;

const forwardDelayed = (
  <Alert severity="warning" sx={{ textAlign: "left" }}>
    Your payment is confirmed, but forwarding it to the lawyer is delayed.
    This is retried automatically — no action needed from you.
  </Alert>
);

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 3 }}>
      <Typography component="dt" variant="body2" color="text.secondary">{label}</Typography>
      <Typography component="dd" sx={{ m: 0, fontSize: 15, textAlign: "right", minWidth: 0 }}>{children}</Typography>
    </Box>
  );
}

const rowSx = { py: 1.75, borderBottom: 1, borderColor: "divider" } as const;

/** The settled payment. `paidVia` is only sent for XBTPay, a Lightning offer and the bridge; anything else was paid on-chain.
 * `confirming`: an on-chain payment sent but not yet in a block. The booking already stands
 * (the server confirms it on sight), so it reads as booked; the note says what is still pending,
 * without a block count, since each lawyer's store sets that. */
export function PaymentPaidView({ when, amountSats, paidVia, reference, forwardError, onDone, confirming = false }: {
  when: string; amountSats: number | null; paidVia: "onchain" | "lightning" | "bolt12" | "bridge" | null; reference: string | null;
  forwardError: string | null; onDone: () => void; confirming?: boolean;
}) {
  const lightning = paidVia === "lightning";
  return (
    <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3.5 }}>
      <Box role="status" sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1.75, textAlign: "center", maxWidth: 520 }}>
        <Box aria-hidden sx={(t) => {
          const glow = alpha(t.palette.success.main, 0.45);
          return {
            width: 76, height: 76, boxSizing: "border-box", borderRadius: 999, border: 4, borderColor: "success.main",
            bgcolor: "success.light", color: "success.main", display: "inline-flex", alignItems: "center", justifyContent: "center",
            animation: `${paidPulse(glow)} 1.8s ease-out infinite`,
            "@media (prefers-reduced-motion: reduce)": { animation: "none", boxShadow: `0 0 0 6px ${alpha(t.palette.success.main, 0.2)}` },
          };
        }}>
          <CheckIcon sx={{ fontSize: 40 }} />
        </Box>
        <Typography variant="overline" color="text.secondary" sx={{ mt: 0.75, lineHeight: 1.6 }}>{confirming ? "Payment sent" : "Payment received"}</Typography>
        <Typography variant="h2" sx={{ m: 0, fontSize: 40, lineHeight: 1.1 }}>You&apos;re booked.</Typography>
        <Typography sx={{ fontSize: 15, lineHeight: 1.6 }}>
          {confirming
            ? "Your consultation is on the calendar and the lawyer has been told."
            : "A receipt has been sent and your consultation is on the calendar. The lawyer has been told."}
        </Typography>
      </Box>

      {confirming && (
        <Box sx={{ width: "100%", maxWidth: 560, textAlign: "left" }}>
          <Notice tone="warning">
            <strong>Payment confirming.</strong> Your payment is on its way. It confirms once the network adds it to a block. There&apos;s nothing more to do.
          </Notice>
        </Box>
      )}

      <Box component="dl" sx={{ m: 0, width: "100%", maxWidth: 560, display: "flex", flexDirection: "column", borderTop: 1, borderColor: "divider" }}>
        {when && <Box sx={rowSx}><Row label="Consultation">{when}</Row></Box>}
        {amountSats != null && (
          <Box sx={rowSx}><Row label={confirming ? "Sent" : "Paid"}><Box component="span" sx={{ fontWeight: 600 }}>{amountSats.toLocaleString()} sats</Box></Row></Box>
        )}
        <Box sx={rowSx}>
          <Row label="Method">
            {paidVia === "bolt12" ? "Lightning offer, straight to the lawyer's own node"
              : paidVia === "bridge" ? "BTC through the lawyer's bridge, paid to the lawyer in XBT"
              : lightning ? "Lightning, straight to the lawyer's own node"
              : confirming ? "On-chain, confirming"
              : paidVia === "onchain" ? "On-chain, confirmed in 1 block" : "On-chain"}
          </Row>
        </Box>
        {reference && (
          <Box sx={{ ...rowSx, display: "flex", flexDirection: "column", gap: 0.5 }}>
            <Row label="Reference"><Box component="span" sx={{ ...monoSx, fontSize: 14, wordBreak: "break-all" }}>{reference}</Box></Row>
            <Typography variant="body2" color="text.secondary" sx={{ textAlign: "right", lineHeight: 1.5 }}>
              {paidVia === "bolt12" ? "The Lightning payment hash. Your receipt matched it, which proves the payment."
                : paidVia === "bridge" ? "The Lightning payment hash. The lawyer's node was paid with it, which proves the payment."
                : lightning ? "The Lightning payment hash. Lightning has no blockchain transaction."
                : paidVia === "onchain" ? "The XBT transaction ID." : "The Bitcoin transaction ID."}
            </Typography>
          </Box>
        )}
      </Box>

      {forwardError && forwardDelayed}
      <Button variant="contained" onClick={onDone} sx={{ width: "100%", maxWidth: 560, minHeight: 48 }}>Done</Button>
    </Box>
  );
}
