//! Keeps a video call's shared state in step: who is in, the lobby, raised hands, the shown file.
//! A client who paid is let in by the server and the lawyer is told; anyone else is turned away.
//! This runs when the user joins or leaves a call, knocks, is let in, shares a screen, or presents
//! or stops a file; problems look like being stuck in the lobby, others not seeing a shared file,
//! or a stuck presentation.

use actix::{
    Actor, ActorContext, Addr, AsyncContext, Context, Handler, Message, Recipient, StreamHandler,
};
use actix_web::{web, HttpRequest, HttpResponse};
use actix_web_actors::ws;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tracing::{error, info, warn};

use super::audio_health::{self, AudioHealthTotals, LineCtx};
use super::chat_report;
use super::conn_report::{self, ConnReport};
use crate::components::authentication::global_auth::decode_access_token;
use crate::components::authentication::room_auth::{
    account_is_active, booking_ends_at, clear_room_admissions, current_paid_booking,
    has_live_admission, other_account_admissions, paid_lock, record_admission, room_access,
    RoomAccess,
};
use crate::components::errors::ApiError;
use crate::components::services::notifications::{
    create_notification, CreateNotificationParams, NotifType,
};
use crate::components::services::session_document_lifecycle::withdraw_ended_session;

// Top-level imports and actor declarations stay the same

/// A room member's display name plus their stable Nostr identity (npub), when known.
///
/// `npub` is an opaque, client-supplied pass-through — same trust model as
/// `display_name` — used by the frontend to key pairwise room-chat MLS lines.
/// It is never validated or persisted server-side.
#[derive(Clone, Debug)]
pub struct RoomParticipant {
    pub display_name: String,
    pub npub: Option<String>,
    /// The authenticated account, from the socket's token. Lets a paid booking tell "another
    /// client is still in the call" from the same client on a second device.
    pub user_id: i32,
}

/// Actor that manages WebSocket sessions and room memberships.
///
/// It maintains a map of peer IDs to their message recipients and tracks
/// which peers are in which rooms to facilitate WebRTC signaling.
/// A peer waiting in the lobby for the host to admit or deny them.
///
/// Was a bare `(Recipient, String, String)` tuple; promoted to a struct when `user_id`
/// joined it, because the admit path needs a durable identity to write a `room_admissions`
/// row against and a four-field tuple of two same-typed strings is a bug waiting to happen.
struct PendingPeer {
    addr: Recipient<WebRTCMessage>,
    /// Where an Admit is delivered: the knocking socket itself, so it can mark itself allowed
    /// to `join` before the client is told. See [`LobbyAdmitted`].
    admit_addr: Recipient<LobbyAdmitted>,
    display_name: String,
    room_id: String,
    /// Authenticated account behind this peer, from the socket's access token. Unlike the
    /// peer id (ephemeral, client-supplied) this survives a reconnect, so an admission
    /// recorded against it still applies when the client comes back.
    user_id: i32,
}

pub struct WebSocketManager {
    /// Active WebSocket sessions mapped by peer ID.
    sessions: Arc<Mutex<HashMap<String, Recipient<WebRTCMessage>>>>,
    /// Room memberships mapped by room ID, keyed by peer ID.
    rooms: Arc<Mutex<HashMap<String, HashMap<String, RoomParticipant>>>>,
    /// Peers waiting in the lobby, keyed by peer id.
    pending: Arc<Mutex<HashMap<String, PendingPeer>>>,
    /// Paid clients waiting for the earlier call in their lawyer's room to end, keyed by peer
    /// id. Never shown to the lawyer as a knock: ending that call lets them in by itself.
    paid_waiting: Arc<Mutex<HashMap<String, PendingPeer>>>,
    /// Host (admin/lawyer) peer ID per room. Used to detect host absence and authorize end-session.
    host_peers: Arc<Mutex<HashMap<String, String>>>,
    /// Active screen shares per room: room_id → (sharer peer id, raw screen-share-start JSON).
    /// Keyed by peer for the same reason as `recordings` below: a sharer who drops without
    /// sending `screen-share-stop` (tab close, crash, or the host ending the session) would
    /// otherwise leave the share retained here and replayed to every future joiner as a
    /// spotlight on someone who is no longer in the room.
    screen_shares: Arc<Mutex<HashMap<String, (String, String)>>>,
    /// Rooms with a recording in progress: room_id → (recorder peer id, raw start JSON).
    /// Retained so a late joiner is told they are being recorded, and keyed by peer so a
    /// recorder who drops without sending `recording-stop` does not leave a phantom
    /// indicator on everyone else's screen.
    recordings: Arc<Mutex<HashMap<String, (String, String)>>>,
    /// When the host went absent, per room. Set on host departure (explicit Leave, tab
    /// close, crash — all land in UnregisterSession), cleared when the host rejoins.
    /// A room lingering here past HOST_ABSENCE_GRACE has its session ended by the sweep.
    host_absent_since: Arc<Mutex<HashMap<String, Instant>>>,
    /// Document currently presented per room: room_id → (raw present-doc JSON, presenter's
    /// user id). Retained so a late joiner is shown what is already on the room's stage,
    /// mirroring `screen_shares`. Cleared on stop-present-doc and session end. The presenter
    /// is kept because only they or the room's lawyer may take it down.
    presented_docs: Arc<Mutex<HashMap<String, (String, i32)>>>,
    /// Rooms whose shared document editor is open: room_id → raw editor-open JSON.
    /// Broadcast rather than local, because opening the editor has to open it for
    /// everyone — `selectedQuill` is the lawyer's own Zustand state and reaches nobody
    /// else, which is why gating the editor column on it alone hid it from every client.
    shared_editor: Arc<Mutex<HashMap<String, String>>>,
    /// Peers with a raised hand, per room. Same reason: without this a joiner
    /// sees every hand as lowered. Entries are dropped when the peer leaves.
    raised_hands: Arc<Mutex<HashMap<String, HashSet<String>>>>,
    /// Peers whose camera is currently off, per room. Same replay need as
    /// `raised_hands` — without this, a joiner who arrives after someone has
    /// already turned their camera off never learns that peer's camera state,
    /// since "camera-off"/"camera-on" are otherwise one-shot broadcasts to
    /// whoever happens to already be connected. Entries are dropped when the
    /// peer leaves.
    cameras_off: Arc<Mutex<HashMap<String, HashSet<String>>>>,
    /// Peers whose mic is currently muted, per room. Same replay need as `cameras_off` —
    /// without this, a joiner who arrives after someone has already muted never learns
    /// that peer's mute state, since "mute"/"unmute" are otherwise one-shot broadcasts to
    /// whoever happens to already be connected. Entries are dropped when the peer leaves.
    muted: Arc<Mutex<HashMap<String, HashSet<String>>>>,
    /// When each room's session started, keyed by room id. Set when the host takes the room
    /// (see RegisterSession), cleared only by `end_session_for_room`.
    ///
    /// Deliberately keyed off the *host* arriving rather than the first participant: a client
    /// sitting in the room before their lawyer shows up has not started anything, and starting
    /// the clock then would spend their time waiting.
    session_clocks: Arc<Mutex<HashMap<String, SessionClock>>>,
    /// Shared database pool used to persist denormalized live occupancy.
    db_pool: PgPool,
}

/// One room's session timer. `Instant` rather than `SystemTime` so a clock step (NTP correction,
/// a suspended VM resuming) can't shorten or extend a live session.
struct SessionClock {
    started: Instant,
    /// When the booked time is over, measured from `started`: 60 minutes from the booking's start
    /// for a booked session, from the session's start for a walk-in. Nothing ends here; the
    /// warning counts down to it and the banner switches to the room-closing countdown after it.
    booked: Duration,
    /// When the room is force-ended: always `booked` plus the 20-minute leeway. Sent as
    /// `totalSeconds`, which older clients count down against.
    cap: Duration,
    /// Whether the marks came from a booking. A walk-in clock switches to the first booked
    /// joiner's booking; a booked one never changes, so the next client cannot stretch it.
    from_booking: bool,
    /// Whether the "10 minutes left" warning has already gone out. Without this the sweep
    /// would re-send it on every tick for the whole final stretch.
    warned: bool,
}

impl WebSocketManager {
    /// Creates a new manager with empty sessions and rooms.
    pub fn new(db_pool: PgPool) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            rooms: Arc::new(Mutex::new(HashMap::new())),
            pending: Arc::new(Mutex::new(HashMap::new())),
            paid_waiting: Arc::new(Mutex::new(HashMap::new())),
            host_peers: Arc::new(Mutex::new(HashMap::new())),
            screen_shares: Arc::new(Mutex::new(HashMap::new())),
            recordings: Arc::new(Mutex::new(HashMap::new())),
            host_absent_since: Arc::new(Mutex::new(HashMap::new())),
            presented_docs: Arc::new(Mutex::new(HashMap::new())),
            shared_editor: Arc::new(Mutex::new(HashMap::new())),
            raised_hands: Arc::new(Mutex::new(HashMap::new())),
            cameras_off: Arc::new(Mutex::new(HashMap::new())),
            muted: Arc::new(Mutex::new(HashMap::new())),
            session_clocks: Arc::new(Mutex::new(HashMap::new())),
            db_pool,
        }
    }
}

const MAX_ROOM_USERS: usize = 5;

