import { lobbyCopy, paidClientAlert, sessionEndedText } from "../../components/Video/lobbyCopy";

describe("lobbyCopy", () => {
  it("tells a client refused by a paid booking that the consultation is private", () => {
    expect(lobbyCopy("private")).toEqual({
      title: "This consultation is private",
      body: "It is only for the client who booked it.",
    });
  });

  it("tells a paid client the earlier consultation is finishing and they will be let in", () => {
    expect(lobbyCopy("waiting-previous")).toEqual({
      title: "Your lawyer is finishing the previous consultation",
      body: "You'll be let in automatically.",
    });
  });
});

describe("paidClientAlert", () => {
  it("tells the lawyer a paid client is joining now", () => {
    expect(paidClientAlert("paid-client-arriving", "Ana")).toBe("Ana has paid and is joining now.");
  });

  it("tells the lawyer a paid client is waiting for this consultation to end", () => {
    expect(paidClientAlert("paid-client-waiting", "Ana")).toBe(
      "Ana has paid and is waiting. They'll join when this consultation ends.",
    );
  });

  it("falls back to 'Your client' without a name", () => {
    expect(paidClientAlert("paid-client-arriving", "  ")).toBe("Your client has paid and is joining now.");
  });
});

describe("sessionEndedText", () => {
  it("explains a session ended so the next paid client can join", () => {
    expect(sessionEndedText("paid-booking-start")).toBe(
      "Your next client has paid and is joining. Rejoin your room.",
    );
  });

  it("keeps the time limit and generic wording", () => {
    expect(sessionEndedText("session-time-limit")).toBe("Time's up — this session has reached its limit.");
    expect(sessionEndedText(null)).toBe("This session has been officially ended.");
    expect(sessionEndedText("something-new")).toBe("This session has been officially ended.");
  });
});
