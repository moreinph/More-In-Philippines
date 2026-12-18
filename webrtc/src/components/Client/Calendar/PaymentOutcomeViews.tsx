// Tells a client their Bitcoin payment was seen and the consultation is booked. An on-chain
// payment (XBTPay or the lawyer's own address) reads "You're booked" with a "Payment confirming"
// note while the network confirms it, then the same screen without the note once it is paid. When it fails the client pays but
// sees no confirmation. This runs when the user's payment is detected and again when it settles.
import type { ReactNode } from "react";
import { Box, Typography, Button } from "@mui/material";
import { alpha, keyframes } from "@mui/material/styles";
import CheckIcon from "@mui/icons-material/Check";
import ScheduleIcon from "@mui/icons-material/Schedule";
import { monoSx, Notice } from "./paymentScreenParts";

const paidPulse = (colour: string) => keyframes`
  0% { box-shadow: 0 0 0 0 ${colour}; }
  70% { box-shadow: 0 0 0 16px rgba(0,0,0,0); }
  100% { box-shadow: 0 0 0 0 rgba(0,0,0,0); }
`;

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
export function PaymentPaidView({ when, amountSats, paidVia, reference, references = [], onDone, confirming = false }: {
  when: string; amountSats: number | null; paidVia: "onchain" | "lightning" | "bolt12" | "bridge" | null; reference: string | null;
  /** Every transaction of a fee paid in more than one go (sweep F13); one or none shows `reference`. */
  references?: { txid: string; amountSats: number }[];
  onDone: () => void; confirming?: boolean;
}) {
  const several = references.length > 1;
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
        {several && (
          <Box sx={{ ...rowSx, display: "flex", flexDirection: "column", gap: 0.5 }}>
            <Row label={`References (${references.length})`}>
              <Box component="span" sx={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 0.25 }}>
                {references.map((r) => (
                  <Box key={r.txid} component="span" sx={{ ...monoSx, fontSize: 14, wordBreak: "break-all" }}>
                    {`${r.txid} · ${r.amountSats.toLocaleString()} sats`}
                  </Box>
                ))}
              </Box>
            </Row>
            <Typography variant="body2" color="text.secondary" sx={{ textAlign: "right", lineHeight: 1.5 }}>The XBT transaction IDs.</Typography>
          </Box>
        )}
        {reference && !several && (
          <Box sx={{ ...rowSx, display: "flex", flexDirection: "column", gap: 0.5 }}>
            <Row label="Reference"><Box component="span" sx={{ ...monoSx, fontSize: 14, wordBreak: "break-all" }}>{reference}</Box></Row>
            <Typography variant="body2" color="text.secondary" sx={{ textAlign: "right", lineHeight: 1.5 }}>
              {paidVia === "bolt12" ? "The Lightning payment hash. Your receipt matched it, which proves the payment."
                : paidVia === "bridge" ? "The Lightning payment hash. The lawyer's node was paid with it, which proves the payment."
                : lightning ? "The Lightning payment hash. Lightning has no blockchain transaction."
                : "The XBT transaction ID."}
            </Typography>
          </Box>
        )}
      </Box>

      <Button variant="contained" onClick={onDone} sx={{ width: "100%", maxWidth: 560, minHeight: 48 }}>Done</Button>
    </Box>
  );
}

/** An XBTPay payment seen in the mempool but not yet in a block (sweep X2/X3). Nothing is booked
 * yet: a payment that isn't in a block can still be replaced, so the time is only held and the
 * booking follows at 1 confirmation, made by the server if the client has left. */
export function PaymentSeenView({ when, amountSats, reference, onDone }: {
  when: string; amountSats: number | null; reference: string | null; onDone: () => void;
}) {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3.5 }}>
      <Box role="status" sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1.75, textAlign: "center", maxWidth: 520 }}>
        <Box aria-hidden sx={(t) => ({
          width: 76, height: 76, boxSizing: "border-box", borderRadius: 999, border: 4, borderColor: "warning.main",
          bgcolor: alpha(t.palette.warning.main, 0.12), color: "warning.main", display: "inline-flex", alignItems: "center", justifyContent: "center",
        })}>
          <ScheduleIcon sx={{ fontSize: 40 }} />
        </Box>
        <Typography variant="overline" color="text.secondary" sx={{ mt: 0.75, lineHeight: 1.6 }}>Payment seen</Typography>
        <Typography variant="h2" sx={{ m: 0, fontSize: 40, lineHeight: 1.1 }}>Your time is held.</Typography>
        <Typography sx={{ fontSize: 15, lineHeight: 1.6 }}>
          We book your consultation as soon as the network confirms your payment, usually within about 10 minutes.
        </Typography>
      </Box>

      <Box sx={{ width: "100%", maxWidth: 560, textAlign: "left" }}>
        <Notice tone="warning">
          <strong>Waiting for 1 confirmation.</strong> You can leave this page: you&apos;ll be booked and notified when it confirms.
        </Notice>
      </Box>

      <Box component="dl" sx={{ m: 0, width: "100%", maxWidth: 560, display: "flex", flexDirection: "column", borderTop: 1, borderColor: "divider" }}>
        {when && <Box sx={rowSx}><Row label="Consultation">{when}</Row></Box>}
        {amountSats != null && (
          <Box sx={rowSx}><Row label="Sent"><Box component="span" sx={{ fontWeight: 600 }}>{amountSats.toLocaleString()} sats</Box></Row></Box>
        )}
        {reference && (
          <Box sx={{ ...rowSx, display: "flex", flexDirection: "column", gap: 0.5 }}>
            <Row label="Reference"><Box component="span" sx={{ ...monoSx, fontSize: 14, wordBreak: "break-all" }}>{reference}</Box></Row>
            <Typography variant="body2" color="text.secondary" sx={{ textAlign: "right", lineHeight: 1.5 }}>The XBT transaction ID.</Typography>
          </Box>
        )}
      </Box>

      <Button variant="contained" onClick={onDone} sx={{ width: "100%", maxWidth: 560, minHeight: 48 }}>Done</Button>
    </Box>
  );
}