/// How long a session survives after the host leaves before the server ends it.
///
/// "Leave Call" is deliberately temporary: the lawyer can step out and rejoin, and
/// clients stay in the room meanwhile to finish session business — notably downloading
/// documents created during the call. Only an explicit "End Session", or this window
/// elapsing, actually ends the session. Override with `SESSION_HOST_GRACE_SECS`.
fn host_absence_grace() -> Duration {
    Duration::from_secs(
        std::env::var("SESSION_HOST_GRACE_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(3600),
    )
}

/// Hard ceiling on how long one session may run, measured from the host taking the room.
///
/// Unlike `host_absence_grace`, nothing resets or pauses this: a lawyer stepping out burns
/// session time, because a pausable cap is an extension mechanism by another name. Only an
/// explicit "End Session" stops it early.
///
/// `SESSION_BOOKED_DURATION_SECS` exists to make the flow testable in a couple of minutes rather
/// than the full hour. Deliberately **not** wired into `docker-compose.deploy.yaml` — the limit is
/// policy, and a deployed override would be a hole in it.
///
/// **60 minutes booked, room closed at 80.** Booking hands out 50-minute slots on the hour
/// (`bookingAvailability.ts`'s `SLOT_MINUTES`); the stated limit is the hour, and the room keeps
/// running 20 minutes past it so a consultation running over is not cut off mid-sentence. Ending
/// is not cosmetic: it erases the session's documents (`erase_ended_session`).
fn session_booked_duration() -> Duration {
    Duration::from_secs(
        std::env::var("SESSION_BOOKED_DURATION_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(60 * 60),
    )
}

/// How long the room keeps running past the booked time. A constant, not an env var: the owner's
/// rule is "20 minutes, never more", and anything configurable here is an extension mechanism.
const SESSION_LEEWAY: Duration = Duration::from_secs(20 * 60);

/// Where the booked mark sits past a booking's `end_time`: a 50-minute slot plus these 10 minutes
/// is the hour counted from the booking's start. Keep `SLOT_MINUTES + this == booked time`.
const BOOKED_PAST_SLOT_END: Duration = Duration::from_secs(10 * 60);

/// The booked mark and force-end for a new clock, from the time left until the booking's end
/// (`None` for a walk-in), plus whether they came from a booking.
fn clock_marks(left_to_booking_end: Option<Duration>) -> (Duration, Duration, bool) {
    let booked = left_to_booking_end
        .map(|left| left + BOOKED_PAST_SLOT_END)
        .unwrap_or_else(session_booked_duration);
    (
        booked,
        booked + SESSION_LEEWAY,
        left_to_booking_end.is_some(),
    )
}

/// The marks a walk-in clock takes when a booked client joins `elapsed` into it.
fn marks_after(elapsed: Duration, left_to_booking_end: Duration) -> (Duration, Duration) {
    let booked = elapsed + left_to_booking_end + BOOKED_PAST_SLOT_END;
    (booked, booked + SESSION_LEEWAY)
}

/// Time from now to a booking's end, or `None` without one or once it has passed (a socket held
/// open past its booking must not start a session that ends on arrival).
fn time_until(deadline: Option<DateTime<Utc>>) -> Option<Duration> {
    (deadline? - Utc::now())
        .to_std()
        .ok()
        .filter(|d| !d.is_zero())
}

/// How long before the booked mark participants are warned. Clamped below the booked time: a lead
/// equal to or longer than it would make the warning threshold zero or negative, firing it at t=0
/// for every session.
fn session_warning_lead() -> Duration {
    let max = session_booked_duration();
    let lead = Duration::from_secs(
        std::env::var("SESSION_WARNING_LEAD_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(600),
    );
    if lead >= max {
        // Half the session is a sane fallback: still a real warning, still strictly inside.
        max / 2
    } else {
        lead
    }
}

/// What the sweep should do with one room's clock this tick.
#[derive(Debug, PartialEq, Eq)]
enum ClockAction {
    /// Nothing to do — either too early, or the warning has already gone out.
    Idle,
    /// Send the "booked time ends soon" warning, once.
    Warn,
    /// The cap is reached; end the session.
    End,
}

/// Pure decision for one clock, split out from the sweep so it is testable without an actor,
/// a room, or a running runtime.
///
/// `End` is checked before `Warn` so that a tick delayed past the cap (a busy server, a suspended
/// process) still ends the session rather than emitting a pointless warning and waiting another
/// interval.
fn session_clock_action(clock: &SessionClock, now: Instant, lead: Duration) -> ClockAction {
    let elapsed = now.saturating_duration_since(clock.started);
    if elapsed >= clock.cap {
        return ClockAction::End;
    }
    if !clock.warned && elapsed >= clock.booked.saturating_sub(lead) {
        return ClockAction::Warn;
    }
    ClockAction::Idle
}

/// How often the session-cap sweep runs. Sets the worst-case lateness of both the warning and the
/// end, so it is deliberately much shorter than either threshold.
const SESSION_LIMIT_SWEEP_INTERVAL: Duration = Duration::from_secs(15);

/// Server-to-client ping cadence. Browser WebSocket responds to Ping frames automatically.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);
/// Close the connection if no Pong received within this window.
const CLIENT_TIMEOUT: Duration = Duration::from_secs(45);

fn parse_room_id(room_id: &str) -> Option<i32> {
    room_id.parse::<i32>().ok()
}

/// Splits a room snapshot into the two parallel maps the frontend expects on
/// "room-participants": display names (existing contract, unchanged shape) and
/// npubs (new, additive field consumed by pairwise room-chat MLS session setup).
fn split_snapshot(
    snapshot: &HashMap<String, RoomParticipant>,
) -> (HashMap<String, String>, HashMap<String, Option<String>>) {
    let mut names = HashMap::with_capacity(snapshot.len());
    let mut npubs = HashMap::with_capacity(snapshot.len());
    for (peer_id, participant) in snapshot {
        names.insert(peer_id.clone(), participant.display_name.clone());
        npubs.insert(peer_id.clone(), participant.npub.clone());
    }
    (names, npubs)
}

async fn adjust_room_presence(pool: PgPool, room_id: &str, delta: i32, source: &str) {
    let Some(room_id_i32) = parse_room_id(room_id) else {
        warn!(
            room_id,
            source, "[presence] failed to adjust room count: invalid room id"
        );
        return;
    };

    // Atomic increment/decrement avoids races when multiple join/leave events are in-flight.
    let result = sqlx::query!(
        "UPDATE rooms SET user_count = GREATEST(user_count + $1, 0) WHERE room_id = $2",
        delta,
        room_id_i32
    )
    .execute(&pool)
    .await;

    match result {
        Ok(_) => info!(
            room_id = room_id_i32,
            delta, source, "[presence] room occupancy adjusted"
        ),
        Err(err) => {
            error!(room_id = room_id_i32, delta, source, error = %err, "[presence] failed adjusting room occupancy")
        }
    }
}

/// Reconciles persisted room presence at server startup.
///
/// Since active websocket sessions start empty on fresh boot, persisted room
/// occupancy is reset so stale counts (for example false 5/5) are healed.
pub async fn reconcile_room_presence_on_startup(pool: &PgPool) -> Result<u64, sqlx::Error> {
    // Reset stale user counts only — preserve `active` which reflects lawyer login state.
    let result = sqlx::query!("UPDATE rooms SET user_count = 0 WHERE user_count <> 0")
        .execute(pool)
        .await?;

    let rows_affected = result.rows_affected();
    info!(rows_affected, "[presence] startup reconciliation complete");
    Ok(rows_affected)
}

impl WebSocketManager {
    /// Tears a session down: broadcasts `session-ended` to everyone still in the room,
    /// drops the room and its host/absence bookkeeping, and reconciles the DB count.
    ///
    /// Shared by the host's explicit "End Session" and by the host-absence sweep, so the
    /// two cannot drift into ending sessions differently. Authorization is the caller's
    /// job — the `EndSession` handler checks the sender is the host; the sweep has no
    /// sender to check, since it fires precisely because the host is gone.
    /// The room's members whose sockets are still open. PeerJS mints a fresh id on every
    /// reconnect, so the map also holds entries whose socket closed long ago.
    fn live_peers(&self, room_id: &str) -> Vec<(String, RoomParticipant)> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        rooms
            .get(room_id)
            .map(|r| {
                r.iter()
                    .filter(|(peer_id, _)| {
                        sessions
                            .get(*peer_id)
                            .map(|addr| addr.connected())
                            .unwrap_or(false)
                    })
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// A paid client knocked and the room is not full. Nobody else in the call: look for a
    /// leftover admission of another account, then decide. Someone else still in it: wait.
    fn paid_knock(
        &self,
        msg: KnockSession,
        live_peers: &[(String, RoomParticipant)],
        ctx: &mut Context<Self>,
    ) {
        let peer = PendingPeer {
            addr: msg.addr,
            admit_addr: msg.admit_addr,
            display_name: msg.display_name,
            room_id: msg.room_id,
            user_id: msg.user_id,
        };
        if other_client_live(live_peers, parse_room_id(&peer.room_id), peer.user_id) {
            self.paid_client_waits(msg.id, peer);
            return;
        }
        let Some(room_id) = parse_room_id(&peer.room_id) else {
            return;
        };
        let pool = self.db_pool.clone();
        let manager = ctx.address();
        let peer_id = msg.id;
        actix::spawn(async move {
            // Unknown counts as stale: ending a session nobody is in costs nothing, while
            // admitting into one that still holds another client would show them its notes.
            let stale_admissions = other_account_admissions(&pool, room_id, peer.user_id)
                .await
                .unwrap_or_else(|e| {
                    error!(error = ?e, room_id, "[lobby] leftover admission lookup failed");
                    true
                });
            manager.do_send(PaidAdmitDecision {
                peer_id,
                peer,
                stale_admissions,
            });
        });
    }

    fn paid_client_waits(&self, peer_id: String, peer: PendingPeer) {
        info!(
            peer_id,
            room_id = peer.room_id,
            user_id = peer.user_id,
            "[lobby] paid client waits for the earlier call to end"
        );
        let _ = peer.addr.try_send(WebRTCMessage {
            from: "server".to_string(),
            to: Some(peer_id.clone()),
            room_id: peer.room_id.clone(),
            content: json!({ "type": "paid-wait" }).to_string(),
        });
        self.tell_lawyer_of_paid_client(&peer, true);
        self.paid_waiting
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(peer_id, peer);
    }

    /// The server lets a paid client in, so the lawyer is told instead of asked: in the call
    /// if they are in it, by the bell otherwise.
    fn tell_lawyer_of_paid_client(&self, peer: &PendingPeer, waiting: bool) {
        let host_peer = self
            .host_peers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&peer.room_id)
            .cloned();
        let host_addr = host_peer.as_ref().and_then(|id| {
            self.sessions
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(id)
                .filter(|addr| addr.connected())
                .cloned()
        });
        if let (Some(host_id), Some(addr)) = (host_peer, host_addr) {
            let kind = if waiting {
                "paid-client-waiting"
            } else {
                "paid-client-arriving"
            };
            let _ = addr.try_send(WebRTCMessage {
                from: "server".to_string(),
                to: Some(host_id),
                room_id: peer.room_id.clone(),
                content: json!({
                    "type": kind,
                    "displayName": peer.display_name,
                    "userId": peer.user_id,
                })
                .to_string(),
            });
            return;
        }
        let Some(lawyer_id) = parse_room_id(&peer.room_id) else {
            return;
        };
        let pool = self.db_pool.clone();
        let (client_id, name) = (peer.user_id, peer.display_name.clone());
        actix::spawn(async move {
            if let Err(e) =
                notify_lawyer_of_paid_client(&pool, lawyer_id, client_id, &name, waiting).await
            {
                error!(error = ?e, lawyer_id, "[lobby] failed to notify the lawyer of a paid client");
            }
        });
    }

    /// The lawyer's Admit. A walk-in who knocked before a paid booking's window opened may
    /// still be waiting when it does; the paid booking wins, and they are told it is private.
    ///
    /// Persisting the admission is what lets an admitted walk-in, who has no booking, reach the
    /// room's Yjs documents (authorized out of process by yjs-server.cjs), and it survives a
    /// reconnect. Best-effort: a failure degrades to "they must knock again", and so does a
    /// failed lock lookup, which admits as before rather than stranding the client.
    fn admit_unless_paid_lock(&self, peer_id: String, peer: PendingPeer) {
        let Some(room_id) = parse_room_id(&peer.room_id) else {
            let _ = peer.admit_addr.try_send(LobbyAdmitted { peer_id });
            return;
        };
        let pool = self.db_pool.clone();
        actix::spawn(async move {
            let locked = paid_lock(&pool, room_id, peer.user_id)
                .await
                .unwrap_or_else(|e| {
                    error!(error = ?e, room_id, "[lobby] paid lock lookup failed; admitting");
                    false
                });
            if locked {
                info!(
                    peer_id,
                    room_id, "[lobby] admit refused: another client's paid consultation"
                );
                let _ = peer.addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(peer_id),
                    room_id: peer.room_id,
                    content: json!({ "type": "private-session" }).to_string(),
                });
                return;
            }
            // Only signal the client. Registration happens when they send `join` afterward,
            // which the socket accepts only once it has handled LobbyAdmitted.
            if peer
                .admit_addr
                .try_send(LobbyAdmitted {
                    peer_id: peer_id.clone(),
                })
                .is_err()
            {
                warn!(
                    peer_id,
                    room_id, "[lobby] pending peer's socket is gone; admit not delivered"
                );
            }
            if let Err(e) = record_admission(&pool, room_id, peer.user_id).await {
                error!(error = ?e, room_id, user_id = peer.user_id, "[lobby] failed to record admission");
            }
        });
    }

    fn end_session_for_room(&self, room_id: &str, source: &str) {
        self.end_session_for_room_then(room_id, source, Vec::new());
    }

    /// Ends the session, then lets in `admit_after` plus every paid client waiting for it, into
    /// the fresh session. They are admitted inside the same task that clears the old
    /// admissions and bumps the epoch, after both: run beside them, the clear could delete the
    /// new admission, or the admission could land on the old epoch.
    fn end_session_for_room_then(
        &self,
        room_id: &str,
        source: &str,
        mut admit_after: Vec<(String, PendingPeer)>,
    ) {
        {
            let mut waiting = self.paid_waiting.lock().unwrap_or_else(|p| p.into_inner());
            let ids: Vec<String> = waiting
                .iter()
                .filter(|(_, p)| p.room_id == room_id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                if let Some(peer) = waiting.remove(&id) {
                    admit_after.push((id, peer));
                }
            }
        }
        if let Some(id) = parse_room_id(room_id) {
            let pool = self.db_pool.clone();
            actix::spawn(async move {
                if let Err(e) =
                    crate::components::api::guest_links::close_room_guest_links(&pool, id).await
                {
                    error!(error = ?e, room_id = id, "[session] failed to close guest links");
                }
            });
        }
        let peer_ids_in_room: Vec<String> = {
            let mut rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
            let ids = rooms
                .get(room_id)
                .map(|r| r.keys().cloned().collect())
                .unwrap_or_default();
            rooms.remove(room_id);
            ids
        };

        {
            let mut host_peers = self.host_peers.lock().unwrap_or_else(|p| p.into_inner());
            host_peers.remove(room_id);
        }

        {
            let mut absent = self
                .host_absent_since
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            absent.remove(room_id);
        }

        {
            // The only place a session clock is ever cleared. Room ids are the lawyer's own id and
            // so are reused across back-to-back bookings — without this the next session would
            // inherit the previous one's elapsed time and be cut short.
            let mut clocks = self
                .session_clocks
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            clocks.remove(room_id);
        }

        {
            let mut presented = self
                .presented_docs
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            presented.remove(room_id);
            let mut editor = self.shared_editor.lock().unwrap_or_else(|p| p.into_inner());
            editor.remove(room_id);
            let mut recordings = self.recordings.lock().unwrap_or_else(|p| p.into_inner());
            recordings.remove(room_id);
            let mut screen_shares = self.screen_shares.lock().unwrap_or_else(|p| p.into_inner());
            screen_shares.remove(room_id);
            let mut hands = self.raised_hands.lock().unwrap_or_else(|p| p.into_inner());
            hands.remove(room_id);
            let mut cameras_off = self.cameras_off.lock().unwrap_or_else(|p| p.into_inner());
            cameras_off.remove(room_id);
        }

        let recipients: Vec<(String, _)> = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            peer_ids_in_room
                .iter()
                .filter_map(|id| sessions.get(id).map(|addr| (id.clone(), addr.clone())))
                .collect()
        };

        // Hand the next session a clean Yjs namespace. Done here rather than in the
        // EndSession handler because the absent-host sweep ends sessions through this same
        // function — bumping in the handler alone would give an expired session's
        // successor the previous client's documents and chat.
        //
        // The bump must land BEFORE anyone is told the session ended: `session-ended` is
        // what sends a client back to rejoin, and rejoining reads the epoch. So the
        // broadcast rides inside this future rather than racing it, and a failed bump
        // still ends the session — leaving everyone stuck in a dead room would be worse
        // than a shared namespace.
        let room_id_i32 = parse_room_id(room_id);
        let pool = self.db_pool.clone();
        let room_id_owned = room_id.to_string();
        // Built here rather than inside the future: `source` is a borrow that does not outlive
        // this method, and the future has to be 'static.
        //
        // Carrying the reason lets the client explain itself — "the time is up" and "your
        // lawyer ended the session" warrant different copy, and the overlay said the latter for
        // both until this was added.
        let session_ended_content =
            json!({ "type": "session-ended", "reason": source }).to_string();
        actix::spawn(async move {
            let mut epoch_bumped = false;
            if let Some(id) = room_id_i32 {
                if let Err(e) = clear_room_admissions(&pool, id).await {
                    error!(error = ?e, room_id = id, "[session] failed to clear admissions");
                }
                match sqlx::query!(
                    "UPDATE rooms SET session_epoch = session_epoch + 1 WHERE room_id = $1",
                    id
                )
                .execute(&pool)
                .await
                {
                    Ok(_) => epoch_bumped = true,
                    Err(e) => {
                        error!(error = ?e, room_id = id, "[session] failed to bump session epoch");
                    }
                }
            }

            for (peer_id, addr) in recipients {
                let _ = addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(peer_id),
                    room_id: room_id_owned.clone(),
                    content: session_ended_content.clone(),
                });
            }

            // Access to the session's documents ends with the session. The bytes outlive it —
            // the bucket's retention policy refuses a delete until it expires — so this
            // withdraws (soft-deletes) and the timed sweep erases once that is permitted.
            //
            // Gated on the bump actually landing, because it selects everything below the room's
            // *current* epoch — after a failed bump that would mean the session still in
            // progress, withdrawing live documents instead of finished ones.
            if epoch_bumped {
                if let Some(id) = room_id_i32 {
                    withdraw_ended_session(&pool, id).await;
                }
            }

            // The lawyer was just sent out of the call, so the bell is their only sign. Admitted
            // even after a failed bump, like the session ending anyway: a paid client stranded
            // outside a room nobody is in would be worse.
            if let Some(id) = room_id_i32 {
                for (peer_id, peer) in admit_after {
                    if let Err(e) = record_admission(&pool, id, peer.user_id).await {
                        error!(error = ?e, room_id = id, user_id = peer.user_id, "[lobby] failed to record paid admission");
                    }
                    if let Err(e) = notify_lawyer_of_paid_client(
                        &pool,
                        id,
                        peer.user_id,
                        &peer.display_name,
                        false,
                    )
                    .await
                    {
                        error!(error = ?e, room_id = id, "[lobby] failed to notify the lawyer of a paid client");
                    }
                    info!(
                        peer_id,
                        room_id = id,
                        user_id = peer.user_id,
                        "[lobby] paid client let in after the earlier session ended"
                    );
                    let _ = peer.admit_addr.try_send(LobbyAdmitted { peer_id });
                }
            }
        });

        // Decrement DB count for each peer that was removed from the room.
        let peer_count = peer_ids_in_room.len() as i32;
        if peer_count > 0 {
            let pool = self.db_pool.clone();
            let room_id_for_sync = room_id.to_string();
            let source = source.to_string();
            actix_web::rt::spawn(async move {
                adjust_room_presence(pool, &room_id_for_sync, -peer_count, &source).await;
            });
        }

        info!(
            room_id,
            peer_count, source, "[session] room torn down; session-ended queued"
        );
    }

    /// Clears one peer's per-room ephemeral state: raised hand, camera-off, muted, and (if
    /// they were the sharer) the active screen share. Shared by `UnregisterSession` (a
    /// graceful leave) and the stale-peer reap in `RegisterSession` (an ungraceful one) so
    /// the two paths cannot silently diverge — which is exactly how a reaped sharer's screen
    /// share survived as an unclearable ghost spotlight until now. Returns whether `peer_id`
    /// was the room's active recorder: unlike the other stores, a dropped recording doesn't
    /// self-heal via `user-left` and needs the caller to broadcast `recording-stop` to
    /// survivors itself.
    fn clear_peer_ephemeral_state(&self, room_id: &str, peer_id: &str) -> bool {
        {
            let mut hands = self.raised_hands.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = hands.get_mut(room_id) {
                set.remove(peer_id);
            }
        }
        {
            let mut cameras_off = self.cameras_off.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = cameras_off.get_mut(room_id) {
                set.remove(peer_id);
            }
        }
        {
            let mut muted = self.muted.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = muted.get_mut(room_id) {
                set.remove(peer_id);
            }
        }
        {
            let mut screen_shares = self.screen_shares.lock().unwrap_or_else(|p| p.into_inner());
            if screen_shares
                .get(room_id)
                .is_some_and(|(peer, _)| peer == peer_id)
            {
                screen_shares.remove(room_id);
            }
        }
        let mut recordings = self.recordings.lock().unwrap_or_else(|p| p.into_inner());
        if recordings
            .get(room_id)
            .is_some_and(|(peer, _)| peer == peer_id)
        {
            recordings.remove(room_id);
            true
        } else {
            false
        }
    }

    /// Ends any session whose host has been absent longer than the grace window.
    ///
    /// "Leave Call" is temporary by design — the lawyer may step out and rejoin, and
    /// clients stay meanwhile to finish session business such as downloading documents.
    /// This is the backstop for the host who never returns, so clients get an end card
    /// instead of waiting in the room indefinitely.
    fn expire_absent_host_sessions(&self) {
        let grace = host_absence_grace();
        let expired: Vec<String> = {
            let absent = self
                .host_absent_since
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            absent
                .iter()
                .filter(|(_, since)| since.elapsed() >= grace)
                .map(|(room_id, _)| room_id.clone())
                .collect()
        };

        for room_id in expired {
            info!(
                room_id,
                grace_secs = grace.as_secs(),
                "[session] host absent past grace window — ending session"
            );
            self.end_session_for_room(&room_id, "host-absence-timeout");
        }
    }

    /// Warns rooms approaching the session cap, and ends the ones that have reached it.
    ///
    /// One pass handles both thresholds on purpose: splitting them would take the same lock twice
    /// and let the warn and end decisions disagree about a room that crossed both between ticks.
    /// `warned` is flipped inside the collecting lock, so the warning goes out exactly once even
    /// if a later tick overlaps.
    fn enforce_session_time_limit(&self) {
        let lead = session_warning_lead();
        let now = Instant::now();

        let mut to_warn: Vec<(String, u64, u64, u64)> = Vec::new();
        let mut to_end: Vec<String> = Vec::new();

        {
            let mut clocks = self
                .session_clocks
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            for (room_id, clock) in clocks.iter_mut() {
                match session_clock_action(clock, now, lead) {
                    ClockAction::End => to_end.push(room_id.clone()),
                    ClockAction::Warn => {
                        clock.warned = true;
                        let elapsed = now.saturating_duration_since(clock.started);
                        to_warn.push((
                            room_id.clone(),
                            clock.cap.saturating_sub(elapsed).as_secs(),
                            clock.cap.as_secs(),
                            clock.booked.saturating_sub(elapsed).as_secs(),
                        ));
                    }
                    ClockAction::Idle => {}
                }
            }
        }

        for (room_id, remaining, total, booked_remaining) in to_warn {
            info!(
                room_id,
                remaining_secs = remaining,
                "[session] approaching time limit — warning participants"
            );
            self.broadcast_time_warning(&room_id, remaining, total, booked_remaining);
        }

        for room_id in to_end {
            info!(room_id, "[session] time limit reached — ending session");
            self.end_session_for_room(&room_id, "session-time-limit");
        }
    }

    /// Tells everyone in a room how long they have left. Carries numbers rather than a rendered
    /// string so the client can phrase it (or count down) without a wire change.
    /// `remainingSeconds` stays "until the room closes", so a client from before the booked mark
    /// existed still counts down to the real end.
    fn broadcast_time_warning(
        &self,
        room_id: &str,
        remaining_secs: u64,
        total_secs: u64,
        booked_remaining_secs: u64,
    ) {
        let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let Some(room) = rooms.get(room_id) else {
            return;
        };
        let content = json!({
            "type": "session-time-warning",
            "remainingSeconds": remaining_secs,
            "totalSeconds": total_secs,
            "bookedRemainingSeconds": booked_remaining_secs,
        })
        .to_string();
        for peer_id in room.keys() {
            if let Some(addr) = sessions.get(peer_id) {
                let _ = addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(peer_id.clone()),
                    room_id: room_id.to_string(),
                    content: content.clone(),
                });
            }
        }
    }

    /// Zeroes out DB `user_count` for any room that has no active in-memory sessions.
    ///
    /// Called on startup and every 60 s to heal counts left behind by crashes,
    /// stale TCP connections, or any other source of drift. Active rooms are
    /// intentionally left alone — their counts are maintained by `adjust_room_presence`.
    fn reconcile_stale_counts(&self) {
        let active_rooms: Vec<i32> = {
            let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
            rooms
                .keys()
                .filter_map(|id| id.parse::<i32>().ok())
                .collect()
        };
        let pool = self.db_pool.clone();
        actix_web::rt::spawn(async move {
            let result = if active_rooms.is_empty() {
                sqlx::query!("UPDATE rooms SET user_count = 0 WHERE user_count <> 0")
                    .execute(&pool)
                    .await
            } else {
                sqlx::query!(
                    "UPDATE rooms SET user_count = 0 WHERE user_count <> 0 AND NOT (room_id = ANY($1))",
                    &active_rooms
                )
                .execute(&pool)
                .await
            };
            match result {
                Ok(r) if r.rows_affected() > 0 => info!(
                    rows = r.rows_affected(),
                    "[presence] stale room counts zeroed"
                ),
                Ok(_) => {}
                Err(e) => error!(error = %e, "[presence] reconcile failed"),
            }
        });
    }
}

impl Actor for WebSocketManager {
    type Context = Context<Self>;

    fn started(&mut self, ctx: &mut Self::Context) {
        // Heal any stale DB counts immediately on startup, then every 60 s.
        self.reconcile_stale_counts();
        ctx.run_interval(Duration::from_secs(60), |act, _| {
            act.reconcile_stale_counts();
            act.expire_absent_host_sessions();
        });

        // Its own, faster interval rather than riding the 60 s one: a warning promised for the
        // 25-minute mark shouldn't land up to a minute late, and the DB reconcile above has no
        // reason to run four times as often.
        ctx.run_interval(SESSION_LIMIT_SWEEP_INTERVAL, |act, _| {
            act.enforce_session_time_limit();
        });
    }
}

/// Individual WebSocket session actor for a specific connection.
///
/// Manages the lifecycle of a single WebSocket connection and communicates
/// with the `WebSocketManager` for signaling.
pub struct WebSocketSession {
    /// Peer ID assigned to this session.
    id: Option<String>,
    /// Address of the central `WebSocketManager`.
    manager: Addr<WebSocketManager>,
    /// ID of the room this session belongs to.
    room_id: String,
    /// Last heartbeat received — used to detect dead connections.
    hb: Instant,
    /// Authenticated account behind this socket, bound from the access token at upgrade
    /// time in [`ws_index`]. Never client-supplied over the wire.
    user_id: i32,
    /// The account's role from the same token, already reduced to a log-safe word. Only for
    /// the `[audio-health]` and `[conn]` lines; never an authorization input.
    role: String,
    /// May this socket `join` the call? Seeded at upgrade from `room_access` (host, booked
    /// in-window, or an unexpired admission) and flipped by [`LobbyAdmitted`] when the host
    /// admits it live. Without it the knock lobby was advisory: any authenticated account that
    /// sent `join` was put on the roster and dialled by every peer.
    admitted: bool,
    /// Did the lawyer already admit this account in the current meeting? Then its knock (every
    /// page load knocks) lets it straight back in, so a refresh does not make the lawyer admit
    /// it twice. A booked client never admitted is `admitted` but not this, and still knocks.
    readmit: bool,
    /// This account is the client of the paid booking open in the room now. Its knock is
    /// answered by the server, never put to the lawyer.
    paid_client: bool,
    /// A paid booking for someone else is open in the room now and this account was not in
    /// the earlier call, so its knock is refused outright.
    private_locked: bool,
    /// End of the booking this socket entered on, looked up at upgrade (`booking_ends_at`).
    /// Sets the session clock: the host's starts it, a client's switches a walk-in clock.
    booking_ends_at: Option<DateTime<Utc>>,
    /// Has `join` been accepted on this socket? Room signals are ignored until it has, so a
    /// socket that has only knocked cannot broadcast into a room it is not in.
    joined: bool,
    /// First accepted `join`; the `t=` clock of this participant's `[audio-health]` lines. Kept
    /// across a PeerJS re-join, so one call reads as one timeline.
    joined_at: Option<Instant>,
    last_audio_health: Option<Instant>,
    last_conn_report: Option<Instant>,
    last_chat_report: Option<Instant>,
    audio_totals: AudioHealthTotals,
}

/// What a knock on this socket does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KnockRoute {
    /// Admitted earlier in this meeting: straight back in.
    Readmit,
    /// Another client's paid booking is open: refused, the lawyer never hears of it.
    Private,
    /// This client's paid booking is open: the server lets them in.
    Paid,
    /// Everyone else: the lobby, for the lawyer to Admit or Deny.
    Lobby,
}

fn knock_route(readmit: bool, private_locked: bool, paid_client: bool) -> KnockRoute {
    if readmit {
        KnockRoute::Readmit
    } else if private_locked {
        KnockRoute::Private
    } else if paid_client {
        KnockRoute::Paid
    } else {
        KnockRoute::Lobby
    }
}

