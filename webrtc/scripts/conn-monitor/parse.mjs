// Reads one call log line: who joined or left, how each person sees each link and chat, delay and
// loss. If a line shape changes, people show as bare ids, links or chats stop updating, or the
// Diagnostics feed stays empty. This runs when the user pipes a call log into the call monitor.

const STAMPED = /^(\d{4}-\d\d-\d\dT[\d:.]+Z?)\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+(.*)$/;
// tracing's compact format writes fields as key=value or key="value with spaces".
const FIELD = /([a-z_][a-z0-9_]*)=("((?:[^"\\]|\\.)*)"|[^\s|]+)/g;

/** Same reduction as the server's `short_id`, so `peer_id` and `peer=` name the same person. */
export const shortId = (s) => {
  const v = String(s ?? '');
  if (!v || v.includes('npub1') || !/^[A-Za-z0-9-]+$/.test(v)) return '?';
  return v.slice(-8);
};

function fieldsOf(text) {
  const out = {};
  for (const m of text.matchAll(FIELD)) out[m[1]] = m[3] !== undefined ? m[3].replace(/\\(.)/g, '$1') : m[2];
  return out;
}

function split(line) {
  if (line.startsWith('{')) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      return null;
    }
    const f = j.fields && typeof j.fields === 'object' ? j.fields : j;
    if (typeof f.message !== 'string') return null;
    const extra = {};
    for (const [k, v] of Object.entries(f)) if (k !== 'message') extra[k] = String(v);
    return { at: j.timestamp ?? null, level: j.level ?? null, msg: f.message, extra };
  }
  const m = STAMPED.exec(line);
  return m ? { at: m[1], level: m[2], msg: m[3], extra: {} } : { at: null, level: null, msg: line, extra: {} };
}

const dashNull = (v) => (v === undefined || v === '-' ? null : v);
const num = (v) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

/** The server's own WARN rule (`format_conn_lines`), for a line that arrives without a level. */
function connWarns(head, body) {
  return head.signaling !== 'open'
    || (body.other !== undefined && body.other !== '-' && body.state !== 'connected')
    || body.room === 'absent'
    || body.vdec === 'stuck'
    || body.vplay === 'blank'
    || body.vplay === 'paused';
}

function parseConn(base, msg) {
  const text = msg.slice(msg.indexOf('[conn]')).trimEnd();
  const bar = text.indexOf(' | ');
  if (bar < 0) return null;
  const head = fieldsOf(text.slice(0, bar));
  const body = fieldsOf(text.slice(bar + 3));
  if (!head.room || !head.peer || body.other === undefined) return null;
  const { other, ...fields } = body;
  return {
    ...base,
    kind: 'conn',
    room: head.room,
    peer: head.peer,
    side: dashNull(head.side),
    role: dashNull(head.role),
    browser: dashNull(head.browser),
    device: dashNull(head.device),
    other: dashNull(other),
    head,
    fields,
    text,
    warn: base.level ? base.level === 'WARN' : connWarns(head, body),
  };
}

/** The server's own WARN rule (`format_chat_lines`), for a line that arrives without a level. */
function chatWarns(clockS, head, f) {
  return (clockS !== null && Math.abs(clockS) >= 60)
    || !['ok', '-', undefined].includes(head.signer)
    || (f.stage !== undefined && f.stage !== 'open' && (f.forS ?? 0) >= 60)
    || ['failed', 'timed-out', 'relays-unreachable', 'peer-key-package-stale'].includes(f.verdict)
    || (f.staleInvites ?? 0) > 0;
}

function parseChat(base, msg) {
  const text = msg.slice(msg.indexOf('[chat]')).trimEnd();
  const bar = text.indexOf(' | ');
  if (bar < 0) return null;
  const head = fieldsOf(text.slice(0, bar));
  const body = fieldsOf(text.slice(bar + 3));
  if (!head.room || !head.peer || body.other === undefined) return null;
  const clockS = num(head.clock);
  const fields = body.stage === undefined ? {} : {
    stage: body.stage,
    verdict: body.verdict,
    forS: num(body.for),
    err: body.err,
    kp: num(body.kp),
    welcome: num(body.welcome),
    stale: body.stale,
    staleInvites: num(body.stale_invites),
    ghosts: num(body.ghosts),
  };
  return {
    ...base,
    kind: 'chat',
    room: head.room,
    peer: head.peer,
    side: dashNull(head.side),
    role: dashNull(head.role),
    clockS,
    signer: dashNull(head.signer),
    relays: dashNull(head.relays),
    trigger: head.trigger ?? null,
    other: dashNull(body.other),
    fields,
    text,
    warn: base.level ? base.level === 'WARN' : chatWarns(clockS, head, fields),
  };
}

function parseAudio(base, msg) {
  const f = fieldsOf(msg);
  if (!f.room || !f.peer || f.t === undefined) return null;
  return {
    ...base,
    kind: 'audio',
    room: f.room,
    peer: f.peer,
    side: dashNull(f.side),
    role: dashNull(f.role),
    other: dashNull(f.other),
    rttMs: num(f.rtt),
    lossPct: num(f.loss),
    share: f.share === 'on',
  };
}

function presence(base, msg, extra, kind) {
  const f = { ...fieldsOf(msg), ...extra };
  if (!f.peer_id || !f.room_id) return null;
  const e = { ...base, kind, room: f.room_id, peer: shortId(f.peer_id) };
  if (kind === 'join') e.name = f.display_name ?? null;
  if (kind === 'registered') e.isAdmin = f.is_admin === 'true';
  return e;
}

/** One event, or null for a line the monitor does not use. */
export function parseLine(raw) {
  // A backend run straight from a terminal colours its log lines; the codes split timestamps and fields.
  const line = String(raw).replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!line) return null;
  const parts = split(line);
  if (!parts) return null;
  const { at, level, msg, extra } = parts;
  const base = { at, level };
  if (msg.includes('[conn] ')) return parseConn(base, msg);
  if (msg.includes('[chat] ')) return parseChat(base, msg);
  // EVENT and SUMMARY lines describe one person, not a link.
  if (/\[audio-health\] t=/.test(msg)) return parseAudio(base, msg);
  if (msg.includes('[presence] register session request')) return presence(base, msg, extra, 'join');
  if (msg.includes('[presence] session registered')) return presence(base, msg, extra, 'registered');
  if (msg.includes('[presence] session unregistered')) return presence(base, msg, extra, 'leave');
  const clock = /approaching time limit|time limit reached/.exec(msg);
  if (clock) {
    const room = { ...fieldsOf(msg), ...extra }.room_id;
    if (!room) return null;
    return { ...base, kind: 'clock', room, state: clock[0].startsWith('approaching') ? 'approaching' : 'reached' };
  }
  return null;
}
