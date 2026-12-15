// What the waiting screen and the lawyer's alerts say when a client has paid for the consultation.
// This runs when a client opens a paid consultation's room, someone else tries to join it, or the
// lawyer's earlier call ends to make way. They would report "it says this consultation is private",
// "stuck on 'finishing the previous consultation'" or "my call ended when my next client arrived".

export type PaidLobbyState = "private" | "waiting-previous";

export interface LobbyCopy {
  title: string;
  body: string;
}

export function lobbyCopy(state: PaidLobbyState): LobbyCopy {
  return state === "private"
    ? { title: "This consultation is private", body: "It is only for the client who booked it." }
    : {
        title: "Your lawyer is finishing the previous consultation",
        body: "You'll be let in automatically.",
      };
}

export type PaidClientAlertKind = "paid-client-arriving" | "paid-client-waiting";

export function paidClientAlert(kind: PaidClientAlertKind, displayName?: string | null): string {
  const name = displayName?.trim() || "Your client";
  return kind === "paid-client-arriving"
    ? `${name} has paid and is joining now.`
    : `${name} has paid and is waiting. They'll join when this consultation ends.`;
}

/** Any reason this page does not know keeps the generic wording, so a new server-side source
 *  degrades to it rather than to nothing. */
export function sessionEndedText(reason: string | null | undefined): string {
  if (reason === "session-time-limit") return "Time's up — this session has reached its limit.";
  if (reason === "paid-booking-start") return "Your next client has paid and is joining. Rejoin your room.";
  return "This session has been officially ended.";
}