/// What the server does with a paid client's knock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PaidKnockDecision {
    /// The earlier client is still in the call, which keeps its time; the paid client waits
    /// and is let in when it ends.
    Wait,
    /// Nobody else is in the call but the session still holds another account's admission:
    /// end it first, so the paid client does not inherit that client's notes and chat.
    EndThenAdmit,
    Admit,
}

fn paid_knock_decision(other_client_live: bool, stale_admissions: bool) -> PaidKnockDecision {
    if other_client_live {
        PaidKnockDecision::Wait
    } else if stale_admissions {
        PaidKnockDecision::EndThenAdmit
    } else {
        PaidKnockDecision::Admit
    }
}

/// Whether anyone but the lawyer and this client's own devices is in the call.
fn other_client_live(
    live_peers: &[(String, RoomParticipant)],
    lawyer_id: Option<i32>,
    user_id: i32,
) -> bool {
    live_peers
        .iter()
        .any(|(_, p)| p.user_id != user_id && Some(p.user_id) != lawyer_id)
}

/// Whether an authenticated account owns the room it is connected to.
///
/// Free function so the rule can be tested without standing up an actor. `rooms.room_id` IS
/// the owning lawyer's `users.id` — the same identity `room_auth::room_access` uses for its
/// host path — so this needs nothing but the token's `user_id` and the room name off the URL.
///
/// A room id that will not parse is not this user's room: the upgrade handler already rejected
/// anything non-numeric, so reaching here with one means something is wrong, and the safe
/// answer to "are you the host" is no.
fn owns_room(user_id: i32, room_id: &str) -> bool {
    room_id.parse::<i32>().is_ok_and(|id| id == user_id)
}

/// Anyone in the call may present, and the stage holds one file at a time, so a stop clears it
/// for everyone: only the room's lawyer or whoever put the file up may do that.
fn may_stop_presentation(
    room_id: &str,
    sender_user_id: i32,
    presenter_user_id: Option<i32>,
) -> bool {
    owns_room(sender_user_id, room_id) || presenter_user_id == Some(sender_user_id)
}

/// The peer a `force-mute` names, if its sender may mute anyone at all.
fn force_mute_target(sender_owns_room: bool, text: &str) -> Option<String> {
    if !sender_owns_room {
        return None;
    }
    let to = serde_json::from_str::<serde_json::Value>(text).ok()?["to"]
        .as_str()?
        .to_string();
    (!to.is_empty()).then_some(to)
}

/// The presence messages a socket may send before its `join` is accepted: the lobby itself.
/// Everything else — room broadcasts, screen share, recording, end-session, raw signalling —
/// requires having joined. `admit`/`deny` are open here; who may send those is its own check.
fn allowed_before_join(msg_type: &str) -> bool {
    matches!(msg_type, "join" | "knock" | "admit" | "deny")
}

impl WebSocketSession {
    /// This socket's account is the lawyer whose room this is.
    fn is_owning_lawyer(&self) -> bool {
        owns_room(self.user_id, &self.room_id)
    }

    fn audio_line_ctx(&self) -> (String, &'static str) {
        let peer = audio_health::short_id(self.id.as_deref().unwrap_or("-"));
        let side = if self.is_owning_lawyer() {
            "lawyer"
        } else {
            "client"
        };
        (peer, side)
    }

    fn since_join_ms(&self) -> u64 {
        self.joined_at
            .map_or(0, |at| at.elapsed().as_millis() as u64)
    }

    /// Logs one participant's sound report. Never broadcast: these are for us, not the room.
    fn log_audio_health(&mut self, text: &str) {
        if !audio_health::accept_report(&mut self.last_audio_health, Instant::now()) {
            return;
        }
        let Some(report) = audio_health::parse_audio_health(text) else {
            warn!(
                room_id = self.room_id,
                "[audio-health] rejected a malformed report"
            );
            return;
        };
        let t_ms = self.since_join_ms();
        let (peer, side) = self.audio_line_ctx();
        let ctx = LineCtx {
            room: &self.room_id,
            side,
            role: &self.role,
            peer: &peer,
        };
        let lines = audio_health::format_event_lines(&report, &ctx)
            .into_iter()
            .chain(audio_health::format_report_lines(&report, &ctx, t_ms));
        for line in lines {
            if line.warn {
                warn!("{}", line.text);
            } else {
                info!("{}", line.text);
            }
        }
        self.audio_totals.add(&report, t_ms);
    }

    /// Hands one participant's connection report to the manager, which alone knows who else is
    /// in the room and so can name the members this browser never mentioned.
    fn log_conn_report(&mut self, text: &str) {
        if !audio_health::accept_report(&mut self.last_conn_report, Instant::now()) {
            return;
        }
        let Some(report) = conn_report::parse_conn_report(text) else {
            warn!(room_id = self.room_id, "[conn] rejected a malformed report");
            return;
        };
        let Some(self_id) = self.id.clone() else {
            return;
        };
        let (peer, side) = self.audio_line_ctx();
        self.manager.do_send(ConnReportLog {
            room_id: self.room_id.clone(),
            self_id,
            side,
            role: self.role.clone(),
            peer,
            t_ms: self.since_join_ms(),
            report,
        });
    }

    /// Logs one participant's chat-line report. The clock offset is measured here, against the
    /// server's clock, because a browser cannot tell that its own clock is wrong.
    fn log_chat_report(&mut self, text: &str) {
        if !audio_health::accept_report(&mut self.last_chat_report, Instant::now()) {
            return;
        }
        let Some(report) = chat_report::parse_chat_report(text) else {
            warn!(room_id = self.room_id, "[chat] rejected a malformed report");
            return;
        };
        let server_now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        let t_ms = self.since_join_ms();
        let (peer, side) = self.audio_line_ctx();
        let ctx = LineCtx {
            room: &self.room_id,
            side,
            role: &self.role,
            peer: &peer,
        };
        for line in chat_report::format_chat_lines(&report, &ctx, t_ms, server_now_ms) {
            if line.warn {
                warn!("{}", line.text);
            } else {
                info!("{}", line.text);
            }
        }
    }

    /// Room signals are only accepted from a socket whose `join` was accepted. Logs the refusal
    /// so a client stuck sending state from the lobby is visible rather than silently dropped.
    fn require_joined(&self, msg_type: &str) -> bool {
        if !self.joined {
            warn!(
                peer_id = ?self.id,
                room_id = self.room_id,
                user_id = self.user_id,
                msg_type,
                "[ws] ignoring room signal from a socket that has not joined"
            );
        }
        self.joined
    }
}

impl Actor for WebSocketSession {
    type Context = ws::WebsocketContext<Self>;

    fn started(&mut self, ctx: &mut Self::Context) {
        ctx.run_interval(HEARTBEAT_INTERVAL, |act, ctx| {
            if Instant::now().duration_since(act.hb) > CLIENT_TIMEOUT {
                warn!(peer_id = ?act.id, room_id = act.room_id, "[ws] heartbeat timeout, closing connection");
                ctx.stop();
                return;
            }
            ctx.ping(b"");
        });
    }

    fn stopping(&mut self, _: &mut Self::Context) -> actix::Running {
        // Written here, not from a browser "leave" report: a closed or crashed tab, or a lost
        // network, never sends one, and those are exactly the calls worth reading.
        let (peer, side) = self.audio_line_ctx();
        let ctx = LineCtx {
            room: &self.room_id,
            side,
            role: &self.role,
            peer: &peer,
        };
        if let Some(line) = self.audio_totals.summary_line(&ctx, self.since_join_ms()) {
            if line.warn {
                warn!("{}", line.text);
            } else {
                info!("{}", line.text);
            }
        }
        if let Some(ref id) = self.id {
            println!("Session {} stopping from room {}", id, self.room_id);
            self.manager.do_send(UnregisterSession {
                id: id.clone(),
                room_id: self.room_id.clone(),
            });
        }
        actix::Running::Stop
    }
}

/// Actix message to register a new session with the manager.
#[derive(Message)]
#[rtype(result = "()")]
pub struct RegisterSession {
    /// The unique peer ID.
    pub id: String,
    /// The recipient address to send messages back to the session.
    pub addr: Recipient<WebRTCMessage>,
    /// The room ID the session is joining.
    pub room_id: String,
    /// The human-readable display name sent by the client.
    pub display_name: String,
    /// Role of the joining peer ("admin" for lawyer, None for client).
    pub role: Option<String>,
    /// Stable Nostr identity (npub) of the joining peer, if known — opaque
    /// pass-through, not validated. Used by the frontend for pairwise room-chat.
    pub npub: Option<String>,
    /// End of the joiner's booking, from the socket's upgrade-time lookup.
    pub booking_ends_at: Option<DateTime<Utc>>,
    /// The joiner's account, from the socket's token.
    pub user_id: i32,
}

/// Actix message: admin requests to end the session for all participants.
#[derive(Message)]
#[rtype(result = "()")]
pub struct EndSession {
    pub from_peer_id: Option<String>,
    pub room_id: String,
}

/// Actix message to unregister a session when it disconnects.
#[derive(Message)]
#[rtype(result = "()")]
pub struct UnregisterSession {
    /// The unique peer ID.
    pub id: String,
    /// The room ID the session is leaving.
    pub room_id: String,
}

/// Actix message: client is knocking (waiting in lobby).
#[derive(Message)]
#[rtype(result = "()")]
pub struct KnockSession {
    pub id: String,
    pub addr: Recipient<WebRTCMessage>,
    pub room_id: String,
    pub display_name: String,
    /// Authenticated account behind the knocking peer, carried so the admit path can write
    /// a durable `room_admissions` row against a real identity rather than an ephemeral
    /// peer id.
    pub user_id: i32,
    /// The knocking socket, for delivering an Admit. See [`LobbyAdmitted`].
    pub admit_addr: Recipient<LobbyAdmitted>,
    /// The knocker is the client of the paid booking open in this room now: the server lets
    /// them in itself, and the lawyer is told rather than asked.
    pub paid: bool,
}

/// Actix message: the server checked whether the room's current session still holds another
/// account's admission, for a paid client whose knock found nobody else in the call.
#[derive(Message)]
#[rtype(result = "()")]
struct PaidAdmitDecision {
    peer_id: String,
    peer: PendingPeer,
    stale_admissions: bool,
}

/// Actix message: the host admitted this socket from the lobby.
///
/// Delivered to the session actor rather than as plain text so the socket marks itself
/// `admitted` *before* the client hears "admitted" — the client's `join` then can never arrive
/// ahead of the flag. Not gated on `record_admission` landing: that row serves reconnects and
/// the Yjs document socket, and waiting on it would stall a live admit behind the database.
#[derive(Message)]
#[rtype(result = "()")]
pub struct LobbyAdmitted {
    pub peer_id: String,
}

impl Handler<LobbyAdmitted> for WebSocketSession {
    type Result = ();

    fn handle(&mut self, msg: LobbyAdmitted, ctx: &mut ws::WebsocketContext<Self>) {
        info!(
            peer_id = msg.peer_id,
            room_id = self.room_id,
            user_id = self.user_id,
            "[lobby] socket admitted by host"
        );
        self.admitted = true;
        ctx.text(json!({ "type": "admitted" }).to_string());
    }
}

/// Actix message: lawyer admits or denies a knocking peer.
#[derive(Message)]
#[rtype(result = "()")]
pub struct AdmitOrDeny {
    pub target_id: String,
    pub room_id: String,
    pub admit: bool,
}

/// Generic WebRTC signaling message.
#[derive(Clone, Message, Debug)]
#[rtype(result = "()")]
pub struct WebRTCMessage {
    /// Sender peer ID.
    pub from: String,
    /// Recipient peer ID (if None, typically treated as broadcast).
    pub to: Option<String>,
    /// Room context for the message.
    pub room_id: String,
    /// JSON content of the signal (offer, answer, candidate).
    pub content: String,
}

/// Broadcasts a raw JSON payload to every peer in a room except the sender.
/// Used for screen-share-start / screen-share-stop room-wide notifications.
#[derive(Message, Clone)]
#[rtype(result = "()")]
pub struct ScreenShareBroadcast {
    pub room_id: String,
    pub from_peer_id: String,
    pub content: String,
}

/// Actix message: a participant started or stopped recording the room.
///
/// Separate from `ScreenShareBroadcast` rather than folded into it because the two retain
/// different shapes — recording tracks the recorder's peer id so a mid-recording
/// disconnect can clear it — and because conflating them would put screen share one
/// refactor away from breaking.
#[derive(Message)]
#[rtype(result = "()")]
pub struct RecordingBroadcast {
    pub room_id: String,
    pub from_peer_id: String,
    pub content: String,
}

/// Broadcasts a raw JSON payload to every peer in a room except the sender, with
/// Actix message: the room's lawyer turns one participant's microphone off.
///
/// Delivered only to a peer seated in the sender's own room, so a lawyer cannot reach into
/// another lawyer's call. The client mutes itself and broadcasts the usual "mute"; nothing
/// here can turn a microphone back on.
#[derive(Message)]
#[rtype(result = "()")]
pub struct ForceMute {
    pub room_id: String,
    pub from_peer_id: String,
    pub to_peer_id: String,
}

/// no side-effect state — unlike ScreenShareBroadcast, which also tracks
/// late-joiner replay state keyed on the payload's content. Used for raise-hand
/// / lower-hand, where there is nothing to replay to a peer who joins afterward.
#[derive(Message, Clone)]
#[rtype(result = "()")]
pub struct RoomBroadcast {
    pub room_id: String,
    pub from_peer_id: String,
    pub from_user_id: i32,
    pub content: String,
}

// Handlers for Manager
impl Handler<RegisterSession> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: RegisterSession, _: &mut Self::Context) {
        info!(
            peer_id = msg.id,
            room_id = msg.room_id,
            display_name = msg.display_name,
            "[presence] register session request"
        );
        // NOTE: both guards below are held for the **entire** body of this handler — there is no
        // early release. So anything called from here must not lock `sessions` or `rooms` again:
        // std Mutex is not reentrant, and re-locking deadlocks this thread against itself while it
        // still holds them, freezing all presence traffic for every room. Send inline using these
        // guards instead of reaching for a broadcast helper.
        let mut sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rooms = self
            .rooms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        // Reap peers whose WebSocket actor is gone before counting occupancy.
        //
        // `already_in_room` below is a peerId lookup, but PeerJS issues a NEW peerId on
        // every reconnect — so a rejoining person is never recognised as themselves.
        // Their previous entry lingers, keeps consuming a slot, and after MAX_ROOM_USERS
        // rejoins the room is permanently "full" for everyone, the host included (the
        // host then gets `room-full` and loses their own room). Reaping on liveness
        // reclaims those slots precisely — unlike matching on display_name, it never
        // evicts a live participant who happens to share a name with someone else.
        //
        // The peer currently registering is excluded: its old addr is dead by
        // definition on a reconnect that reuses the same peerId, and reaping it would
        // only broadcast a bogus user-left (survivors tear down the MediaConnection and
        // re-dial) plus a -1/+1 pair against the DB counter. It is re-inserted below.
        let stale_peers: Vec<(String, String)> = rooms
            .get(&msg.room_id)
            .map(|room| {
                room.iter()
                    .filter(|(peer_id, _)| **peer_id != msg.id)
                    .filter(|(peer_id, _)| {
                        sessions
                            .get(*peer_id)
                            .map(|addr| !addr.connected())
                            .unwrap_or(true)
                    })
                    // main's npub work changed the room map's value from a bare
                    // display name to RoomParticipant; the reap only needs the name.
                    .map(|(peer_id, participant)| {
                        (peer_id.clone(), participant.display_name.clone())
                    })
                    .collect()
            })
            .unwrap_or_default();

        if !stale_peers.is_empty() {
            if let Some(room) = rooms.get_mut(&msg.room_id) {
                for (peer_id, _) in &stale_peers {
                    room.remove(peer_id);
                }
            }
            for (peer_id, _) in &stale_peers {
                sessions.remove(peer_id);
                warn!(
                    peer_id = peer_id,
                    room_id = msg.room_id,
                    "[presence] reaped stale peer with a closed socket"
                );
            }

            // Same ephemeral state UnregisterSession clears on a graceful leave -- without
            // this a reaped sharer's screen share (or raised hand/camera-off/mute) survives
            // as ghost state replayed to every future joiner, unclearable since the only
            // thing that clears it client-side is a `user-left` for a peer id that was
            // already silently removed above. `reaped_recorder` drives the broadcast below,
            // since unlike the others a dropped recording doesn't self-heal via `user-left`.
            let mut reaped_recorder: Option<String> = None;
            for (peer_id, _) in &stale_peers {
                if self.clear_peer_ephemeral_state(&msg.room_id, peer_id) {
                    reaped_recorder = Some(peer_id.clone());
                }
            }

            // A reaped peer left the room just as surely as one that unregistered, so
            // mirror UnregisterSession's decrement — otherwise the re-insert below
            // counts as a brand-new peer and the DB counter ratchets up on every blip.
            for _ in &stale_peers {
                let pool = self.db_pool.clone();
                let room_id_for_sync = msg.room_id.clone();
                actix_web::rt::spawn(async move {
                    adjust_room_presence(pool, &room_id_for_sync, -1, "ws-reap").await;
                });
            }

            // If the reaped peer was the host, mirror the disconnect path's host
            // bookkeeping: without it host_peers still names a dead peerId, so the
            // host-absence sweep never starts and EndSession authz matches nobody.
            let reaped_host = {
                let mut host_peers = self.host_peers.lock().unwrap_or_else(|p| p.into_inner());
                let was_host = host_peers
                    .get(&msg.room_id)
                    .map(|h| stale_peers.iter().any(|(peer_id, _)| peer_id == h))
                    .unwrap_or(false);
                if was_host {
                    host_peers.remove(&msg.room_id);
                }
                was_host
            };
            if reaped_host {
                self.host_absent_since
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(msg.room_id.clone(), Instant::now());
            }

            // Tell whoever is still here, so the ghost's tile and roster row disappear.
            let survivors: Vec<String> = rooms
                .get(&msg.room_id)
                .map(|r| r.keys().cloned().collect())
                .unwrap_or_default();
            for (peer_id, name) in &stale_peers {
                for survivor in &survivors {
                    if let Some(addr) = sessions.get(survivor) {
                        let _ = addr.try_send(WebRTCMessage {
                            from: peer_id.clone(),
                            to: Some(survivor.clone()),
                            room_id: msg.room_id.clone(),
                            content: json!({
                                "type": "user-left",
                                "from": peer_id,
                                "displayName": name
                            })
                            .to_string(),
                        });
                    }
                }
            }
            // Suppressed when the host is the one registering: PeerJS hands out a fresh
            // peerId per reconnect, so the host's own rejoin reaps its old entry and the
            // banner would flash host-left → host-joined for no reason. The is_admin
            // block below re-registers host_peers and clears the absence clock.
            if reaped_host && msg.role.as_deref() != Some("admin") {
                for survivor in &survivors {
                    if let Some(addr) = sessions.get(survivor) {
                        let _ = addr.try_send(WebRTCMessage {
                            from: "server".to_string(),
                            to: Some(survivor.clone()),
                            room_id: msg.room_id.clone(),
                            content: json!({ "type": "host-left" }).to_string(),
                        });
                    }
                }
            }
            // Same reasoning as UnregisterSession's own recording-stop broadcast: clearing
            // the server's copy above is not enough, since survivors are still holding the
            // "being recorded" banner in their own state and would keep it for the rest of
            // the session with nothing to tell them otherwise.
            if let Some(recorder_id) = reaped_recorder {
                let stop = json!({ "type": "recording-stop", "from": recorder_id }).to_string();
                for survivor in &survivors {
                    if let Some(addr) = sessions.get(survivor) {
                        let _ = addr.try_send(WebRTCMessage {
                            from: recorder_id.clone(),
                            to: Some(survivor.clone()),
                            room_id: msg.room_id.clone(),
                            content: stop.clone(),
                        });
                    }
                }
            }
        }

