// Keeps each call's people, links, chats, Diagnostics lines and Activity up to date as log lines
// arrive. If it goes wrong, a person shows twice or never leaves, a link or chat keeps an old
// state, or the warning count is off. This runs when the user watches a call in the call monitor.

export const MAX_LINES = 500;
export const MAX_ACTIVITY = 200;
/** Same marks as the server's `format_chat_lines`: a minute short of open is stuck, and a clock a
 *  minute off is flagged well before the 180 s at which invites start being dropped. */
export const CHAT_STUCK_S = 60;
export const CLOCK_WARN_S = 60;

export function createState() {
  return { rooms: new Map(), input: 'live' };
}

function roomOf(state, id, at) {
  let r = state.rooms.get(id);
  if (!r) {
    r = { room: id, startedAt: at, endedAt: null, people: new Map(), links: new Map(), audio: new Map(), chat: new Map(), chatPairs: new Map(), lines: [], activity: [] };
    state.rooms.set(id, r);
  }
  if (!r.startedAt && at) r.startedAt = at;
  return r;
}

function personOf(r, peer, at) {
  let p = r.people.get(peer);
  if (!p) {
    p = { peer, name: null, side: null, role: null, isAdmin: null, browser: null, device: null, clockS: null, signer: null, relays: null, signaling: null, turn: null, sharing: false, joinedAt: at, leftAt: null };
    r.people.set(peer, p);
  }
  return p;
}

function push(list, item, cap) {
  list.push(item);
  if (list.length > cap) list.splice(0, list.length - cap);
}

const act = (r, a) => push(r.activity, a, MAX_ACTIVITY);
const pairKey = (a, b) => [a, b].sort().join('|');
const chatLate = (x) => x.stage === 'failed' || (x.stage !== 'open' && (x.forS ?? 0) >= CHAT_STUCK_S);
const clockOff = (s) => s !== null && Math.abs(s) >= CLOCK_WARN_S;

/** Announces a pair's chat once when it turns stuck and once when both sides are open, so the
 *  feed reads as a story rather than one entry per report. */
function chatPairActivity(r, a, b, at) {
  const ab = r.chat.get(`${a}>${b}`);
  const ba = r.chat.get(`${b}>${a}`);
  const k = pairKey(a, b);
  const was = r.chatPairs.get(k) ?? null;
  const sides = [ab, ba].filter(Boolean);
  let now = was;
  if (ab?.stage === 'open' && ba?.stage === 'open') now = 'open';
  else if (sides.some(chatLate)) now = 'stuck';
  if (now === was) return;
  r.chatPairs.set(k, now);
  if (now === 'open') act(r, { at, kind: 'chat', peer: a, other: b, state: 'open' });
  else {
    const w = sides.filter(chatLate).sort((x, y) => (y.stage === 'awaiting-invite') - (x.stage === 'awaiting-invite'))[0];
    act(r, { at, kind: 'chat', peer: w.from, other: w.to, state: 'stuck', stage: w.stage });
  }
}

/** A rejoin, a fresh line from someone, or a report reopens a call that looked ended. */
function present(r, p, at) {
  if (p.leftAt) p.leftAt = null;
  r.endedAt = null;
  if (!p.joinedAt) p.joinedAt = at;
}