        // Get existing peers BEFORE adding the new user
        let existing_peers: Vec<(String, RoomParticipant)> = rooms
            .get(&msg.room_id)
            .map(|room| {
                room.iter()
                    .map(|(peer_id, participant)| (peer_id.clone(), participant.clone()))
                    .collect()
            })
            .unwrap_or_default();

        // A re-registering peer (same peerId) doesn't consume an additional slot.
        let already_in_room = rooms
            .get(&msg.room_id)
            .map(|r| r.contains_key(&msg.id))
            .unwrap_or(false);

        if !already_in_room && existing_peers.len() >= MAX_ROOM_USERS {
            warn!(
                peer_id = msg.id,
                room_id = msg.room_id,
                "[presence] registration rejected: room full"
            );
            let _ = msg.addr.try_send(WebRTCMessage {
                from: "server".to_string(),
                to: Some(msg.id.clone()),
                room_id: msg.room_id.clone(),
                content: json!({ "type": "room-full", "message": "Room is full" }).to_string(),
            });
            return;
        }

        // Now add the new session
        sessions.insert(msg.id.clone(), msg.addr.clone());
        let room = rooms.entry(msg.room_id.clone()).or_default();
        // HashMap::insert returns None if the key is new, Some(old) if it already existed.
        // Only increment the DB counter for genuinely new peers — re-registrations from
        // the client retry timer must not inflate user_count.
        let is_new_peer = room
            .insert(
                msg.id.clone(),
                RoomParticipant {
                    display_name: msg.display_name.clone(),
                    npub: msg.npub.clone(),
                    user_id: msg.user_id,
                },
            )
            .is_none();
        let room_snapshot = room.clone();

        let new_count = room.len() as i32;

        // When the room just reached capacity, drain any clients waiting in the lobby.
        // sessions and rooms are already held; pending is locked here — safe because
        // Actix actors are single-threaded (no concurrent handler execution).
        if new_count as usize == MAX_ROOM_USERS {
            let pending_to_reject: Vec<(String, Recipient<WebRTCMessage>)> = {
                let mut pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
                let to_reject: Vec<(String, Recipient<WebRTCMessage>)> = pending
                    .iter()
                    .filter(|(_, p)| p.room_id == msg.room_id)
                    .map(|(id, p)| (id.clone(), p.addr.clone()))
                    .collect();
                for (id, _) in &to_reject {
                    pending.remove(id);
                }
                to_reject
            };

            for (pending_peer_id, pending_addr) in &pending_to_reject {
                let _ = pending_addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(pending_peer_id.clone()),
                    room_id: msg.room_id.clone(),
                    content: serde_json::json!({ "type": "room-full", "message": "This session is full." }).to_string(),
                });
                for peer_id in room_snapshot.keys() {
                    if let Some(addr) = sessions.get(peer_id) {
                        let _ = addr.try_send(WebRTCMessage {
                            from: pending_peer_id.clone(),
                            to: Some(peer_id.clone()),
                            room_id: msg.room_id.clone(),
                            content: serde_json::json!({
                                "type": "knock-cancelled",
                                "from": pending_peer_id,
                            })
                            .to_string(),
                        });
                    }
                }
            }
            if !pending_to_reject.is_empty() {
                info!(
                    room_id = msg.room_id,
                    count = pending_to_reject.len(),
                    "[lobby] room full, drained pending knock requests"
                );
            }
        }

        // Track the host (admin) peer for this room.
        let is_admin = msg.role.as_deref() == Some("admin");
        if is_admin {
            let mut host_peers = self.host_peers.lock().unwrap_or_else(|p| p.into_inner());
            host_peers.insert(msg.room_id.clone(), msg.id.clone());
            drop(host_peers);
            // Host is back inside the grace window — stop the expiry clock so the
            // sweep leaves this session alone.
            self.host_absent_since
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&msg.room_id);

            // The host taking the room IS the session starting, so this is where the cap's clock
            // begins. `or_insert_with` makes every later arrival a no-op: a reload, a PeerJS
            // reconnect under a fresh peer id, or the lawyer stepping out and back all re-enter
            // here, and none of them may hand the session a fresh cap.
            let (clock_is_new, clock_cap, clock_booked) = {
                let mut clocks = self
                    .session_clocks
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                let is_new = !clocks.contains_key(&msg.room_id);
                let clock = clocks.entry(msg.room_id.clone()).or_insert_with(|| {
                    let (booked, cap, from_booking) = clock_marks(time_until(msg.booking_ends_at));
                    SessionClock {
                        started: Instant::now(),
                        booked,
                        cap,
                        from_booking,
                        warned: false,
                    }
                });
                (is_new, clock.cap, clock.booked)
            };

            // Anyone already waiting in the room has been showing a timer counting from their own
            // arrival, because there was no clock to tell them about until now. Tell them the
            // session has actually started. Only on creation — every later host rejoin hits
            // `or_insert_with` as a no-op and must not re-announce.
            //
            // Sent inline, using the `rooms`/`sessions` guards this handler already holds, rather
            // than through a helper. A helper would re-lock both, and std Mutex is not reentrant:
            // that deadlocks this thread against itself while it still holds them, which stops all
            // presence traffic dead — no joins, no leaves, no knocks. It was written that way
            // first and did exactly that.
            //
            // `elapsedSeconds` is 0 by construction: the clock was created on the line above.
            if clock_is_new {
                if let Some(room) = rooms.get(&msg.room_id) {
                    let content = json!({
                        "type": "session-time",
                        "elapsedSeconds": 0,
                        "totalSeconds": clock_cap.as_secs(),
                        "bookedSeconds": clock_booked.as_secs(),
                    })
                    .to_string();
                    for peer_id in room.keys() {
                        if let Some(addr) = sessions.get(peer_id) {
                            let _ = addr.try_send(WebRTCMessage {
                                from: "server".to_string(),
                                to: Some(peer_id.clone()),
                                room_id: msg.room_id.clone(),
                                content: content.clone(),
                            });
                        }
                    }
                }
            }
        }

        if is_new_peer {
            let pool = self.db_pool.clone();
            let room_id_for_sync = msg.room_id.clone();
            actix_web::rt::spawn(async move {
                adjust_room_presence(pool, &room_id_for_sync, 1, "ws-register").await;
            });
        }
        info!(
            peer_id = msg.id,
            room_id = msg.room_id,
            user_count = new_count,
            is_new_peer,
            is_admin,
            "[presence] session registered"
        );

        // 1. Notify existing peers about the NEW user (and host-joined if admin)
        for (peer_id, _) in existing_peers.iter() {
            if let Some(addr) = sessions.get(peer_id) {
                let content = json!({
                    "type": "new-user",
                    "from": msg.id,
                    "displayName": msg.display_name,
                    "npub": msg.npub,
                })
                .to_string();
                let _ = addr.try_send(WebRTCMessage {
                    from: msg.id.clone(),
                    to: Some(peer_id.clone()),
                    room_id: msg.room_id.clone(),
                    content,
                });
                // If this is the admin/lawyer rejoining, dismiss the host-absent banner on all clients.
                if is_admin {
                    let host_joined_content = json!({
                        "type": "host-joined",
                        "from": msg.id,
                        "displayName": msg.display_name,
                    })
                    .to_string();
                    let _ = addr.try_send(WebRTCMessage {
                        from: msg.id.clone(),
                        to: Some(peer_id.clone()),
                        room_id: msg.room_id.clone(),
                        content: host_joined_content,
                    });
                }
            }
        }

        // 2. Notify the NEW user about all EXISTING peers
        for (peer_id, participant) in existing_peers.iter() {
            let content = json!({
                "type": "new-user",
                "from": peer_id,
                "displayName": participant.display_name,
                "npub": participant.npub,
            })
            .to_string();
            let _ = msg.addr.try_send(WebRTCMessage {
                from: peer_id.clone(),
                to: Some(msg.id.clone()),
                room_id: msg.room_id.clone(),
                content,
            });
        }

        // 2c. Replay the shared editor's open state — a joiner who missed the
        // editor-open would otherwise sit looking at video while everyone else edits.
        {
            let editor = self.shared_editor.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(content) = editor.get(&msg.room_id) {
                let _ = msg.addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(msg.id.clone()),
                    room_id: msg.room_id.clone(),
                    content: content.clone(),
                });
            }
        }

        // 2d. Replay the presented document and any raised hands, for the same
        // reason as the screen share below: these are room state, and a joiner
        // that only ever receives *changes* would render them as absent.
        {
            let presented = self
                .presented_docs
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some((content, _)) = presented.get(&msg.room_id) {
                let _ = msg.addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(msg.id.clone()),
                    room_id: msg.room_id.clone(),
                    content: content.clone(),
                });
            }
        }
        {
            let hands = self.raised_hands.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = hands.get(&msg.room_id) {
                for peer_id in set.iter() {
                    let _ = msg.addr.try_send(WebRTCMessage {
                        from: peer_id.clone(),
                        to: Some(msg.id.clone()),
                        room_id: msg.room_id.clone(),
                        content: json!({ "type": "raise-hand", "from": peer_id }).to_string(),
                    });
                }
            }
        }

        // Replay current camera-off state, same reason as raised hands above:
        // a peer who joins after someone already turned their camera off would
        // otherwise never learn that peer's camera is off, since camera-off/on
        // are one-shot broadcasts to whoever is already connected at send time.
        {
            let cameras_off = self.cameras_off.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = cameras_off.get(&msg.room_id) {
                for peer_id in set.iter() {
                    let _ = msg.addr.try_send(WebRTCMessage {
                        from: peer_id.clone(),
                        to: Some(msg.id.clone()),
                        room_id: msg.room_id.clone(),
                        content: json!({ "type": "camera-off", "from": peer_id }).to_string(),
                    });
                }
            }
        }

        // Replay current mute state, same reason as camera-off above.
        {
            let muted = self.muted.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = muted.get(&msg.room_id) {
                for peer_id in set.iter() {
                    let _ = msg.addr.try_send(WebRTCMessage {
                        from: peer_id.clone(),
                        to: Some(msg.id.clone()),
                        room_id: msg.room_id.clone(),
                        content: json!({ "type": "mute", "from": peer_id }).to_string(),
                    });
                }
            }
        }

        // Tell the joiner how long this session has already been running, and replay the
        // time-limit warning if it is already inside the final stretch.
        //
        // The elapsed figure is what the on-screen timer reads. Without it each client counted
        // from its own admit time, so the number reset on refresh and disagreed between
        // participants — while the actual cap, enforced from this clock, did neither. A timer
        // that contradicts the rule it is displaying is worse than no timer.
        //
        // The warning needs replaying for a different reason: it is broadcast once, so someone
        // joining at minute 26 would otherwise be disconnected four minutes later having never
        // been told a limit existed.
        {
            let mut clocks = self
                .session_clocks
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let (Some(clock), Some(left)) = (
                clocks.get_mut(&msg.room_id),
                time_until(msg.booking_ends_at),
            ) {
                // A booked client joining a walk-in session (the lawyer opened the room before
                // any window) moves it onto their booking, for everyone in the room.
                if !is_admin && !clock.from_booking {
                    let (booked, cap) = marks_after(clock.started.elapsed(), left);
                    clock.booked = booked;
                    clock.cap = cap;
                    clock.from_booking = true;
                    clock.warned = false;
                    let content = json!({
                        "type": "session-time",
                        "elapsedSeconds": clock.started.elapsed().as_secs(),
                        "totalSeconds": clock.cap.as_secs(),
                        "bookedSeconds": clock.booked.as_secs(),
                    })
                    .to_string();
                    if let Some(room) = rooms.get(&msg.room_id) {
                        for peer_id in room.keys().filter(|p| **p != msg.id) {
                            if let Some(addr) = sessions.get(peer_id) {
                                let _ = addr.try_send(WebRTCMessage {
                                    from: "server".to_string(),
                                    to: Some(peer_id.clone()),
                                    room_id: msg.room_id.clone(),
                                    content: content.clone(),
                                });
                            }
                        }
                    }
                }
            }
            if let Some(clock) = clocks.get(&msg.room_id) {
                let max = clock.cap;
                let elapsed = clock.started.elapsed();
                let remaining = max.saturating_sub(elapsed);
                let booked_remaining = clock.booked.saturating_sub(elapsed);

                let _ = msg.addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(msg.id.clone()),
                    room_id: msg.room_id.clone(),
                    content: json!({
                        "type": "session-time",
                        "elapsedSeconds": elapsed.as_secs(),
                        "totalSeconds": max.as_secs(),
                        "bookedSeconds": clock.booked.as_secs(),
                    })
                    .to_string(),
                });

                if !remaining.is_zero()
                    && elapsed >= clock.booked.saturating_sub(session_warning_lead())
                {
                    let _ = msg.addr.try_send(WebRTCMessage {
                        from: "server".to_string(),
                        to: Some(msg.id.clone()),
                        room_id: msg.room_id.clone(),
                        content: json!({
                            "type": "session-time-warning",
                            "remainingSeconds": remaining.as_secs(),
                            "totalSeconds": max.as_secs(),
                            "bookedRemainingSeconds": booked_remaining.as_secs(),
                        })
                        .to_string(),
                    });
                }
            }
        }

        // 2b. Replay active screen share to the new joiner if one is in progress.
        {
            let screen_shares = self.screen_shares.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((_, content)) = screen_shares.get(&msg.room_id) {
                let _ = msg.addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(msg.id.clone()),
                    room_id: msg.room_id.clone(),
                    content: content.clone(),
                });
            }
        }

        // 2c. Tell a new joiner if the room is already being recorded. Without this someone
        //     who joins mid-recording is recorded with no indication at all.
        {
            let recordings = self.recordings.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((_, content)) = recordings.get(&msg.room_id) {
                let _ = msg.addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(msg.id.clone()),
                    room_id: msg.room_id.clone(),
                    content: content.clone(),
                });
            }
        }

        // 3. Send authoritative room snapshot to every member to self-heal missed incremental events.
        let (snapshot_names, snapshot_npubs) = split_snapshot(&room_snapshot);
        for peer_id in room_snapshot.keys() {
            if let Some(addr) = sessions.get(peer_id) {
                let content = json!({
                    "type": "room-participants",
                    "participants": snapshot_names.clone(),
                    "participantNpubs": snapshot_npubs.clone(),
                })
                .to_string();
                let _ = addr.try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(peer_id.clone()),
                    room_id: msg.room_id.clone(),
                    content,
                });
            }
        }

        // 4. Replay any pending knock requests to a host who registers, so they can admit
        //    clients who knocked before anyone was in the room. Only the host, whose `role`
        //    was proven from its token, ever learns who is waiting.
        //    Runs on re-registrations too: a host socket that dropped and came back missed the
        //    knocks sent meanwhile. The client merges duplicates by account (`mergeKnock`).
        if msg.role.as_deref() == Some("admin") {
            let pending_in_room: Vec<(String, String, i32)> = {
                let pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
                pending
                    .iter()
                    .filter(|(_, p)| p.room_id == msg.room_id)
                    .map(|(id, p)| (id.clone(), p.display_name.clone(), p.user_id))
                    .collect()
            };
            for (pending_peer_id, pending_display_name, pending_user_id) in &pending_in_room {
                let _ = msg.addr.try_send(WebRTCMessage {
                    from: pending_peer_id.clone(),
                    to: Some(msg.id.clone()),
                    room_id: msg.room_id.clone(),
                    content: serde_json::json!({
                        "type": "knock",
                        "from": pending_peer_id,
                        "displayName": pending_display_name,
                        "userId": pending_user_id,
                    })
                    .to_string(),
                });
            }
            if !pending_in_room.is_empty() {
                info!(
                    peer_id = msg.id,
                    room_id = msg.room_id,
                    count = pending_in_room.len(),
                    "[lobby] replayed pending knocks to newly joined peer"
                );
            }
        }
    }
}

impl Handler<UnregisterSession> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: UnregisterSession, _: &mut Self::Context) {
        info!(
            peer_id = msg.id,
            room_id = msg.room_id,
            "[presence] unregister session request"
        );
        // A hand stays raised until its owner lowers it, camera-off/muted/screen-share would
        // otherwise be replayed to every future joiner as still true/active, and a dropped
        // recorder needs its own broadcast below (unlike the others, it doesn't self-heal via
        // `user-left`) -- see clear_peer_ephemeral_state's doc comment.
        let recorder_left = self.clear_peer_ephemeral_state(&msg.room_id, &msg.id);

        // Clearing the server's copy is not enough: everyone already in the room is
        // holding the banner in their own state and would keep it for the rest of the
        // session. Tell them the recording ended.
        if recorder_left {
            let stop = json!({ "type": "recording-stop", "from": msg.id }).to_string();
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(room_peers) = rooms.get(&msg.room_id) {
                for peer_id in room_peers.keys() {
                    if *peer_id == msg.id {
                        continue;
                    }
                    if let Some(addr) = sessions.get(peer_id) {
                        let _ = addr.try_send(WebRTCMessage {
                            from: msg.id.clone(),
                            to: Some(peer_id.clone()),
                            room_id: msg.room_id.clone(),
                            content: stop.clone(),
                        });
                    }
                }
            }
        }

        // Remove from pending in case the peer disconnects while waiting in the lobby.
        // Notify room members so they can remove the stale knock request from their UI.
        let was_pending = {
            let mut pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            pending.remove(&msg.id).is_some()
        };
        self.paid_waiting
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&msg.id);

        if was_pending {
            let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(room) = rooms.get(&msg.room_id) {
                for peer_id in room.keys() {
                    if let Some(addr) = sessions.get(peer_id) {
                        let _ = addr.try_send(WebRTCMessage {
                            from: msg.id.clone(),
                            to: Some(peer_id.clone()),
                            room_id: msg.room_id.clone(),
                            content: serde_json::json!({
                                "type": "knock-cancelled",
                                "from": msg.id,
                            })
                            .to_string(),
                        });
                    }
                }
            }
            info!(
                peer_id = msg.id,
                room_id = msg.room_id,
                "[lobby] pending peer disconnected, knock-cancelled sent to room"
            );
        }
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&msg.id);
        let sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let mut rooms = self
            .rooms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let mut removed_participant: Option<RoomParticipant> = None;
        let mut new_count = 0_i32;
        let mut was_host = false;

        let mut room_snapshot_after_leave: Option<HashMap<String, RoomParticipant>> = None;

        if let Some(room) = rooms.get_mut(&msg.room_id) {
            removed_participant = room.remove(&msg.id);
            new_count = room.len() as i32;

            let broadcast_name = removed_participant
                .as_ref()
                .map(|p| p.display_name.clone())
                .unwrap_or_else(|| "Participant".to_string());

            // Check if the leaving peer was the host before broadcasting.
            {
                let mut host_peers = self.host_peers.lock().unwrap_or_else(|p| p.into_inner());
                if host_peers
                    .get(&msg.room_id)
                    .map(|h| h == &msg.id)
                    .unwrap_or(false)
                {
                    host_peers.remove(&msg.room_id);
                    was_host = true;
                    // Start the grace clock. The session stays alive so clients can finish
                    // session business (downloading documents) and the host can rejoin;
                    // the sweep ends it if they never do.
                    self.host_absent_since
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .insert(msg.room_id.clone(), Instant::now());
                }
            }

            for peer_id in room.keys() {
                if let Some(addr) = sessions.get(peer_id) {
                    let _ = addr.try_send(WebRTCMessage {
                        from: msg.id.clone(),
                        to: Some(peer_id.clone()),
                        room_id: msg.room_id.clone(),
                        content: json!({ "type": "user-left", "from": msg.id, "displayName": broadcast_name }).to_string(),
                    });
                    // Notify clients that the lawyer has temporarily left so they show the banner.
                    if was_host {
                        let _ = addr.try_send(WebRTCMessage {
                            from: "server".to_string(),
                            to: Some(peer_id.clone()),
                            room_id: msg.room_id.clone(),
                            content: json!({ "type": "host-left" }).to_string(),
                        });
                    }
                }
            }

            if room.is_empty() {
                rooms.remove(&msg.room_id);
            } else {
                room_snapshot_after_leave = Some(room.clone());
            }
        }

        if let Some(snapshot) = room_snapshot_after_leave {
            let (snapshot_names, snapshot_npubs) = split_snapshot(&snapshot);
            for peer_id in snapshot.keys() {
                if let Some(addr) = sessions.get(peer_id) {
                    let content = json!({
                        "type": "room-participants",
                        "participants": snapshot_names.clone(),
                        "participantNpubs": snapshot_npubs.clone(),
                    })
                    .to_string();
                    let _ = addr.try_send(WebRTCMessage {
                        from: "server".to_string(),
                        to: Some(peer_id.clone()),
                        room_id: msg.room_id.clone(),
                        content,
                    });
                }
            }
        }

        drop(rooms);
        drop(sessions);

        // Only decrement the DB counter if this peer was actually registered in the room.
        // Pending clients (waiting in lobby) and peers who never completed join must not
        // affect the count — they were never incremented.
        if removed_participant.is_some() {
            let pool = self.db_pool.clone();
            let room_id_for_sync = msg.room_id.clone();
            actix_web::rt::spawn(async move {
                adjust_room_presence(pool, &room_id_for_sync, -1, "ws-unregister").await;
            });
        }

        info!(
            peer_id = msg.id,
            room_id = msg.room_id,
            display_name = removed_participant
                .map(|p| p.display_name)
                .unwrap_or_else(|| "unknown".to_string()),
            user_count = new_count,
            was_host,
            "[presence] session unregistered"
        );
    }
}

impl Handler<KnockSession> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: KnockSession, ctx: &mut Self::Context) {
        info!(
            peer_id = msg.id,
            room_id = msg.room_id,
            display_name = msg.display_name,
            "[lobby] knock received"
        );

        // Counted by liveness, not by map size. PeerJS mints a fresh id on every reconnect, so
        // a room accumulates entries whose socket is long closed; `RegisterSession` reaps them,
        // but nothing had until someone registered. A knock arriving first was measured against
        // the corpses and rejected as full while the room stood half empty — and since a
        // rejected knock never reaches the register path, nothing would clear them.
        //
        // Filtered rather than reaped here on purpose: the reap broadcasts `user-left` and
        // moves the occupancy counter, and a knock — which may yet be denied — is the wrong
        // place to do either. This only declines to count the dead; the next register still
        // removes them.
        let existing_peers = self.live_peers(&msg.room_id);

        // Room at capacity — reject immediately. Don't queue in pending or notify the lawyer.
        if existing_peers.len() >= MAX_ROOM_USERS {
            warn!(
                peer_id = msg.id,
                room_id = msg.room_id,
                "[lobby] knock rejected: room full"
            );
            let _ = msg.addr.try_send(WebRTCMessage {
                from: "server".to_string(),
                to: Some(msg.id.clone()),
                room_id: msg.room_id.clone(),
                content:
                    serde_json::json!({ "type": "room-full", "message": "This session is full." })
                        .to_string(),
            });
            return;
        }

        if msg.paid {
            self.paid_knock(msg, &existing_peers, ctx);
            return;
        }

        // Queue the knocking client in pending and tell the room's host. Only the host can admit
        // or deny, so no one else learns who is waiting. With no host in the room the client
        // waits until the lawyer joins, at which point RegisterSession replays pending knocks.
        {
            let mut pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            pending.insert(
                msg.id.clone(),
                PendingPeer {
                    addr: msg.addr.clone(),
                    admit_addr: msg.admit_addr.clone(),
                    display_name: msg.display_name.clone(),
                    room_id: msg.room_id.clone(),
                    user_id: msg.user_id,
                },
            );
        }

        let host_peer = self
            .host_peers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&msg.room_id)
            .cloned();
        let host_is_live = existing_peers
            .iter()
            .any(|(id, _)| host_peer.as_deref() == Some(id.as_str()));
        if !host_is_live {
            if let Some(lawyer_id) = parse_room_id(&msg.room_id) {
                let pool = self.db_pool.clone();
                let (client_id, display_name) = (msg.user_id, msg.display_name.clone());
                actix::spawn(async move {
                    if let Err(e) =
                        notify_lawyer_of_knock(&pool, lawyer_id, client_id, &display_name).await
                    {
                        error!(error = ?e, lawyer_id, "[lobby] failed to notify the lawyer of a knock");
                    }
                });
            }
        }
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        for (peer_id, _) in existing_peers
            .iter()
            .filter(|(id, _)| host_peer.as_deref() == Some(id.as_str()))
        {
            if let Some(addr) = sessions.get(peer_id) {
                let _ = addr.try_send(WebRTCMessage {
                    from: msg.id.clone(),
                    to: Some(peer_id.clone()),
                    room_id: msg.room_id.clone(),
                    content: serde_json::json!({
                        "type": "knock",
                        "from": msg.id,
                        "displayName": msg.display_name,
                        "userId": msg.user_id,
                    })
                    .to_string(),
                });
            }
        }

        // Confirm to the knocking client that they are queued. The client only
        // transitions to "waiting" state after receiving this — preventing a flash
        // of "Waiting for admission" when the server is about to send "room-full".
        let _ = msg.addr.try_send(WebRTCMessage {
            from: "server".to_string(),
            to: Some(msg.id.clone()),
            room_id: msg.room_id.clone(),
            content: serde_json::json!({ "type": "knock-accepted" }).to_string(),
        });
    }
}

impl Handler<PaidAdmitDecision> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: PaidAdmitDecision, _: &mut Self::Context) {
        // Looked at again: someone may have joined while the lookup ran.
        let live = self.live_peers(&msg.peer.room_id);
        let other_live =
            other_client_live(&live, parse_room_id(&msg.peer.room_id), msg.peer.user_id);
        match paid_knock_decision(other_live, msg.stale_admissions) {
            PaidKnockDecision::Wait => self.paid_client_waits(msg.peer_id, msg.peer),
            PaidKnockDecision::EndThenAdmit => {
                info!(
                    peer_id = msg.peer_id,
                    room_id = msg.peer.room_id,
                    "[lobby] ending the earlier session before letting the paid client in"
                );
                let room_id = msg.peer.room_id.clone();
                self.end_session_for_room_then(
                    &room_id,
                    "paid-booking-start",
                    vec![(msg.peer_id, msg.peer)],
                );
            }
            PaidKnockDecision::Admit => {
                if let Some(room_id) = parse_room_id(&msg.peer.room_id) {
                    let pool = self.db_pool.clone();
                    let user_id = msg.peer.user_id;
                    actix::spawn(async move {
                        if let Err(e) = record_admission(&pool, room_id, user_id).await {
                            error!(error = ?e, room_id, user_id, "[lobby] failed to record paid admission");
                        }
                    });
                }
                self.tell_lawyer_of_paid_client(&msg.peer, false);
                info!(
                    peer_id = msg.peer_id,
                    room_id = msg.peer.room_id,
                    user_id = msg.peer.user_id,
                    "[lobby] paid client let in by the server"
                );
                let _ = msg.peer.admit_addr.try_send(LobbyAdmitted {
                    peer_id: msg.peer_id,
                });
            }
        }
    }
}

impl Handler<AdmitOrDeny> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: AdmitOrDeny, _: &mut Self::Context) {
        info!(
            target_id = msg.target_id,
            room_id = msg.room_id,
            admit = msg.admit,
            "[lobby] admit/deny"
        );

        // Only a knock on *this* room. `pending` is keyed by peer id across every room, so
        // without the room match a host could admit — or turn away — someone waiting at a
        // different lawyer's door. A mismatch leaves that knock untouched in its own lobby.
        let entry = {
            let mut pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            match pending.get(&msg.target_id) {
                Some(p) if p.room_id == msg.room_id => pending.remove(&msg.target_id),
                Some(p) => {
                    warn!(
                        target_id = msg.target_id,
                        room_id = msg.room_id,
                        knock_room_id = p.room_id,
                        "[lobby] admit/deny for a peer knocking at a different room, ignoring"
                    );
                    return;
                }
                None => None,
            }
        };

        let Some(peer) = entry else {
            warn!(
                target_id = msg.target_id,
                "[lobby] admit/deny for unknown pending peer, ignoring"
            );
            return;
        };
        if msg.admit {
            self.admit_unless_paid_lock(msg.target_id.clone(), peer);
        } else {
            let delivered = peer
                .addr
                .try_send(WebRTCMessage {
                    from: "server".to_string(),
                    to: Some(msg.target_id.clone()),
                    room_id: msg.room_id.clone(),
                    content: serde_json::json!({ "type": "denied" }).to_string(),
                })
                .is_ok();
            if !delivered {
                warn!(
                    target_id = msg.target_id,
                    room_id = msg.room_id,
                    "[lobby] pending peer's socket is gone; deny not delivered"
                );
            }
        }

        info!(
            target_id = msg.target_id,
            room_id = msg.room_id,
            admit = msg.admit,
            "[lobby] signal sent to pending peer"
        );
    }
}

impl Handler<EndSession> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: EndSession, _: &mut Self::Context) {
        let from_id = match &msg.from_peer_id {
            Some(id) => id.clone(),
            None => {
                warn!(
                    room_id = msg.room_id,
                    "[session] end-session ignored: no peer id"
                );
                return;
            }
        };

        // Only the host is allowed to end the session.
        let is_host = {
            let host_peers = self.host_peers.lock().unwrap_or_else(|p| p.into_inner());
            host_peers
                .get(&msg.room_id)
                .map(|h| h == &from_id)
                .unwrap_or(false)
        };

        if !is_host {
            warn!(
                peer_id = from_id,
                room_id = msg.room_id,
                "[session] end-session rejected: sender is not host"
            );
            return;
        }

        info!(
            peer_id = from_id,
            room_id = msg.room_id,
            "[session] ending session for all participants"
        );

        self.end_session_for_room(&msg.room_id, "ws-end-session");
    }
}

impl Handler<WebRTCMessage> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: WebRTCMessage, _: &mut Self::Context) {
        let msg_clone = msg.clone();
        info!(from = msg.from, to = ?msg.to, room_id = msg.room_id, "[ws] route message");
        if let Some(to_id) = msg.to {
            if let Some(addr) = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get(&to_id)
            {
                let _ = addr.try_send(msg_clone);
            }
        }
    }
}

#[derive(Message)]
#[rtype(result = "()")]
pub struct ConnReportLog {
    pub room_id: String,
    pub self_id: String,
    pub side: &'static str,
    pub role: String,
    pub peer: String,
    pub t_ms: u64,
    pub report: ConnReport,
}

impl Handler<ConnReportLog> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: ConnReportLog, _: &mut Self::Context) {
        let members: Vec<String> = {
            let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
            rooms
                .get(&msg.room_id)
                .map(|room| {
                    room.keys()
                        .filter(|id| **id != msg.self_id)
                        .cloned()
                        .collect()
                })
                .unwrap_or_default()
        };
        let ctx = LineCtx {
            room: &msg.room_id,
            side: msg.side,
            role: &msg.role,
            peer: &msg.peer,
        };
        for line in conn_report::format_conn_lines(&msg.report, &ctx, msg.t_ms, &members) {
            if line.warn {
                warn!("{}", line.text);
            } else {
                info!("{}", line.text);
            }
        }
    }
}

impl Handler<RecordingBroadcast> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: RecordingBroadcast, _: &mut Self::Context) {
        {
            let mut recordings = self.recordings.lock().unwrap_or_else(|p| p.into_inner());
            if msg.content.contains("\"recording-start\"") {
                recordings.insert(
                    msg.room_id.clone(),
                    (msg.from_peer_id.clone(), msg.content.clone()),
                );
            } else {
                // Only the peer that started it may stop it. Removing unconditionally let
                // any participant suppress the "you are being recorded" indicator for the
                // whole room, including everyone who joined later.
                let owned_by_sender = recordings
                    .get(&msg.room_id)
                    .is_some_and(|(peer, _)| peer == &msg.from_peer_id);
                if !owned_by_sender {
                    warn!(
                        room_id = msg.room_id,
                        from = msg.from_peer_id,
                        "[ws] ignoring recording-stop from a peer that is not the recorder"
                    );
                    return;
                }
                recordings.remove(&msg.room_id);
            }
        }

        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        let Some(room_peers) = rooms.get(&msg.room_id) else {
            return;
        };
        info!(
            room_id = msg.room_id,
            from = msg.from_peer_id,
            "[ws] broadcasting recording signal to room"
        );
        for peer_id in room_peers.keys() {
            if *peer_id == msg.from_peer_id {
                continue;
            }
            if let Some(addr) = sessions.get(peer_id) {
                let _ = addr.try_send(WebRTCMessage {
                    from: msg.from_peer_id.clone(),
                    to: Some(peer_id.clone()),
                    room_id: msg.room_id.clone(),
                    content: msg.content.clone(),
                });
            }
        }
    }
}

impl Handler<ScreenShareBroadcast> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: ScreenShareBroadcast, _: &mut Self::Context) {
        {
            let mut screen_shares = self.screen_shares.lock().unwrap_or_else(|p| p.into_inner());
            if msg.content.contains("\"screen-share-start\"") {
                screen_shares.insert(
                    msg.room_id.clone(),
                    (msg.from_peer_id.clone(), msg.content.clone()),
                );
            } else {
                // Only the peer that started it may stop it, the same rule RecordingBroadcast
                // applies just above. Removing unconditionally let a stray or duplicate stop —
                // a reconnect race, a replayed frame, a client bug — clear the retained share
                // while the sharer was still streaming. Peers already in the room are fine
                // (they ignore a stop from anyone but the peer they are spotlighting), so the
                // damage lands entirely on whoever joins next: registration replays nothing and
                // they sit on a blank stage while everyone else watches the share.
                let owned_by_sender = screen_shares
                    .get(&msg.room_id)
                    .is_some_and(|(peer, _)| peer == &msg.from_peer_id);
                if !owned_by_sender {
                    warn!(
                        room_id = msg.room_id,
                        from = msg.from_peer_id,
                        "[ws] ignoring screen-share-stop from a peer that is not the sharer"
                    );
                    return;
                }
                screen_shares.remove(&msg.room_id);
            }
        }
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        let Some(room_peers) = rooms.get(&msg.room_id) else {
            return;
        };
        info!(
            room_id = msg.room_id,
            from = msg.from_peer_id,
            "[ws] broadcasting screen-share signal to room"
        );
        for peer_id in room_peers.keys() {
            if *peer_id == msg.from_peer_id {
                continue;
            }
            if let Some(addr) = sessions.get(peer_id) {
                let _ = addr.try_send(WebRTCMessage {
                    from: msg.from_peer_id.clone(),
                    to: Some(peer_id.clone()),
                    room_id: msg.room_id.clone(),
                    content: msg.content.clone(),
                });
            }
        }
    }
}

impl Handler<ForceMute> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: ForceMute, _: &mut Self::Context) {
        let seated = self
            .rooms
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&msg.room_id)
            .is_some_and(|room| room.contains_key(&msg.to_peer_id));
        if !seated {
            warn!(
                room_id = msg.room_id,
                to = msg.to_peer_id,
                "[ws] force-mute target is not in this room, dropped"
            );
            return;
        }
        if let Some(addr) = self
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&msg.to_peer_id)
        {
            let _ = addr.try_send(WebRTCMessage {
                from: msg.from_peer_id.clone(),
                to: Some(msg.to_peer_id.clone()),
                room_id: msg.room_id.clone(),
                content: json!({ "type": "force-mute", "from": msg.from_peer_id }).to_string(),
            });
        }
    }
}

impl Handler<RoomBroadcast> for WebSocketManager {
    type Result = ();

    fn handle(&mut self, msg: RoomBroadcast, _: &mut Self::Context) {
        // Retain what a late joiner would otherwise never learn. Matched on the
        // raw payload, the same way ScreenShareBroadcast tracks its own state.
        if msg.content.contains("\"present-doc\"") {
            let mut presented = self
                .presented_docs
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            presented.insert(msg.room_id.clone(), (msg.content.clone(), msg.from_user_id));
        } else if msg.content.contains("\"stop-present-doc\"") {
            let mut presented = self
                .presented_docs
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let presenter = presented.get(&msg.room_id).map(|(_, user_id)| *user_id);
            if !may_stop_presentation(&msg.room_id, msg.from_user_id, presenter) {
                warn!(
                    room_id = msg.room_id,
                    from = msg.from_peer_id,
                    user_id = msg.from_user_id,
                    "[ws] ignoring stop-present-doc from someone who is neither the lawyer nor the presenter"
                );
                return;
            }
            presented.remove(&msg.room_id);
        } else if msg.content.contains("\"editor-open\"") {
            let mut editor = self.shared_editor.lock().unwrap_or_else(|p| p.into_inner());
            editor.insert(msg.room_id.clone(), msg.content.clone());
        } else if msg.content.contains("\"editor-close\"") {
            let mut editor = self.shared_editor.lock().unwrap_or_else(|p| p.into_inner());
            editor.remove(&msg.room_id);
        } else if msg.content.contains("\"raise-hand\"") {
            let mut hands = self.raised_hands.lock().unwrap_or_else(|p| p.into_inner());
            hands
                .entry(msg.room_id.clone())
                .or_default()
                .insert(msg.from_peer_id.clone());
        } else if msg.content.contains("\"lower-hand\"") {
            let mut hands = self.raised_hands.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = hands.get_mut(&msg.room_id) {
                set.remove(&msg.from_peer_id);
            }
        } else if msg.content.contains("\"camera-off\"") {
            let mut cameras_off = self.cameras_off.lock().unwrap_or_else(|p| p.into_inner());
            cameras_off
                .entry(msg.room_id.clone())
                .or_default()
                .insert(msg.from_peer_id.clone());
        } else if msg.content.contains("\"camera-on\"") {
            let mut cameras_off = self.cameras_off.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = cameras_off.get_mut(&msg.room_id) {
                set.remove(&msg.from_peer_id);
            }
        } else if msg.content.contains("\"mute\"") {
            let mut muted = self.muted.lock().unwrap_or_else(|p| p.into_inner());
            muted
                .entry(msg.room_id.clone())
                .or_default()
                .insert(msg.from_peer_id.clone());
        } else if msg.content.contains("\"unmute\"") {
            let mut muted = self.muted.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(set) = muted.get_mut(&msg.room_id) {
                set.remove(&msg.from_peer_id);
            }
        }

        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        let Some(room_peers) = rooms.get(&msg.room_id) else {
            return;
        };
        info!(
            room_id = msg.room_id,
            from = msg.from_peer_id,
            "[ws] broadcasting room-wide signal"
        );
        for peer_id in room_peers.keys() {
            if *peer_id == msg.from_peer_id {
                continue;
            }
            if let Some(addr) = sessions.get(peer_id) {
                let _ = addr.try_send(WebRTCMessage {
                    from: msg.from_peer_id.clone(),
                    to: Some(peer_id.clone()),
                    room_id: msg.room_id.clone(),
                    content: msg.content.clone(),
                });
            }
        }
    }
}

// Client message types
#[derive(Deserialize)]
struct JoinMessage {
    r#type: String,
    room: String,
    #[serde(rename = "peerId")]
    peerId: String,
    #[serde(rename = "displayName")]
    display_name: Option<String>,
    role: Option<String>,
    /// Stable Nostr identity of the joining peer, if known. Opaque pass-through,
    /// same trust model as display_name — not validated server-side.
    npub: Option<String>,
}

#[derive(Deserialize)]
struct EndSessionMessage {
    r#type: String,
    room: String,
    #[serde(rename = "peerId")]
    peer_id: String,
}

/// A rebuilt PeerJS peer announcing the id it just abandoned.
#[derive(Deserialize)]
struct PeerReplacedMessage {
    #[serde(rename = "oldPeerId")]
    old_peer_id: String,
}

#[derive(Deserialize)]
struct KnockMessage {
    r#type: String,
    room: String,
    #[serde(rename = "peerId")]
    peer_id: String,
    #[serde(rename = "displayName")]
    display_name: Option<String>,
}