export function apply(state, e) {
  if (!e || !e.room) return;
  const r = roomOf(state, e.room, e.at);
  switch (e.kind) {
    case 'join': {
      const known = r.people.get(e.peer);
      const p = personOf(r, e.peer, e.at);
      if (!known || known.leftAt) act(r, { at: e.at, kind: 'joined', peer: e.peer });
      present(r, p, e.at);
      if (e.name) p.name = e.name;
      break;
    }
    case 'registered': {
      const p = personOf(r, e.peer, e.at);
      p.isAdmin = e.isAdmin;
      break;
    }
    case 'leave': {
      const p = personOf(r, e.peer, e.at);
      if (!p.leftAt) act(r, { at: e.at, kind: 'left', peer: e.peer });
      p.leftAt = e.at;
      for (const k of [...r.chatPairs.keys()]) if (k.split('|').includes(e.peer)) r.chatPairs.delete(k);
      if ([...r.people.values()].every((x) => x.leftAt)) r.endedAt = e.at;
      break;
    }
    case 'conn': {
      const p = personOf(r, e.peer, e.at);
      // The goodbye report arrives as the person leaves; it must not bring them back.
      if (e.head.trigger !== 'leave') present(r, p, e.at);
      if (e.side) p.side = e.side;
      if (e.role) p.role = e.role;
      if (e.browser) p.browser = e.browser;
      if (e.device) p.device = e.device;
      p.signaling = e.head.signaling ?? p.signaling;
      p.turn = e.head.turn ?? p.turn;
      push(r.lines, { at: e.at, warn: e.warn, text: e.text }, MAX_LINES);
      if (!e.other) break;
      personOf(r, e.other, e.at);
      const key = `${e.peer}>${e.other}`;
      const prev = r.links.get(key);
      r.links.set(key, { from: e.peer, to: e.other, at: e.at, warn: e.warn, ...e.fields });
      if (!prev || prev.state !== e.fields.state) {
        act(r, { at: e.at, kind: 'link', peer: e.peer, other: e.other, state: e.fields.state, verdict: e.fields.verdict ?? null });
      }
      break;
    }
    case 'chat': {
      const p = personOf(r, e.peer, e.at);
      if (e.trigger !== 'leave') present(r, p, e.at);
      if (e.side) p.side = e.side;
      if (e.role) p.role = e.role;
      if (e.clockS !== null) {
        if (clockOff(e.clockS) && !clockOff(p.clockS)) act(r, { at: e.at, kind: 'clockoff', peer: e.peer, s: e.clockS });
        if (!clockOff(e.clockS) && clockOff(p.clockS)) act(r, { at: e.at, kind: 'clockok', peer: e.peer });
        p.clockS = e.clockS;
      }
      if (e.signer) p.signer = e.signer;
      if (e.relays) p.relays = e.relays;
      push(r.lines, { at: e.at, warn: e.warn, text: e.text }, MAX_LINES);
      if (!e.other || e.fields.stage === undefined) break;
      personOf(r, e.other, e.at);
      r.chat.set(`${e.peer}>${e.other}`, { from: e.peer, to: e.other, at: e.at, warn: e.warn, ...e.fields });
      if (e.trigger !== 'leave') chatPairActivity(r, e.peer, e.other, e.at);
      break;
    }
    case 'audio': {
      const p = personOf(r, e.peer, e.at);
      if (e.side) p.side = e.side;
      if (e.role) p.role = e.role;
      if (p.sharing !== e.share) {
        act(r, { at: e.at, kind: 'share', peer: e.peer, state: e.share ? 'on' : 'off' });
        p.sharing = e.share;
      }
      if (e.other) {
        const key = `${e.peer}>${e.other}`;
        const prev = r.audio.get(key);
        const peakRttMs = e.rttMs === null ? (prev?.peakRttMs ?? null) : Math.max(e.rttMs, prev?.peakRttMs ?? e.rttMs);
        const peakLossPct = e.lossPct === null ? (prev?.peakLossPct ?? null) : Math.max(e.lossPct, prev?.peakLossPct ?? e.lossPct);
        r.audio.set(key, { rttMs: e.rttMs, lossPct: e.lossPct, peakRttMs, peakLossPct });
      }
      break;
    }
    case 'clock':
      act(r, { at: e.at, kind: 'clock', state: e.state });
      break;
  }
}

/** lan, stun, relay, connecting or failed: how the 3D and 2D views draw a link. */
export function linkKind(l) {
  if (l.state === 'connected') {
    if (l.verdict === 'connected-lan' || (l.pair || '').startsWith('host/host/')) return 'lan';
    if (l.path === 'relay' || l.verdict === 'connected-relay') return 'relay';
    return 'stun';
  }
  if (['new', 'connecting', 'awaiting-answer', 'parked'].includes(l.state)) return 'connecting';
  return 'failed';
}

function homesOf(r) {
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) x = parent.get(x);
    return x;
  };
  const people = [...r.people.values()].filter((p) => !p.leftAt);
  for (const p of people) parent.set(p.peer, p.peer);
  for (const l of r.links.values()) {
    if (parent.has(l.from) && parent.has(l.to) && linkKind(l) === 'lan') parent.set(find(l.from), find(l.to));
  }
  const groups = new Map();
  for (const p of people) {
    const root = find(p.peer);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(p.peer);
  }
  return [...groups.values()];
}

function chatStuckOf(r, gone) {
  const stuck = new Set();
  for (const x of r.chat.values()) {
    if (r.people.has(x.from) && r.people.has(x.to) && !gone(x.from) && !gone(x.to) && chatLate(x)) stuck.add(pairKey(x.from, x.to));
  }
  return stuck.size;
}

function callOf(r) {
  const gone = (peer) => r.people.get(peer)?.leftAt;
  const links = [...r.links.values()].map((l) => {
    const a = r.audio.get(`${l.from}>${l.to}`);
    const kind = linkKind(l);
    const proto = kind === 'relay' ? (l.pair || '').split('/')[2] || null : null;
    return {
      ...l,
      kind,
      proto,
      rttMs: a?.rttMs ?? null,
      peakRttMs: a?.peakRttMs ?? null,
      lossPct: a?.lossPct ?? null,
      peakLossPct: a?.peakLossPct ?? null,
    };
  });
  return {
    room: r.room,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    // Same order of trust as audio-health-logs.sh: a report's side, else the join's is_admin.
    people: [...r.people.values()].map((p) => ({ ...p, side: p.side ?? (p.isAdmin === null ? null : p.isAdmin ? 'lawyer' : 'client') })),
    links,
    lines: r.lines.slice(),
    activity: r.activity.slice(),
    homes: homesOf(r),
    openWarnings: links.filter((l) => l.state !== 'connected' && !gone(l.from) && !gone(l.to)).length,
    chat: [...r.chat.values()],
    chatStuck: chatStuckOf(r, gone),
  };
}

export function snapshot(state) {
  return { input: state.input, calls: [...state.rooms.values()].map(callOf) };
}