#[derive(Deserialize)]
struct AdmitDenyMessage {
    r#type: String,
    room: String,
    to: String,
}

// WebSocket message handling
impl StreamHandler<Result<ws::Message, ws::ProtocolError>> for WebSocketSession {
    fn handle(&mut self, msg: Result<ws::Message, ws::ProtocolError>, ctx: &mut Self::Context) {
        match msg {
            Ok(ws::Message::Ping(bytes)) => {
                self.hb = Instant::now();
                ctx.pong(&bytes);
            }
            Ok(ws::Message::Pong(_)) => {
                self.hb = Instant::now();
            }
            Ok(ws::Message::Close(reason)) => {
                ctx.close(reason);
                ctx.stop();
            }
            Ok(ws::Message::Text(text)) => {
                // Peek at the type field first to avoid struct-level ambiguity (knock/join share the same fields).
                let msg_type = serde_json::from_str::<serde_json::Value>(&text)
                    .ok()
                    .and_then(|v| v["type"].as_str().map(|s| s.to_string()))
                    .unwrap_or_default();

                // These reports are logged as their own formatted lines; the raw payload would
                // repeat every report, and conn-report's and chat-report's carry full peer ids.
                if !matches!(
                    msg_type.as_str(),
                    "audio-health" | "conn-report" | "chat-report"
                ) {
                    info!(payload = %text, "[ws] received text message");
                }

                // Only the lobby messages are open to a socket that has not joined. `knock`
                // sets `self.id`, so without this a socket still waiting at the door could
                // present documents, start a screen share or raise a hand in the room.
                if !allowed_before_join(&msg_type) && !self.require_joined(&msg_type) {
                    return;
                }

                match msg_type.as_str() {
                    "audio-health" => self.log_audio_health(&text),
                    "conn-report" => self.log_conn_report(&text),
                    "chat-report" => self.log_chat_report(&text),
                    "join" => {
                        if let Ok(join) = serde_json::from_str::<JoinMessage>(&text) {
                            if join.room != self.room_id {
                                warn!(
                                    peer_id = join.peerId,
                                    claimed_room_id = join.room,
                                    socket_room_id = self.room_id,
                                    "[ws] join room mismatch, using socket room id"
                                );
                            }
                            // The server's half of the knock lobby. The page skips the knock
                            // for anyone it believes is the host (`?role=admin` in the URL),
                            // and a script can skip it outright — so admission is decided here,
                            // from this socket's own state, never from what the client sent.
                            if !self.admitted {
                                warn!(
                                    peer_id = join.peerId,
                                    room_id = self.room_id,
                                    user_id = self.user_id,
                                    "[presence] join refused: socket was never admitted"
                                );
                                ctx.text(json!({ "type": "join-denied" }).to_string());
                                return;
                            }
                            let display_name = join
                                .display_name
                                .unwrap_or_else(|| "Participant".to_string());
                            info!(peer_id = join.peerId, room_id = self.room_id, display_name, role = ?join.role, "[presence] join websocket message received");
                            self.joined = true;
                            self.joined_at.get_or_insert_with(Instant::now);
                            // A PeerJS rebuild re-joins this socket under a new id. The old one is
                            // dropped AFTER the new one registers (the manager handles messages in
                            // order), so the host pointer never lapses: dropping it first broadcast
                            // "host left" to everyone, and keeping it left a frozen tile.
                            let replaced = self.id.clone().filter(|old| *old != join.peerId);
                            self.id = Some(join.peerId.clone());
                            self.manager.do_send(RegisterSession {
                                id: join.peerId,
                                addr: ctx.address().recipient(),
                                room_id: self.room_id.clone(),
                                display_name,
                                // Never trust the client's own claim of being the host:
                                // is_owning_lawyer is provable from the JWT's user_id against
                                // rooms.room_id (the owning lawyer's users.id) -- the same test
                                // recording-start/stop already uses for the identical reason.
                                // Trusting join.role let any client claim "admin", getting
                                // written into host_peers and starting the capped session
                                // clock early -- and, since EndSession's own authorization also
                                // reads host_peers, letting that same client later force-end
                                // someone else's session too.
                                role: if self.is_owning_lawyer() {
                                    Some("admin".to_string())
                                } else {
                                    None
                                },
                                npub: join.npub,
                                booking_ends_at: self.booking_ends_at,
                                user_id: self.user_id,
                            });
                            if let Some(old) = replaced {
                                self.manager.do_send(UnregisterSession {
                                    id: old,
                                    room_id: self.room_id.clone(),
                                });
                            }
                        }
                    }
                    "end-session" => {
                        // Proven from the JWT, not from `host_peers`. That map is seeded from
                        // the `role` a client sends with its own join, so anyone claiming
                        // "admin" became the host in it and could then end a consultation for
                        // everyone. `rooms.room_id` IS the owning lawyer's `users.id`, so
                        // host-ness is provable from the token alone — the same test the
                        // recording guard already makes, and the reason it was added there.
                        //
                        // The manager-side `host_peers` check stays as defence in depth; this
                        // is the one that cannot be spoofed.
                        if !self.is_owning_lawyer() {
                            warn!(
                                room_id = self.room_id,
                                user_id = self.user_id,
                                "[session] end-session rejected: sender is not the room's lawyer"
                            );
                            return;
                        }
                        if let Ok(es) = serde_json::from_str::<EndSessionMessage>(&text) {
                            info!(
                                peer_id = es.peer_id,
                                room_id = self.room_id,
                                "[session] end-session websocket message received"
                            );
                            self.manager.do_send(EndSession {
                                from_peer_id: Some(es.peer_id),
                                room_id: self.room_id.clone(),
                            });
                        }
                    }
                    // The client rebuilt its PeerJS peer over this same socket, so it now has
                    // a new peer id and the old one is dead. Nothing else can clear it: the
                    // stale-peer reap skips ids whose socket is still connected, and this one
                    // is — so without this the abandoned id sat in the roster consuming a room
                    // slot and being re-dialled forever.
                    //
                    // Only the caller's own current id may be dropped, or a participant could
                    // evict anyone from the roster by naming their peer id.
                    "peer-replaced" => {
                        if let Ok(pr) = serde_json::from_str::<PeerReplacedMessage>(&text) {
                            if self.id.as_deref() == Some(pr.old_peer_id.as_str()) {
                                info!(
                                    peer_id = pr.old_peer_id,
                                    room_id = self.room_id,
                                    "[presence] dropping peer id replaced by a rebuild"
                                );
                                self.manager.do_send(UnregisterSession {
                                    id: pr.old_peer_id,
                                    room_id: self.room_id.clone(),
                                });
                                self.id = None;
                            } else {
                                warn!(
                                    claimed = pr.old_peer_id,
                                    actual = ?self.id,
                                    room_id = self.room_id,
                                    "[presence] ignoring peer-replaced for an id the sender does not hold"
                                );
                            }
                        }
                    }
                    "knock" => {
                        if let Ok(knock) = serde_json::from_str::<KnockMessage>(&text) {
                            let display_name = knock
                                .display_name
                                .unwrap_or_else(|| "Participant".to_string());
                            info!(
                                peer_id = knock.peer_id,
                                room_id = self.room_id,
                                display_name,
                                "[lobby] knock websocket message received"
                            );
                            self.id = Some(knock.peer_id.clone());
                            let route =
                                knock_route(self.readmit, self.private_locked, self.paid_client);
                            if route == KnockRoute::Readmit {
                                info!(
                                    peer_id = knock.peer_id,
                                    room_id = self.room_id,
                                    user_id = self.user_id,
                                    "[lobby] admitted earlier this meeting, let back in without a knock"
                                );
                                ctx.text(json!({ "type": "admitted" }).to_string());
                                return;
                            }
                            if route == KnockRoute::Private {
                                info!(
                                    peer_id = knock.peer_id,
                                    room_id = self.room_id,
                                    user_id = self.user_id,
                                    "[lobby] knock refused: another client's paid consultation"
                                );
                                ctx.text(json!({ "type": "private-session" }).to_string());
                                return;
                            }
                            self.manager.do_send(KnockSession {
                                id: knock.peer_id,
                                addr: ctx.address().recipient(),
                                room_id: self.room_id.clone(),
                                display_name,
                                user_id: self.user_id,
                                admit_addr: ctx.address().recipient(),
                                paid: route == KnockRoute::Paid,
                            });
                        }
                    }
                    "admit" | "deny" => {
                        if let Ok(ad) = serde_json::from_str::<AdmitDenyMessage>(&text) {
                            // Only the room's lawyer decides who comes in. Knocks are announced
                            // to everyone already in the room and the page merely hides the
                            // buttons from non-hosts, so without this any participant could
                            // admit someone the lawyer never agreed to — which now also grants
                            // them the call and the room's documents — or turn away a client
                            // the lawyer is expecting. Checked against the JWT's `user_id`, the
                            // same test the recording guard below uses.
                            if !self.is_owning_lawyer() {
                                warn!(
                                    target_id = ad.to,
                                    room_id = self.room_id,
                                    user_id = self.user_id,
                                    msg_type = msg_type.as_str(),
                                    "[lobby] ignoring admit/deny from a socket that is not the room's lawyer"
                                );
                                return;
                            }
                            info!(
                                target_id = ad.to,
                                room_id = self.room_id,
                                admit = (ad.r#type == "admit"),
                                "[lobby] admit/deny websocket message received"
                            );
                            self.manager.do_send(AdmitOrDeny {
                                target_id: ad.to,
                                room_id: self.room_id.clone(),
                                admit: ad.r#type == "admit",
                            });
                        }
                    }
                    "recording-start" | "recording-stop" => {
                        let from_peer_id = self.id.clone().unwrap_or_default();
                        // Only the room's own lawyer may announce a recording.
                        //
                        // `recording-stop` was already guarded downstream, but through the
                        // unguarded start any participant could plant themselves as the
                        // recorder and then legitimately stop it — clearing the "you are
                        // being recorded" banner for the whole room while the lawyer was
                        // still recording. Since recording itself happens on the recorder's
                        // own machine and no server can prevent it, that banner is the
                        // entire disclosure, and one any participant can switch off is not
                        // a disclosure at all.
                        //
                        // Checked against the JWT's `user_id`, not the `role` the client
                        // sent with its join: `rooms.room_id` IS the owning lawyer's
                        // `users.id`, so host-ness is provable from the token alone. That is
                        // the same test `room_auth::room_access` makes, and it does not
                        // depend on `host_peers`, which is seeded from a client-supplied
                        // field.
                        if !self.is_owning_lawyer() {
                            warn!(
                                peer_id = from_peer_id,
                                room_id = self.room_id,
                                user_id = self.user_id,
                                msg_type = msg_type.as_str(),
                                "[ws] ignoring recording signal from a peer that is not the room's lawyer"
                            );
                            return;
                        }
                        info!(
                            peer_id = from_peer_id,
                            room_id = self.room_id,
                            msg_type = msg_type.as_str(),
                            "[ws] recording signal received, broadcasting to room"
                        );
                        self.manager.do_send(RecordingBroadcast {
                            room_id: self.room_id.clone(),
                            from_peer_id,
                            content: text.to_string(),
                        });
                    }
                    "screen-share-start" | "screen-share-stop" => {
                        let from_peer_id = self.id.clone().unwrap_or_default();
                        info!(
                            peer_id = from_peer_id,
                            room_id = self.room_id,
                            msg_type = msg_type.as_str(),
                            "[ws] screen-share signal received, broadcasting to room"
                        );
                        self.manager.do_send(ScreenShareBroadcast {
                            room_id: self.room_id.clone(),
                            from_peer_id,
                            content: text.to_string(),
                        });
                    }
                    "raise-hand" | "lower-hand" | "present-doc" | "stop-present-doc"
                    | "camera-off" | "camera-on" | "editor-open" | "editor-close" | "mute"
                    | "unmute" => {
                        let from_peer_id = self.id.clone().unwrap_or_default();
                        info!(
                            peer_id = from_peer_id,
                            room_id = self.room_id,
                            msg_type = msg_type.as_str(),
                            "[ws] room signal received, broadcasting to room"
                        );
                        self.manager.do_send(RoomBroadcast {
                            room_id: self.room_id.clone(),
                            from_peer_id,
                            from_user_id: self.user_id,
                            content: text.to_string(),
                        });
                    }
                    "force-mute" => {
                        let from_peer_id = self.id.clone().unwrap_or_default();
                        let Some(to_peer_id) = force_mute_target(self.is_owning_lawyer(), &text)
                        else {
                            warn!(
                                peer_id = from_peer_id,
                                room_id = self.room_id,
                                user_id = self.user_id,
                                "[ws] ignoring force-mute from a peer that is not the room's lawyer, or with no target"
                            );
                            return;
                        };
                        self.manager.do_send(ForceMute {
                            room_id: self.room_id.clone(),
                            from_peer_id,
                            to_peer_id,
                        });
                    }
                    // Anything else is dropped. A raw relay used to forward any client-written
                    // payload to any peer id, in any room, which let a participant fake
                    // "session-ended", "admitted" or a host's mute. Nothing sends it any more:
                    // call signalling goes over PeerJS.
                    _ => {
                        warn!(
                            room_id = self.room_id,
                            msg_type = msg_type.as_str(),
                            "[ws] unknown message type, dropped"
                        );
                    }
                }
            }
            _ => {}
        }
    }
}

impl Handler<WebRTCMessage> for WebSocketSession {
    type Result = ();

    fn handle(&mut self, msg: WebRTCMessage, ctx: &mut ws::WebsocketContext<Self>) {
        info!(session_id = ?self.id, payload = msg.content, "[ws] sending message to session");
        ctx.text(msg.content);
    }
}

/// Actix message: is this document the one currently on the room's stage?
///
/// Exists so the download handler can answer "may this participant fetch these bytes?" without
/// widening access generally. Presenting a document already shows it to everyone in the room,
/// so fetching *that* document is not a new disclosure — fetching any other still is.
///
/// Read from the same `presented_docs` map the socket maintains, which is authoritative: it is
/// what a late joiner is replayed, so it is exactly what the room can currently see.
#[derive(Message)]
#[rtype(result = "bool")]
pub struct IsDocumentPresented {
    pub room_id: String,
    pub document_id: i64,
}

impl Handler<IsDocumentPresented> for WebSocketManager {
    type Result = bool;

    fn handle(&mut self, msg: IsDocumentPresented, _: &mut Self::Context) -> bool {
        let presented = self
            .presented_docs
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let Some((raw, _)) = presented.get(&msg.room_id) else {
            return false;
        };
        // The map holds the raw broadcast payload, so the id is read back out of it rather
        // than tracked separately — one source, nothing to fall out of step.
        serde_json::from_str::<serde_json::Value>(raw)
            .ok()
            .and_then(|v| {
                v.get("doc")
                    .and_then(|d| d.get("id"))
                    .and_then(|i| i.as_i64())
            })
            .is_some_and(|id| id == msg.document_id)
    }
}

/// Actix message: HTTP handler queries in-memory room occupancy (bypasses stale DB count).
/// Display names of the clients waiting in a room's lobby, for the lawyer's presence heartbeat.
#[derive(Message)]
#[rtype(result = "Vec<String>")]
pub struct GetPendingKnocks {
    pub room_id: String,
}

impl Handler<GetPendingKnocks> for WebSocketManager {
    type Result = Vec<String>;

    fn handle(&mut self, msg: GetPendingKnocks, _: &mut Self::Context) -> Vec<String> {
        let pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
        pending
            .values()
            .filter(|p| p.room_id == msg.room_id)
            .map(|p| p.display_name.clone())
            .collect()
    }
}

/// Body of the `room_knock` notification; the bell composes the sentence from it.
///
/// The name is what the client typed, so it is trimmed and capped before a lawyer reads it.
fn room_knock_body(display_name: &str) -> String {
    let name: String = display_name.trim().chars().take(80).collect();
    let name = if name.is_empty() {
        "A client".to_string()
    } else {
        name
    };
    json!({ "client_name": name }).to_string()
}

/// One unread notice per waiting client. A read one is deleted first so a later knock from the
/// same client notifies again; while one is unread the dedupe index swallows reconnect knocks.
async fn notify_lawyer_of_knock(
    pool: &PgPool,
    lawyer_id: i32,
    client_id: i32,
    display_name: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM notifications
         WHERE recipient_user_id = $1 AND notif_type = $2 AND reference_id = $3
           AND read_at IS NOT NULL",
    )
    .bind(lawyer_id)
    .bind(NotifType::RoomKnock.as_str())
    .bind(client_id as i64)
    .execute(pool)
    .await?;
    create_notification(
        pool,
        CreateNotificationParams {
            recipient_user_id: lawyer_id,
            notif_type: NotifType::RoomKnock,
            body: Some(&room_knock_body(display_name)),
            reference_id: Some(client_id as i64),
        },
    )
    .await
}

/// Body of the `room_paid_client` notification: the client's name, capped like a knock's, and
/// whether they are waiting for the earlier call to end or already let in.
fn room_paid_client_body(display_name: &str, waiting: bool) -> String {
    let mut body: serde_json::Value =
        serde_json::from_str(&room_knock_body(display_name)).unwrap_or_else(|_| json!({}));
    body["waiting"] = json!(waiting);
    body.to_string()
}

/// One notice per paid client; the upsert re-arms it with the new body as they go from
/// waiting to let in. Same read-then-recreate rule as [`notify_lawyer_of_knock`].
async fn notify_lawyer_of_paid_client(
    pool: &PgPool,
    lawyer_id: i32,
    client_id: i32,
    display_name: &str,
    waiting: bool,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM notifications
         WHERE recipient_user_id = $1 AND notif_type = $2 AND reference_id = $3
           AND read_at IS NOT NULL",
    )
    .bind(lawyer_id)
    .bind(NotifType::RoomPaidClient.as_str())
    .bind(client_id as i64)
    .execute(pool)
    .await?;
    create_notification(
        pool,
        CreateNotificationParams {
            recipient_user_id: lawyer_id,
            notif_type: NotifType::RoomPaidClient,
            body: Some(&room_paid_client_body(display_name, waiting)),
            reference_id: Some(client_id as i64),
        },
    )
    .await
}

#[derive(Message)]
#[rtype(result = "usize")]
pub struct GetRoomOccupancy {
    pub room_id: String,
}

impl Handler<GetRoomOccupancy> for WebSocketManager {
    type Result = usize;

    fn handle(&mut self, msg: GetRoomOccupancy, _: &mut Self::Context) -> usize {
        let rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        rooms.get(&msg.room_id).map(|r| r.len()).unwrap_or(0)
    }
}

/// HTTP handler: returns the live in-memory occupancy for a room.
///
/// Used by the client pre-join capacity check so it reads the authoritative
/// WebSocket state rather than the potentially-stale DB `user_count` column.
pub async fn get_room_occupancy(
    path: web::Path<(String,)>,
    manager: web::Data<actix::Addr<WebSocketManager>>,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    let (room_id,) = path.into_inner();
    let room_id_for_epoch = room_id.clone();
    let count = manager
        .send(GetRoomOccupancy { room_id })
        .await
        .map_err(|e| {
            error!(error = %e, "[presence] get_room_occupancy actor send failed");
            ApiError::Internal("Could not read room occupancy".into())
        })?;

    // Session epoch rides along on the occupancy fetch the room already performs before
    // rendering, so isolating sessions costs no extra round trip. Read here rather than
    // from the actor because the actor holds no DB pool and occupancy is answered from
    // memory — see adjust_room_presence for the same split.
    let session_epoch = match parse_room_id(&room_id_for_epoch) {
        Some(id) => sqlx::query_scalar!("SELECT session_epoch FROM rooms WHERE room_id = $1", id)
            .fetch_optional(pool.get_ref())
            .await
            .map_err(|e| {
                error!(error = %e, room_id = id, "[presence] session epoch lookup failed");
                ApiError::Db(e)
            })?,
        None => None,
    };

    // No epoch means no room. Answering with a usable default would let the caller fall
    // back to a bare room-id doc name, silently reinstating the cross-session leak the
    // epoch exists to close — so this fails closed instead.
    let Some(session_epoch) = session_epoch else {
        return Err(ApiError::NotFound("Room not found".into()));
    };

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "count": count,
        "session_epoch": session_epoch,
    })))
}

/// Actix-web handler for upgrading HTTP requests to WebSockets.
///
/// Mounts at `/ws/{room_id}` and initializes a `WebSocketSession`.
/// Access token as a query param — browsers cannot set headers on `new WebSocket(...)`.
///
/// Deliberately not imported from `websockets::chat`: that module's `TokenQuery` has a
/// private field and is unreadable from here. `Option` so a token-less connect returns the
/// `{error, code, details}` contract rather than actix's default query-extractor 400.
#[derive(Deserialize)]
pub struct TokenQuery {
    token: Option<String>,
}

pub async fn ws_index(
    req: HttpRequest,
    stream: web::Payload,
    path: web::Path<(String,)>,
    query: web::Query<TokenQuery>,
    manager: web::Data<Addr<WebSocketManager>>,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    let (room_id,) = path.into_inner();
    let Some(room_id_i32) = parse_room_id(&room_id) else {
        warn!(
            room_id,
            "[ws] websocket rejected due to invalid room id format"
        );
        return Err(ApiError::BadRequest("Invalid room ID".into()));
    };

    // This socket was entirely unauthenticated until now: room ids are sequential integers
    // (rooms.room_id is a FK to users.id), so anyone who could reach the port could join
    // any room's presence, signalling and lobby by guessing a number.
    let Some(token) = query.token.as_deref() else {
        warn!(room_id = room_id_i32, "[ws] websocket rejected: no token");
        return Err(ApiError::Unauthorized("Access token required.".into()));
    };
    let claims = decode_access_token(token).map_err(|e| {
        warn!(error = ?e, room_id = room_id_i32, "[ws] websocket rejected: invalid token");
        ApiError::Unauthorized("Invalid or expired token.".into())
    })?;
    if claims.token_type != "access" {
        return Err(ApiError::Unauthorized("Access token required.".into()));
    }

    // Connecting is gated on authentication only, NOT on `room_access`. This socket carries
    // the knock/admit lobby, so an unbooked client must be able to connect in order to knock
    // at all — gating the upgrade on a booking would mean the host's Admit button could only
    // confirm what the calendar already allowed, silently killing walk-in consultations.
    // Entering the call is gated separately: `room_access` is consulted below to seed the
    // socket's `admitted` flag, and `join` is refused until that flag is set.
    if !account_is_active(pool.get_ref(), claims.user_id).await? {
        warn!(
            user_id = claims.user_id,
            room_id = room_id_i32,
            "[ws] websocket rejected: inactive or unknown account"
        );
        return Err(ApiError::Forbidden("Account is not active.".into()));
    }
    // Knocking needs no booking, so without this a guest could knock on any lawyer's door.
    if claims.role == "guest"
        && !crate::components::api::guest_links::guest_may_use_room(
            pool.get_ref(),
            &claims,
            room_id_i32,
        )
        .await?
    {
        return Err(ApiError::Forbidden(
            "This guest link is for another room or has closed.".into(),
        ));
    }

    let room_exists = sqlx::query!("SELECT room_id FROM rooms WHERE room_id = $1", room_id_i32)
        .fetch_optional(pool.get_ref())
        .await;

    match room_exists {
        Ok(Some(_)) => {}
        Ok(None) => {
            warn!(
                room_id = room_id_i32,
                "[ws] websocket rejected for missing room"
            );
            return Err(ApiError::NotFound("Room not found".into()));
        }
        Err(err) => {
            error!(room_id = room_id_i32, error = %err, "[ws] websocket rejected due to room lookup failure");
            return Err(ApiError::Db(err));
        }
    }

    // Who may `join` without knocking: the host, a client booked in-window, or someone the host
    // admitted within the TTL (which is also what lets an admitted client's reconnect skip the
    // lobby). `Denied` still connects, to knock. A lookup failure fails the upgrade and the
    // client's backoff retries it — it must never be read as "not admitted", which would bounce
    // a legitimate participant back into the lobby mid-call.
    let access = room_access(pool.get_ref(), &claims, room_id_i32).await?;
    let readmit = access == RoomAccess::Participant
        && has_live_admission(pool.get_ref(), room_id_i32, claims.user_id).await?;
    let paid = if access == RoomAccess::Host {
        None
    } else {
        current_paid_booking(pool.get_ref(), room_id_i32).await?
    };
    let paid_client = paid.is_some_and(|p| p.client_id == claims.user_id);
    let private_locked = paid.is_some() && !paid_client && !access.allowed();
    // A paid client's booking already passes `room_access`, but the earlier client's call may
    // still be running: it may `join` only once the server lets it in (`LobbyAdmitted`).
    let admitted = access.allowed() && (!paid_client || readmit);
    let booking_ends_at = if access.allowed() {
        let client = (access != RoomAccess::Host).then_some(claims.user_id);
        booking_ends_at(pool.get_ref(), room_id_i32, client).await?
    } else {
        None
    };

    info!(
        room_id,
        user_id = claims.user_id,
        admitted,
        "[ws] establishing websocket connection"
    );

    match ws::start(
        WebSocketSession {
            id: None,
            manager: manager.get_ref().clone(),
            room_id,
            hb: Instant::now(),
            user_id: claims.user_id,
            role: audio_health::token(&claims.role).to_string(),
            admitted,
            readmit,
            paid_client,
            private_locked,
            booking_ends_at,
            joined: false,
            joined_at: None,
            last_audio_health: None,
            last_conn_report: None,
            last_chat_report: None,
            audio_totals: AudioHealthTotals::default(),
        },
        &req,
        stream,
    ) {
        Ok(resp) => Ok(resp),
        Err(err) => {
            error!(error = ?err, "[ws] websocket start failed");
            Err(ApiError::Internal(
                "Could not establish WebSocket connection".into(),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rule behind the recording guard.
    ///
    /// These are about the *bypass*, not about parsing: before the guard existed, any
    /// participant could send `recording-start`, plant themselves in `recordings` as the
    /// recorder, then send `recording-stop` — which passed the ownership check, because they
    /// now owned the entry they had just planted — and the "you are being recorded" banner
    /// cleared for everyone while the lawyer was still recording.
    mod owns_room {
        use super::*;

        #[test]
        fn the_room_id_is_the_owning_lawyers_user_id() {
            assert!(owns_room(42, "42"));
        }

        #[test]
        fn a_participant_in_someone_elses_room_does_not_own_it() {
            // The client in room 42 — exactly the account that could clear the banner.
            assert!(!owns_room(7, "42"));
        }

        #[test]
        fn another_lawyer_does_not_own_this_room() {
            // Being a lawyer is not the test; being *this* room's lawyer is.
            assert!(!owns_room(43, "42"));
        }

        #[test]
        fn a_room_id_that_is_not_a_number_is_never_owned() {
            // Fails closed. The upgrade handler rejects non-numeric rooms, so reaching here
            // with one means something is wrong and "yes, you are the host" is the one answer
            // that must not come back.
            for room in ["", "abc", "42abc", " 42", "42 ", "9999999999999999999999"] {
                assert!(!owns_room(42, room), "{room:?} must not read as owned");
            }
        }

        #[test]
        fn an_explicitly_signed_room_id_is_still_that_room() {
            // Rust's integer parser accepts a leading `+`, and so does the room lookup in
            // `ws_index` — so "+42" and "42" are the same room, and answering differently
            // here would make the guard disagree with the room the socket is actually in.
            assert!(owns_room(42, "+42"));
        }

        #[test]
        fn negative_and_zero_ids_still_have_to_match() {
            assert!(owns_room(-1, "-1"));
            assert!(!owns_room(0, "42"));
        }
    }

    /// Anyone may present, but only one file is on the stage at a time, so a stop clears it for
    /// the whole room. Before this rule any participant could clear the lawyer's file mid-call.
    mod may_stop_presentation {
        use super::*;

        #[test]
        fn the_lawyer_may_stop_anyones_presentation() {
            assert!(may_stop_presentation("42", 42, Some(7)));
        }

        #[test]
        fn the_presenter_may_stop_their_own() {
            assert!(may_stop_presentation("42", 7, Some(7)));
        }

        #[test]
        fn a_bystander_may_not_stop_someone_elses() {
            assert!(!may_stop_presentation("42", 8, Some(7)));
            assert!(!may_stop_presentation("42", 7, Some(42)));
        }

        #[test]
        fn with_nothing_presented_only_the_lawyer_may_stop() {
            assert!(may_stop_presentation("42", 42, None));
            assert!(!may_stop_presentation("42", 7, None));
        }
    }

    const BOOKED: Duration = Duration::from_secs(3600);
    const CAP: Duration = Duration::from_secs(4800);
    const LEAD: Duration = Duration::from_secs(600);

    fn clock(age: Duration, warned: bool) -> (SessionClock, Instant) {
        let now = Instant::now();
        // Subtracting from `now` rather than sleeping keeps these tests instant and
        // deterministic; `started` is only ever read through `duration_since`.
        let started = now.checked_sub(age).expect("test age fits before now");
        (
            SessionClock {
                started,
                booked: BOOKED,
                cap: CAP,
                from_booking: false,
                warned,
            },
            now,
        )
    }

    fn mins(m: u64) -> Duration {
        Duration::from_secs(m * 60)
    }

    #[test]
    fn stays_idle_well_before_the_warning() {
        let (c, now) = clock(mins(1), false);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::Idle);
    }

    #[test]
    fn the_warning_fires_once_ten_minutes_before_the_booked_mark() {
        let (c, now) = clock(mins(49), false);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::Idle);
        let (c, now) = clock(mins(50), false);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::Warn);
        // The no-repeat guard: without it every sweep tick would re-send the warning.
        let (c, now) = clock(mins(55), true);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::Idle);
    }

    #[test]
    fn the_room_keeps_running_at_the_booked_mark_and_ends_at_the_cap() {
        let (c, now) = clock(mins(60), true);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::Idle);
        let (c, now) = clock(mins(79), true);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::Idle);
        let (c, now) = clock(mins(80), true);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::End);
    }

    #[test]
    fn ends_at_the_cap_even_if_the_warning_never_went_out() {
        // A tick delayed past the cap (busy server, suspended process) must end the
        // session rather than emit a late warning and wait another interval.
        let (c, now) = clock(mins(90), false);
        assert_eq!(session_clock_action(&c, now, LEAD), ClockAction::End);
    }

    #[test]
    fn a_booked_clock_counts_from_the_booking_start() {
        // A 50-minute slot whose end is 50 minutes away: booked time ends at 60, the room at 80.
        let (booked, cap, from_booking) = clock_marks(Some(mins(50)));
        assert_eq!((booked, cap, from_booking), (mins(60), mins(80), true));
    }

    #[test]
    fn a_walk_in_counts_from_the_session_start() {
        let _guard = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let (booked, cap, from_booking) = clock_marks(None);
        assert_eq!((booked, cap, from_booking), (mins(60), mins(80), false));
    }

    #[test]
    fn a_walk_in_moved_onto_a_booking_takes_its_marks() {
        // Twenty minutes into a walk-in, a booked client arrives whose slot ends in 30 minutes.
        let (booked, cap) = marks_after(mins(20), mins(30));
        assert_eq!((booked, cap), (mins(60), mins(80)));
    }

    #[test]
    fn the_cap_is_always_twenty_minutes_past_the_booked_time() {
        let _guard = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        temp_env_var("SESSION_BOOKED_DURATION_SECS", "120", || {
            assert_eq!(clock_marks(None).1, Duration::from_secs(120) + mins(20));
        });
        let (booked, cap, _) = clock_marks(Some(mins(5)));
        assert_eq!(cap - booked, mins(20));
    }

    /// Serializes the tests that mutate SESSION_BOOKED_DURATION_SECS / SESSION_WARNING_LEAD_SECS.
    /// The helpers read real process env vars, so unlike most pure-function tests these share
    /// genuine global state; cargo's threaded runner can interleave one test's `set_var` with
    /// another's read, flipping an assertion with no code change. Taken by each test function for
    /// its whole body, not inside `temp_env_var` itself — `std::sync::Mutex` is not reentrant.
    static ENV_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn a_lead_longer_than_the_booked_time_is_clamped_below_it() {
        let _guard = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        // A lead >= the booked time would put the warning threshold at or before zero,
        // firing it for every session at t=0. Guard against a misconfigured env var.
        temp_env_var("SESSION_BOOKED_DURATION_SECS", "100", || {
            temp_env_var("SESSION_WARNING_LEAD_SECS", "500", || {
                assert!(session_warning_lead() < session_booked_duration());
            });
        });
    }

    #[test]
    fn bad_or_zero_env_values_fall_back_to_sixty_and_ten() {
        let _guard = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        for bad in ["not-a-number", "0"] {
            temp_env_var("SESSION_BOOKED_DURATION_SECS", bad, || {
                temp_env_var("SESSION_WARNING_LEAD_SECS", bad, || {
                    assert_eq!(session_booked_duration(), mins(60));
                    assert_eq!(session_warning_lead(), mins(10));
                    assert_eq!(clock_marks(None).1, mins(80));
                });
            });
        }
    }

    /// The booked time must not sit below the bookable slot. Booking hands out 50-minute slots
    /// (`bookingAvailability.ts`'s `SLOT_MINUTES`); a shorter booked time would warn and then
    /// end a consultation the client booked and paid for, and that ending erases its documents.
    /// Pinned here because the two numbers live in different languages and nothing else
    /// connects them.
    #[test]
    fn the_slot_fits_inside_the_booked_time() {
        let _guard = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        const SLOT_MINUTES: u64 = 50;
        assert!(session_booked_duration() >= mins(SLOT_MINUTES));
        assert_eq!(
            BOOKED_PAST_SLOT_END + mins(SLOT_MINUTES),
            session_booked_duration()
        );
    }

    /// Sets an env var for the duration of `body`, restoring whatever was there before.
    ///
    /// Rust's test harness is threaded, so these must not leak into sibling tests — but
    /// restoring the previous value on exit only protects against leaking *after* a test
    /// finishes, not against a concurrent thread reading or writing the same var while this one
    /// is mid-flight. Every caller must hold `ENV_TEST_LOCK` for its entire body, not just
    /// around this call.
    fn temp_env_var(key: &str, value: &str, body: impl FnOnce()) {
        let previous = std::env::var(key).ok();
        std::env::set_var(key, value);
        body();
        match previous {
            Some(v) => std::env::set_var(key, v),
            None => std::env::remove_var(key),
        }
    }

    /// Regression coverage for the stale-peer reap not cleaning raised hands, camera-off,
    /// mute, screen-share, and recording state -- the same gap `clear_peer_ephemeral_state`
    /// closes for both `UnregisterSession` and the reap path.
    mod clear_peer_ephemeral_state {
        use super::*;
        use sqlx::postgres::PgPoolOptions;

        /// A lazy pool never actually connects until a query runs, and this method never
        /// touches `db_pool` -- so exercising it needs no live Postgres instance.
        fn test_manager() -> WebSocketManager {
            let pool = PgPoolOptions::new()
                .connect_lazy("postgres://user:pass@localhost/db")
                .expect("lazy pool construction should never need a live connection");
            WebSocketManager::new(pool)
        }

        // tokio::test, not a plain #[test]: PgPoolOptions::connect_lazy needs a Tokio
        // context to construct its idle-connection reaper, even though it never actually
        // connects (see test_manager's doc comment).
        #[tokio::test]
        async fn clears_every_store_and_reports_no_recorder_when_the_peer_was_not_recording() {
            let mgr = test_manager();
            let room = "room1".to_string();
            let peer = "peerA".to_string();

            mgr.raised_hands
                .lock()
                .unwrap()
                .entry(room.clone())
                .or_default()
                .insert(peer.clone());
            mgr.cameras_off
                .lock()
                .unwrap()
                .entry(room.clone())
                .or_default()
                .insert(peer.clone());
            mgr.muted
                .lock()
                .unwrap()
                .entry(room.clone())
                .or_default()
                .insert(peer.clone());
            mgr.screen_shares
                .lock()
                .unwrap()
                .insert(room.clone(), (peer.clone(), "share-payload".to_string()));

            let was_recorder = mgr.clear_peer_ephemeral_state(&room, &peer);

            assert!(!was_recorder);
            assert!(!mgr
                .raised_hands
                .lock()
                .unwrap()
                .get(&room)
                .unwrap()
                .contains(&peer));
            assert!(!mgr
                .cameras_off
                .lock()
                .unwrap()
                .get(&room)
                .unwrap()
                .contains(&peer));
            assert!(!mgr
                .muted
                .lock()
                .unwrap()
                .get(&room)
                .unwrap()
                .contains(&peer));
            assert!(mgr.screen_shares.lock().unwrap().get(&room).is_none());
        }

        #[tokio::test]
        async fn clears_the_recording_and_reports_the_peer_was_the_recorder() {
            let mgr = test_manager();
            let room = "room1".to_string();
            let peer = "peerA".to_string();
            mgr.recordings
                .lock()
                .unwrap()
                .insert(room.clone(), (peer.clone(), "rec-payload".to_string()));

            let was_recorder = mgr.clear_peer_ephemeral_state(&room, &peer);

            assert!(was_recorder);
            assert!(mgr.recordings.lock().unwrap().get(&room).is_none());
        }

        #[tokio::test]
        async fn does_not_clear_another_peers_screen_share_or_recording() {
            let mgr = test_manager();
            let room = "room1".to_string();
            mgr.screen_shares
                .lock()
                .unwrap()
                .insert(room.clone(), ("otherPeer".to_string(), "share".to_string()));
            mgr.recordings
                .lock()
                .unwrap()
                .insert(room.clone(), ("otherPeer".to_string(), "rec".to_string()));

            let was_recorder = mgr.clear_peer_ephemeral_state(&room, "peerA");

            assert!(!was_recorder);
            assert!(mgr.screen_shares.lock().unwrap().get(&room).is_some());
            assert!(mgr.recordings.lock().unwrap().get(&room).is_some());
        }

        #[tokio::test]
        async fn a_room_with_no_state_at_all_is_a_harmless_no_op() {
            let mgr = test_manager();
            assert!(!mgr.clear_peer_ephemeral_state("room-nobody-touched", "peerA"));
        }
    }

    /// Only the lobby is open to a socket that has not joined. Before this, `knock` set the
    /// socket's peer id and every room broadcast was accepted from it, so someone still waiting
    /// at the door could present documents or start a screen share in the room.
    mod allowed_before_join {
        use super::*;

        #[test]
        fn the_lobby_messages_are_open() {
            for t in ["join", "knock", "admit", "deny"] {
                assert!(allowed_before_join(t), "{t} should be allowed before join");
            }
        }

        #[test]
        fn room_signals_require_having_joined() {
            for t in [
                "present-doc",
                "screen-share-start",
                "raise-hand",
                "camera-off",
                "mute",
                "editor-open",
                "recording-start",
                "end-session",
                "peer-replaced",
                "offer",
                "",
            ] {
                assert!(!allowed_before_join(t), "{t:?} must require join");
            }
        }
    }

    /// Only the room's own lawyer may mute someone, and only by naming them. The owner check
    /// comes from the JWT (see `owns_room`), never from the payload.
    mod force_mute_gate {
        use super::*;

        #[test]
        fn the_owner_names_a_target() {
            assert_eq!(
                force_mute_target(true, r#"{"type":"force-mute","to":"peer-b"}"#),
                Some("peer-b".to_string())
            );
        }

        #[test]
        fn a_client_cannot_mute_anyone() {
            assert_eq!(
                force_mute_target(false, r#"{"type":"force-mute","to":"peer-b"}"#),
                None
            );
        }

        #[test]
        fn a_mute_with_no_target_goes_nowhere() {
            for text in [
                r#"{"type":"force-mute"}"#,
                r#"{"type":"force-mute","to":""}"#,
                r#"{"type":"force-mute","to":7}"#,
                "not json",
            ] {
                assert_eq!(force_mute_target(true, text), None, "{text:?}");
            }
        }
    }

    /// The admit reaches the knocking *socket actor*, not just the client's browser: the socket
    /// has to mark itself admitted before the client hears "admitted", or the `join` that
    /// follows would be refused. A plain "admitted" text was what the old path sent.
    mod lobby_admit_delivery {
        use super::*;
        use sqlx::postgres::PgPoolOptions;

        #[derive(Default, Clone)]
        struct Seen {
            admitted: Vec<String>,
            texts: Vec<String>,
        }

        struct Probe(Seen);

        impl Actor for Probe {
            type Context = Context<Self>;
        }

        impl Handler<LobbyAdmitted> for Probe {
            type Result = ();
            fn handle(&mut self, msg: LobbyAdmitted, _: &mut Self::Context) {
                self.0.admitted.push(msg.peer_id);
            }
        }

        impl Handler<WebRTCMessage> for Probe {
            type Result = ();
            fn handle(&mut self, msg: WebRTCMessage, _: &mut Self::Context) {
                self.0.texts.push(msg.content);
            }
        }

        /// Mailboxes are FIFO, so answering this proves everything sent before it was handled.
        #[derive(Message)]
        #[rtype(result = "Seen")]
        struct Drain;

        impl Handler<Drain> for Probe {
            type Result = actix::MessageResult<Drain>;
            fn handle(&mut self, _: Drain, _: &mut Self::Context) -> Self::Result {
                actix::MessageResult(self.0.clone())
            }
        }

        /// Lazy pool: the admit path's `record_admission` spawn fails to connect and only logs,
        /// which is the documented best-effort behaviour and irrelevant to delivery.
        fn manager_with_knock(probe: &Addr<Probe>) -> WebSocketManager {
            let pool = PgPoolOptions::new()
                // sqlx retries a refused connection until this timeout (30 s by default), so
                // with no Postgres on localhost the admit spawn outlived seen_when's 5 s window.
                .acquire_timeout(std::time::Duration::from_millis(100))
                .connect_lazy("postgres://user:pass@localhost/db")
                .expect("lazy pool construction should never need a live connection");
            let mgr = WebSocketManager::new(pool);
            mgr.pending.lock().unwrap().insert(
                "knocker".to_string(),
                PendingPeer {
                    addr: probe.clone().recipient(),
                    admit_addr: probe.clone().recipient(),
                    display_name: "Client".to_string(),
                    room_id: "42".to_string(),
                    user_id: 7,
                },
            );
            mgr
        }

        fn decide(mgr: &mut WebSocketManager, admit: bool) {
            decide_in(mgr, "42", admit);
        }

        fn decide_in(mgr: &mut WebSocketManager, room_id: &str, admit: bool) {
            Handler::handle(
                mgr,
                AdmitOrDeny {
                    target_id: "knocker".to_string(),
                    room_id: room_id.to_string(),
                    admit,
                },
                &mut Context::new(),
            );
        }

        #[actix::test]
        async fn admit_is_delivered_to_the_socket_actor() {
            let probe = Probe(Seen::default()).start();
            let mut mgr = manager_with_knock(&probe);

            decide(&mut mgr, true);
            let seen = seen_when(&probe, |s| !s.admitted.is_empty()).await;

            assert_eq!(seen.admitted, vec!["knocker".to_string()]);
            assert!(
                seen.texts.is_empty(),
                "admit must not bypass the socket: {:?}",
                seen.texts
            );
            assert!(mgr.pending.lock().unwrap().is_empty());
        }

        /// `pending` spans every room, so a decision from room 30's host must not reach someone
        /// knocking at room 42 — and must leave that knock waiting for its own host.
        #[actix::test]
        async fn a_decision_from_another_room_is_ignored() {
            let probe = Probe(Seen::default()).start();
            let mut mgr = manager_with_knock(&probe);

            decide_in(&mut mgr, "30", true);
            decide_in(&mut mgr, "30", false);
            let seen = probe.send(Drain).await.unwrap();

            assert!(seen.admitted.is_empty());
            assert!(seen.texts.is_empty());
            assert!(mgr.pending.lock().unwrap().contains_key("knocker"));
        }

        #[actix::test]
        async fn deny_is_still_sent_to_the_client_as_text() {
            let probe = Probe(Seen::default()).start();
            let mut mgr = manager_with_knock(&probe);

            decide(&mut mgr, false);
            let seen = probe.send(Drain).await.unwrap();

            assert!(seen.admitted.is_empty());
            assert_eq!(seen.texts.len(), 1);
            assert!(seen.texts[0].contains("\"denied\""));
        }

        #[test]
        fn a_knock_routes_by_the_socket_state() {
            assert_eq!(knock_route(true, false, false), KnockRoute::Readmit);
            assert_eq!(knock_route(true, false, true), KnockRoute::Readmit);
            assert_eq!(knock_route(false, true, false), KnockRoute::Private);
            assert_eq!(knock_route(false, false, true), KnockRoute::Paid);
            assert_eq!(knock_route(false, false, false), KnockRoute::Lobby);
        }

        #[test]
        fn a_paid_knock_waits_only_while_another_client_is_in_the_call() {
            assert_eq!(paid_knock_decision(true, true), PaidKnockDecision::Wait);
            assert_eq!(paid_knock_decision(true, false), PaidKnockDecision::Wait);
            assert_eq!(
                paid_knock_decision(false, true),
                PaidKnockDecision::EndThenAdmit
            );
            assert_eq!(paid_knock_decision(false, false), PaidKnockDecision::Admit);
        }

        #[test]
        fn the_lawyer_and_the_clients_own_devices_are_not_another_client() {
            let peer = |id: &str, user_id| {
                (
                    id.to_string(),
                    RoomParticipant {
                        display_name: id.to_string(),
                        npub: None,
                        user_id,
                    },
                )
            };
            let lawyer_and_phone = vec![peer("host", 42), peer("phone", 7)];
            assert!(!other_client_live(&lawyer_and_phone, Some(42), 7));
            let with_earlier_client = vec![peer("host", 42), peer("earlier", 1000)];
            assert!(other_client_live(&with_earlier_client, Some(42), 7));
        }

        #[actix::test]
        async fn a_paid_client_waits_while_the_earlier_client_is_in_the_call() {
            let host = Probe(Seen::default()).start();
            let earlier = Probe(Seen::default()).start();
            let knocker = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            join(&mut mgr, "host", &host, Some("admin"));
            seat_as(&mgr, "42", "earlier", &earlier, 1000);

            paid_knock_at(&mut mgr, "42", &knocker);
            let seen = knocker.send(Drain).await.unwrap();
            let host_seen = host.send(Drain).await.unwrap();

            assert!(seen.admitted.is_empty());
            assert!(seen.texts.iter().any(|t| t.contains("\"paid-wait\"")));
            assert!(host_seen
                .texts
                .iter()
                .any(|t| t.contains("\"paid-client-waiting\"")));
            assert!(
                !host_seen.texts.iter().any(|t| t.contains("\"knock\"")),
                "a paid client is never put to the lawyer as a knock: {:?}",
                host_seen.texts
            );
            assert!(mgr.pending.lock().unwrap().is_empty());
            assert!(mgr.paid_waiting.lock().unwrap().contains_key("knocker"));
        }

        #[actix::test]
        async fn ending_the_earlier_session_lets_the_waiting_paid_client_in() {
            let host = Probe(Seen::default()).start();
            let earlier = Probe(Seen::default()).start();
            let knocker = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            join(&mut mgr, "host", &host, Some("admin"));
            seat_as(&mgr, "42", "earlier", &earlier, 1000);
            paid_knock_at(&mut mgr, "42", &knocker);

            mgr.end_session_for_room("42", "ws-end-session");
            let seen = seen_when(&knocker, |s| !s.admitted.is_empty()).await;

            assert_eq!(seen.admitted, vec!["knocker".to_string()]);
            assert!(mgr.paid_waiting.lock().unwrap().is_empty());
        }

        #[actix::test]
        async fn a_paid_client_who_leaves_while_waiting_is_forgotten() {
            let host = Probe(Seen::default()).start();
            let earlier = Probe(Seen::default()).start();
            let knocker = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            join(&mut mgr, "host", &host, Some("admin"));
            seat_as(&mgr, "42", "earlier", &earlier, 1000);
            paid_knock_at(&mut mgr, "42", &knocker);

            Handler::handle(
                &mut mgr,
                UnregisterSession {
                    id: "knocker".to_string(),
                    room_id: "42".to_string(),
                },
                &mut Context::new(),
            );

            assert!(mgr.paid_waiting.lock().unwrap().is_empty());
        }

        fn force_mute(mgr: &mut WebSocketManager, room_id: &str, to: &str) {
            Handler::handle(
                mgr,
                ForceMute {
                    room_id: room_id.to_string(),
                    from_peer_id: "host".to_string(),
                    to_peer_id: to.to_string(),
                },
                &mut Context::new(),
            );
        }

        #[actix::test]
        async fn a_force_mute_from_the_owner_reaches_only_its_target() {
            let target = Probe(Seen::default()).start();
            let bystander = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            seat(&mgr, "42", "peer-b", &target);
            seat(&mgr, "42", "peer-c", &bystander);

            force_mute(&mut mgr, "42", "peer-b");

            let seen = target.send(Drain).await.unwrap();
            assert_eq!(seen.texts.len(), 1);
            assert!(seen.texts[0].contains("\"force-mute\""));
            assert!(bystander.send(Drain).await.unwrap().texts.is_empty());
        }

        #[actix::test]
        async fn a_force_mute_to_a_peer_in_another_room_is_dropped() {
            let elsewhere = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            seat(&mgr, "43", "peer-x", &elsewhere);

            force_mute(&mut mgr, "42", "peer-x");

            assert!(elsewhere.send(Drain).await.unwrap().texts.is_empty());
        }

        fn empty_manager() -> WebSocketManager {
            let pool = PgPoolOptions::new()
                // sqlx retries a refused connection until this timeout (30 s by default), so
                // with no Postgres on localhost the admit spawn outlived seen_when's 5 s window.
                .acquire_timeout(std::time::Duration::from_millis(100))
                .connect_lazy("postgres://user:pass@localhost/db")
                .expect("lazy pool construction should never need a live connection");
            WebSocketManager::new(pool)
        }

        fn seat(mgr: &WebSocketManager, room_id: &str, peer_id: &str, probe: &Addr<Probe>) {
            seat_as(mgr, room_id, peer_id, probe, 1000);
        }

        fn seat_as(
            mgr: &WebSocketManager,
            room_id: &str,
            peer_id: &str,
            probe: &Addr<Probe>,
            user_id: i32,
        ) {
            mgr.sessions
                .lock()
                .unwrap()
                .insert(peer_id.to_string(), probe.clone().recipient());
            mgr.rooms
                .lock()
                .unwrap()
                .entry(room_id.to_string())
                .or_default()
                .insert(
                    peer_id.to_string(),
                    RoomParticipant {
                        display_name: peer_id.to_string(),
                        npub: None,
                        user_id,
                    },
                );
        }

        fn knock_at(mgr: &mut WebSocketManager, room_id: &str, knocker: &Addr<Probe>) {
            knock_with(mgr, room_id, knocker, false);
        }

        fn paid_knock_at(mgr: &mut WebSocketManager, room_id: &str, knocker: &Addr<Probe>) {
            knock_with(mgr, room_id, knocker, true);
        }

        fn knock_with(
            mgr: &mut WebSocketManager,
            room_id: &str,
            knocker: &Addr<Probe>,
            paid: bool,
        ) {
            Handler::handle(
                mgr,
                KnockSession {
                    id: "knocker".to_string(),
                    addr: knocker.clone().recipient(),
                    room_id: room_id.to_string(),
                    display_name: "Client".to_string(),
                    user_id: 7,
                    admit_addr: knocker.clone().recipient(),
                    paid,
                },
                &mut Context::new(),
            );
        }

        /// The admit paths now finish in a spawned task (a database lookup first), so a test
        /// waits for the probe to see the outcome instead of draining once.
        async fn seen_when(probe: &Addr<Probe>, done: impl Fn(&Seen) -> bool) -> Seen {
            for _ in 0..200 {
                let seen = probe.send(Drain).await.unwrap();
                if done(&seen) {
                    return seen;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            probe.send(Drain).await.unwrap()
        }

        fn join(
            mgr: &mut WebSocketManager,
            peer_id: &str,
            probe: &Addr<Probe>,
            role: Option<&str>,
        ) {
            Handler::handle(
                mgr,
                RegisterSession {
                    id: peer_id.to_string(),
                    addr: probe.clone().recipient(),
                    room_id: "42".to_string(),
                    display_name: peer_id.to_string(),
                    role: role.map(str::to_string),
                    npub: None,
                    booking_ends_at: None,
                    // Room 42 is lawyer 42's; everyone else is one client account.
                    user_id: if role.is_some() { 42 } else { 1000 },
                },
                &mut Context::new(),
            );
        }

        /// What the join handler sends when a socket re-joins under a new peer id: the new
        /// registration first, then the old id's removal.
        fn replace_peer(
            mgr: &mut WebSocketManager,
            old_id: &str,
            new_id: &str,
            probe: &Addr<Probe>,
            role: Option<&str>,
        ) {
            join(mgr, new_id, probe, role);
            Handler::handle(
                mgr,
                UnregisterSession {
                    id: old_id.to_string(),
                    room_id: "42".to_string(),
                },
                &mut Context::new(),
            );
        }

        async fn knocks_seen(probe: &Addr<Probe>) -> usize {
            let seen = probe.send(Drain).await.unwrap();
            seen.texts
                .iter()
                .filter(|t| t.contains("\"type\":\"knock\""))
                .count()
        }

        /// Only the host can admit or deny, so only the host is told who is waiting; the other
        /// participants never see the knocker's name.
        #[actix::test]
        async fn only_the_host_hears_a_knock() {
            let host = Probe(Seen::default()).start();
            let guest = Probe(Seen::default()).start();
            let knocker = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            seat(&mgr, "42", "host", &host);
            seat(&mgr, "42", "guest", &guest);
            mgr.host_peers
                .lock()
                .unwrap()
                .insert("42".to_string(), "host".to_string());

            knock_at(&mut mgr, "42", &knocker);

            assert_eq!(knocks_seen(&host).await, 1);
            assert_eq!(knocks_seen(&guest).await, 0);
            assert!(mgr.pending.lock().unwrap().contains_key("knocker"));
        }

        #[actix::test]
        async fn a_knock_waits_unheard_while_the_host_is_away() {
            let guest = Probe(Seen::default()).start();
            let knocker = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            seat(&mgr, "42", "guest", &guest);

            knock_at(&mut mgr, "42", &knocker);

            assert_eq!(knocks_seen(&guest).await, 0);
            assert!(mgr.pending.lock().unwrap().contains_key("knocker"));
        }

        /// A rebuilt peer re-joins under a new id on the same socket. Registering the new id
        /// before dropping the old one keeps the host pointer on the lawyer the whole time, so
        /// guests see the old tile go without a "host left" banner flashing.
        #[actix::test]
        async fn a_host_rejoining_under_a_new_id_never_reads_as_the_host_leaving() {
            let host = Probe(Seen::default()).start();
            let guest = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            join(&mut mgr, "guest", &guest, None);
            join(&mut mgr, "host-old", &host, Some("admin"));

            replace_peer(&mut mgr, "host-old", "host-new", &host, Some("admin"));
            let seen = guest.send(Drain).await.unwrap();

            assert!(seen
                .texts
                .iter()
                .any(|t| t.contains("\"user-left\"") && t.contains("host-old")));
            assert!(
                !seen.texts.iter().any(|t| t.contains("\"host-left\"")),
                "{:?}",
                seen.texts
            );
            assert_eq!(
                mgr.host_peers.lock().unwrap().get("42").map(String::as_str),
                Some("host-new")
            );
            assert!(!mgr.rooms.lock().unwrap()["42"].contains_key("host-old"));
        }
        /// Waiting knocks are replayed when the host arrives, never to anyone else who joins.
        #[actix::test]
        async fn waiting_knocks_are_replayed_to_the_host_only() {
            let knocker = Probe(Seen::default()).start();
            let guest = Probe(Seen::default()).start();
            let host = Probe(Seen::default()).start();
            let mut mgr = manager_with_knock(&knocker);

            join(&mut mgr, "guest", &guest, None);
            join(&mut mgr, "host", &host, Some("admin"));

            assert_eq!(knocks_seen(&guest).await, 0);
            assert_eq!(knocks_seen(&host).await, 1);
        }

        /// A host socket that re-registered after a drop missed the knocks sent meanwhile, so
        /// the replay runs on every admin registration; the client merges duplicates.
        #[actix::test]
        async fn knocks_are_replayed_when_the_host_reregisters() {
            let knocker = Probe(Seen::default()).start();
            let host = Probe(Seen::default()).start();
            let mut mgr = manager_with_knock(&knocker);

            join(&mut mgr, "host", &host, Some("admin"));
            join(&mut mgr, "host", &host, Some("admin"));

            assert_eq!(knocks_seen(&host).await, 2);
        }

        /// The client dedupes by account, so two people both called "Participant" stay two rows.
        #[actix::test]
        async fn a_knock_forwarded_to_the_host_carries_the_user_id() {
            let host = Probe(Seen::default()).start();
            let knocker = Probe(Seen::default()).start();
            let mut mgr = empty_manager();
            seat(&mgr, "42", "host", &host);
            mgr.host_peers
                .lock()
                .unwrap()
                .insert("42".to_string(), "host".to_string());

            knock_at(&mut mgr, "42", &knocker);
            let seen = host.send(Drain).await.unwrap();

            let knock = seen
                .texts
                .iter()
                .find(|t| t.contains("\"type\":\"knock\""))
                .expect("host heard the knock");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(knock).unwrap()["userId"],
                7
            );
        }

        #[actix::test]
        async fn a_replayed_knock_carries_the_user_id() {
            let knocker = Probe(Seen::default()).start();
            let host = Probe(Seen::default()).start();
            let mut mgr = manager_with_knock(&knocker);

            join(&mut mgr, "host", &host, Some("admin"));
            let seen = host.send(Drain).await.unwrap();

            let knock = seen
                .texts
                .iter()
                .find(|t| t.contains("\"type\":\"knock\""))
                .unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(knock).unwrap()["userId"],
                7
            );
        }

        #[actix::test]
        async fn pending_knocks_are_listed_for_their_room_only() {
            let knocker = Probe(Seen::default()).start();
            let mut mgr = manager_with_knock(&knocker);

            let here = Handler::handle(
                &mut mgr,
                GetPendingKnocks {
                    room_id: "42".to_string(),
                },
                &mut Context::new(),
            );
            let elsewhere = Handler::handle(
                &mut mgr,
                GetPendingKnocks {
                    room_id: "30".to_string(),
                },
                &mut Context::new(),
            );

            assert_eq!(here, vec!["Client".to_string()]);
            assert!(elsewhere.is_empty());
        }

        #[test]
        fn room_knock_body_caps_and_defaults_the_name() {
            let long = "x".repeat(200);
            let body: serde_json::Value = serde_json::from_str(&room_knock_body(&long)).unwrap();
            assert_eq!(body["client_name"].as_str().unwrap().chars().count(), 80);
            let blank: serde_json::Value = serde_json::from_str(&room_knock_body("  ")).unwrap();
            assert_eq!(blank["client_name"], "A client");
        }

        #[test]
        fn room_knock_body_names_the_client() {
            let body: serde_json::Value =
                serde_json::from_str(&room_knock_body("Ana \"A\"")).unwrap();
            assert_eq!(body["client_name"], "Ana \"A\"");
        }
    }
}
