// Draws a live call in 3D or 2D: who is in it, how each pair connects by video and chat, and why.
// If it breaks, the page stays on "Waiting for call lines", lines never change, a stuck chat looks
// open, or Export saves nothing. This runs when the user opens the call monitor page and picks a call.

import { exportText, exportJson, fileName } from '/export.mjs';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const PALETTE = [0x2f62c4, 0x169fb3, 0x36a25f, 0xf0b63a, 0x8b5bc9, 0xe07aae, 0xd4622a, 0x5b6673];
const css = (c) => '#' + c.toString(16).padStart(6, '0');

const PLAIN = { lan: 'same network', stun: 'direct', relay: 'through the relay', connecting: 'still connecting', failed: 'not connected', unknown: 'not reported yet' };
const SHORT = { lan: 'LAN', stun: 'STUN', relay: 'RELAY', connecting: 'CONNECTING', failed: 'FAILED', unknown: '—' };
const QWORD = { good: 'Good', warn: 'Weak', bad: 'No connection', idle: 'Connecting' };
const RANK = { bad: 0, warn: 1, idle: 2, good: 3 };
// Plain readings of the verdicts in docs/video/audio-health-logs.md.
const VERDICT_TEXT = {
  'connected-lan': 'Direct on the local network.',
  'connected-stun': 'Direct across networks, found through STUN.',
  'connected-hairpinned': 'Same network, but routed out and back.',
  'connected-relay': 'Relayed through our TURN server.',
  connecting: 'Still negotiating.',
  'no-remote-candidates': 'The other side sent no addresses at all: a signaling problem, not the network.',
  'mdns-blocked': 'Only hidden local addresses, which this network will not resolve.',
  'no-stun-reflexive': 'Neither side got a public address: UDP blocked or STUN unreachable.',
  'symmetric-nat-or-hairpin': 'Both had public addresses and still could not pair, with no relay.',
  'relay-never-allocated': 'A relay was offered but no relay address ever came.',
  'relay-allocated-still-failed': 'The relay worked and the link still failed.',
  unknown: 'The address counts match no known pattern.',
};
const CONNECTED_AS = { 'connected-lan': 'same network', 'connected-stun': 'direct', 'connected-hairpinned': 'same network, routed out and back', 'connected-relay': 'through the relay' };
/** "connected, direct" or "failed (relay-never-allocated)": the verdict only where it adds something. */
function stateWords(state, verdict) {
  if (state === 'connected') return CONNECTED_AS[verdict] ? `connected, ${CONNECTED_AS[verdict]}` : 'connected';
  return `${state ?? '?'}${verdict && verdict !== '-' && verdict !== state ? ` (${verdict})` : ''}`;
}
// Thresholds where calls start to sound bad; above them a working link shows as Weak.
const WEAK_LOSS_PCT = 3;
const WEAK_RTT_MS = 400;

// How long a chat line may sit short of open before it reads as stuck, and how far a clock may drift
// before it is flagged. An invite older than 180 s is thrown away as stale (mlsChatSocket.ts).
const STUCK_S = 60;
const SKEW_S = 60;
const CHAT_STAGE = {
  engine: 'starting chat', relays: 'reaching the chat relays', 'publishing-key-package': 'publishing its key',
  'awaiting-invite': 'waiting for an invite', 'fetching-peer-key-package': 'fetching their key', 'creating-group': 'creating the chat',
  'sending-welcome': 'sending the invite', confirming: 'waiting for them to confirm', open: 'open', failed: 'failed',
};
const CWORD = { open: 'Open', wait: 'Connecting', stuck: 'Stuck', unknown: 'Not reported' };
const CTONE = { open: 'good', wait: 'idle', stuck: 'bad', unknown: 'idle' };
let diagSrc = 'all';
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const dur = (s) => (s >= 60 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}` : `${s} s`);
const clockWords = (s) => `${Math.abs(s) >= 60 ? Math.round(Math.abs(s) / 60) + ' min' : Math.abs(s) + ' s'} ${s < 0 ? 'slow' : 'fast'}`;
const skewOf = (peer) => personOf(peer)?.clockS ?? 0;
/** `-` and a missing value mean the browser has not said, which is not a fault. */
const badState = (v) => !!v && v !== 'ok' && v !== '-';
const skewed = (peer) => Math.abs(skewOf(peer)) >= SKEW_S;
const chatOf = (from, to) => call?.chat?.find((c) => c.from === from && c.to === to);
/** Chat needs both ends open; either end short of open for a minute reads as stuck. */
function chatPair(a, b) {
  const ab = chatOf(a, b);
  const ba = chatOf(b, a);
  const r = [ab, ba].filter(Boolean);
  if (!r.length) return { cs: 'unknown', ab, ba };
  if (r.length === 2 && r.every((x) => x.stage === 'open')) return { cs: 'open', ab, ba };
  const late = r.filter((x) => x.stage === 'failed' || (x.stage !== 'open' && x.forS >= STUCK_S));
  if (late.length) return { cs: 'stuck', ab, ba, late };
  return { cs: 'wait', ab, ba };
}
/** The most likely reason a pair's chat is stuck, from what each browser reports about itself. */
function causeOf(a, b) {
  const sk = [a, b].find(skewed);
  if (sk) return { peer: sk, short: `${nameOf(sk)}'s clock is ${clockWords(skewOf(sk))}`, long: `${nameOf(sk)}'s clock is ${clockWords(skewOf(sk))}. An invite stamped more than 3 minutes off is thrown away as stale, so this is the likely cause: set that device's clock to automatic.` };
  const rl = [a, b].find((p) => badState(personOf(p)?.relays));
  if (rl) return { peer: rl, short: `${nameOf(rl)} cannot reach the chat relays`, long: `${nameOf(rl)}'s browser cannot reach the chat relays: their network probably blocks them. Video still works because it goes through our own servers.` };
  const sg = [a, b].find((p) => badState(personOf(p)?.signer));
  if (sg) {
    const state = personOf(sg).signer;
    if (state === 'mismatch') {
      return { peer: sg, short: `${nameOf(sg)}'s saved chat key belongs to another account`, long: `${nameOf(sg)}'s browser holds a chat key for a different account than the one signed into this call. Signing out and signing back in with their key fixes it.` };
    }
    const how = state === 'missing' ? 'it has nothing to sign with, such as a missing Nostr extension' : 'the signing prompt was refused or closed';
    return { peer: sg, short: `${nameOf(sg)}'s chat key is not signed`, long: `${nameOf(sg)}'s browser has no signed chat key: ${how}. Nobody can start a chat with them until that is fixed.` };
  }
  return null;
}
/** Warnings about one person's own browser, for cards and name tags. */
function personWarns(peer) {
  const p = personOf(peer);
  const out = [];
  if (skewed(peer)) out.push(`Clock ${clockWords(skewOf(peer))}`);
  if (p && badState(p.relays)) out.push('Cannot reach chat relays');
  if (p && badState(p.signer)) {
    out.push(p.signer === 'mismatch' ? 'Chat key mismatch' : p.signer === 'missing' ? 'No chat signer' : 'Chat signing refused');
  }
  return out;
}
const TAG_WORD = { 'Cannot reach chat relays': 'relays blocked', 'Chat signing refused': 'signing refused', 'No chat signer': 'no signer', 'Chat key mismatch': 'key mismatch' };
/** The side worth naming first: the one waiting for something that never came. */
const stuckSide = (c) => (c.late ?? []).slice().sort((x, y) => (x.stage === 'awaiting-invite' ? -1 : 0) - (y.stage === 'awaiting-invite' ? -1 : 0))[0];
function chatShort(c, a, b) {
  if (c.cs !== 'stuck') return CWORD[c.cs];
  const x = stuckSide(c);
  const cause = causeOf(a, b);
  return cause ? `${cause.short} · stuck ${dur(x.forS)}` : `${nameOf(x.from)} ${CHAT_STAGE[x.stage]} for ${dur(x.forS)}`;
}
function chatWhy(a, b, c) {
  if (c.cs === 'open') return 'Both browsers have an open encrypted chat line with each other.';
  if (c.cs === 'unknown') return 'Neither browser has reported a chat line for this pair yet.';
  if (c.cs === 'wait') return 'Still setting up. A chat line normally opens within a few seconds of both people joining.';
  const x = stuckSide(c);
  let t = `${nameOf(x.from)}'s browser is ${CHAT_STAGE[x.stage]} for ${dur(x.forS)}.`;
  const cause = causeOf(a, b);
  return cause ? `${t} ${cause.long}` : t;
}
// Each browser's own look, painted on its ball in 3D and as a small badge in 2D.
const BROWSERS = {
  chrome: 'Chrome', 'chrome-ios': 'Chrome (iOS)', firefox: 'Firefox', 'firefox-ios': 'Firefox (iOS)', safari: 'Safari',
  edge: 'Edge', 'edge-ios': 'Edge (iOS)', samsung: 'Samsung Internet', opera: 'Opera', facebook: 'Facebook in-app',
  instagram: 'Instagram in-app', line: 'LINE in-app', 'google-app': 'Google app', 'ios-webview': 'iOS web view', other: 'Other browser',
};
const FAMILY = { 'chrome-ios': 'chrome', 'firefox-ios': 'firefox', 'edge-ios': 'edge', 'ios-webview': 'other' };
const familyOf = (name) => FAMILY[name] ?? (BROWSERS[name] ? name : 'other');
const LOGO_BG = { chrome: '#ffffff', firefox: '#ffffff', safari: '#ffffff', edge: '#ffffff', samsung: '#ffffff', opera: '#ffffff', facebook: '#1877f2', instagram: '#ffffff', line: '#06c755', 'google-app': '#ffffff', other: '#eef0f3' };
function drawLogo(g, fam, cx, cy, r) {
  const disc = (rr, fill, x = cx, y = cy) => { g.beginPath(); g.arc(x, y, rr, 0, Math.PI * 2); g.fillStyle = fill; g.fill(); };
  const lin = (x0, y0, x1, y1, stops) => { const gr = g.createLinearGradient(x0, y0, x1, y1); stops.forEach(([o, c]) => gr.addColorStop(o, c)); return gr; };
  g.save();
  switch (fam) {
    case 'chrome': {
      const seg = [['#db4437', -150], ['#f4b400', -30], ['#0f9d58', 90]];
      for (const [c, a0] of seg) {
        g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, r, (a0 * Math.PI) / 180, ((a0 + 120) * Math.PI) / 180); g.closePath(); g.fillStyle = c; g.fill();
      }
      disc(r * 0.5, '#ffffff');
      disc(r * 0.4, '#4285f4');
      break;
    }
    case 'firefox': {
      disc(r * 0.9, lin(cx, cy - r, cx, cy + r, [[0, '#9059ff'], [1, '#592acb']]));
      g.lineCap = 'round';
      g.lineWidth = r * 0.42;
      g.strokeStyle = lin(cx - r, cy - r, cx + r, cy + r, [[0, '#fff44f'], [0.45, '#ff9640'], [1, '#ff3750']]);
      g.beginPath(); g.arc(cx, cy, r * 0.74, -0.15 * Math.PI, 1.25 * Math.PI); g.stroke();
      g.lineWidth = r * 0.3;
      g.beginPath(); g.arc(cx + r * 0.25, cy - r * 0.55, r * 0.38, 0.9 * Math.PI, 1.6 * Math.PI); g.stroke();
      break;
    }
    case 'safari': {
      disc(r, '#e9edf2');
      disc(r * 0.88, lin(cx, cy - r, cx, cy + r, [[0, '#1ac8fc'], [1, '#1a6fe8']]));
      g.strokeStyle = 'rgba(255,255,255,.9)';
      for (let k = 0; k < 36; k++) {
        const a = (k / 36) * Math.PI * 2;
        const l = k % 3 ? 0.08 : 0.15;
        g.lineWidth = r * (k % 3 ? 0.02 : 0.035);
        g.beginPath(); g.moveTo(cx + Math.cos(a) * r * 0.82, cy + Math.sin(a) * r * 0.82); g.lineTo(cx + Math.cos(a) * r * (0.82 - l), cy + Math.sin(a) * r * (0.82 - l)); g.stroke();
      }
      g.translate(cx, cy); g.rotate(Math.PI / 4);
      g.beginPath(); g.moveTo(0, -r * 0.62); g.lineTo(r * 0.11, 0); g.lineTo(-r * 0.11, 0); g.closePath(); g.fillStyle = '#ff3b30'; g.fill();
      g.beginPath(); g.moveTo(0, r * 0.62); g.lineTo(r * 0.11, 0); g.lineTo(-r * 0.11, 0); g.closePath(); g.fillStyle = '#ffffff'; g.fill();
      break;
    }
    case 'edge': {
      disc(r, lin(cx - r, cy + r, cx + r, cy - r, [[0, '#0c59a4'], [0.5, '#1b9de2'], [1, '#54d16e']]));
      disc(r * 0.5, '#ffffff', cx + r * 0.12, cy + r * 0.12);
      disc(r * 0.42, lin(cx, cy, cx + r, cy + r, [[0, '#1b9de2'], [1, '#0c59a4']]), cx + r * 0.12, cy + r * 0.12);
      g.beginPath(); g.rect(cx - r, cy + r * 0.12, r * 1.24, r); g.clip();
      disc(r * 0.5, '#0c59a4', cx + r * 0.12, cy + r * 0.12);
      break;
    }
    case 'samsung': {
      disc(r * 0.82, lin(cx, cy - r, cx, cy + r, [[0, '#8a6cff'], [1, '#5b3fd6']]));
      g.lineWidth = r * 0.1; g.strokeStyle = '#ffffff';
      g.beginPath(); g.ellipse(cx, cy, r * 1.0, r * 0.32, -0.45, 0, Math.PI * 2); g.stroke();
      disc(r * 0.14, '#ffffff', cx + r * 0.55, cy - r * 0.55);
      break;
    }
    case 'opera': {
      disc(r, lin(cx, cy - r, cx, cy + r, [[0, '#ff1b2d'], [1, '#a70014']]));
      g.beginPath(); g.ellipse(cx, cy, r * 0.42, r * 0.7, 0, 0, Math.PI * 2); g.fillStyle = LOGO_BG.opera; g.fill();
      break;
    }
    case 'facebook': {
      disc(r, '#1877f2');
      g.fillStyle = '#ffffff'; g.font = `bold ${r * 1.5}px Helvetica, Arial, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('f', cx + r * 0.08, cy + r * 0.12);
      break;
    }
    case 'instagram': {
      disc(r, lin(cx - r, cy + r, cx + r, cy - r, [[0, '#feda75'], [0.3, '#fa7e1e'], [0.6, '#d62976'], [0.85, '#962fbf'], [1, '#4f5bd5']]));
      g.strokeStyle = '#ffffff'; g.lineWidth = r * 0.12;
      const q = r * 0.55;
      g.beginPath(); g.roundRect(cx - q, cy - q, q * 2, q * 2, q * 0.5); g.stroke();
      g.beginPath(); g.arc(cx, cy, q * 0.48, 0, Math.PI * 2); g.stroke();
      disc(r * 0.07, '#ffffff', cx + q * 0.58, cy - q * 0.58);
      break;
    }
    case 'line': {
      disc(r, '#06c755');
      g.fillStyle = '#ffffff';
      g.beginPath(); g.ellipse(cx, cy - r * 0.05, r * 0.7, r * 0.55, 0, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.moveTo(cx - r * 0.1, cy + r * 0.4); g.lineTo(cx - r * 0.32, cy + r * 0.68); g.lineTo(cx + r * 0.15, cy + r * 0.45); g.fill();
      g.fillStyle = '#06c755'; g.font = `bold ${r * 0.36}px Helvetica, Arial, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('LINE', cx, cy - r * 0.04);
      break;
    }
    case 'google-app': {
      g.lineWidth = r * 0.34;
      [['#ea4335', -0.75, -0.25], ['#fbbc05', 0.75, 1.25], ['#34a853', 0.25, 0.75], ['#4285f4', -0.25, 0.08]].forEach(([c, a0, a1]) => {
        g.strokeStyle = c; g.beginPath(); g.arc(cx, cy, r * 0.62, a0 * Math.PI, a1 * Math.PI); g.stroke();
      });
      g.fillStyle = '#4285f4'; g.fillRect(cx, cy - r * 0.17, r * 0.79, r * 0.34);
      break;
    }
    default: {
      disc(r * 0.85, '#8a929c');
      g.strokeStyle = '#eef0f3'; g.lineWidth = r * 0.07;
      g.beginPath(); g.ellipse(cx, cy, r * 0.35, r * 0.85, 0, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.moveTo(cx - r * 0.85, cy); g.lineTo(cx + r * 0.85, cy); g.stroke();
    }
  }
  g.restore();
}
const badgeCache = new Map();
/** A small round badge of the browser's own design, as an image URL for the 2D views. */
function badgeUrl(fam) {
  if (!badgeCache.has(fam)) {
    const c = document.createElement('canvas');
    c.width = c.height = 48;
    const g = c.getContext('2d');
    g.beginPath(); g.arc(24, 24, 23, 0, Math.PI * 2); g.fillStyle = LOGO_BG[fam]; g.fill();
    drawLogo(g, fam, 24, 24, 20);
    badgeCache.set(fam, c.toDataURL());
  }
  return badgeCache.get(fam);
}
function browserOf(p) {
  const [name, major] = String(p?.browser ?? 'other/').split('/');
  return { label: `${BROWSERS[name] ?? BROWSERS.other}${major && major !== '-' ? ' ' + major : ''}`, fam: familyOf(name) };
}
const DEVICE_WORD = { phone: 'Phone', tablet: 'Tablet', desktop: 'Desktop' };
const DEV_ICON = {
  desktop: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" style="vertical-align:-2px"><path d="M4 5h16v10H4zM2 19h20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  phone: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" style="vertical-align:-2px"><rect x="7" y="2.5" width="10" height="19" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M11 18h2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  tablet: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" style="vertical-align:-2px"><rect x="4" y="2.5" width="16" height="19" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M11 18h2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};
/** "Chrome 131 · Desktop" with a browser-colour dot and a device icon, for cards and the Person tab. */
function kitHtml(p) {
  const b = browserOf(p);
  const dev = p?.device;
  return `<img class="blogo" src="${badgeUrl(b.fam)}" alt="">${esc(b.label)}${dev ? ` · ${DEV_ICON[dev] ?? ''} ${esc(DEVICE_WORD[dev] ?? dev)}` : ''}`;
}
let showVideo = true;
let showChat = true;
let lineKind = 'video';
let snap = { input: 'live', calls: [] };
let call = null;
let selected = null;
let online = false;
let view = '3d';
let diagLevel = 'all';
let diagScope = null;
let focusPeer = null;
let linePair = null;
const openLines = new Set();

const present = () => (call ? call.people.filter((p) => !p.leftAt) : []);
const personOf = (peer) => call?.people.find((p) => p.peer === peer);
const nameOf = (peer) => personOf(peer)?.name || peer;
const pairKey = (a, b) => [a, b].sort().join('|');
const linkOf = (from, to) => call?.links.find((l) => l.from === from && l.to === to);
function colorOf(peer) {
  const order = (call?.people ?? []).map((p) => p.peer);
  const i = order.indexOf(peer);
  return PALETTE[(i < 0 ? 0 : i) % PALETTE.length];
}
const maxOf = (...v) => {
  const n = v.filter((x) => typeof x === 'number');
  return n.length ? Math.max(...n) : null;
};

/** One answer per pair from its two reports: the worse side wins, since media needs both. */
function pairState(a, b) {
  const ab = linkOf(a, b);
  const ba = linkOf(b, a);
  const reported = [ab, ba].filter(Boolean);
  const rtt = maxOf(ab?.rttMs, ba?.rttMs);
  const loss = maxOf(ab?.lossPct, ba?.lossPct);
  if (!reported.length) return { kind: 'unknown', tone: 'idle', ab, ba, rtt, loss, proto: null };
  const kinds = reported.map((l) => l.kind);
  if (kinds.includes('failed')) return { kind: 'failed', tone: 'bad', ab, ba, rtt, loss, proto: null };
  const up = reported.filter((l) => ['lan', 'stun', 'relay'].includes(l.kind));
  if (up.length < reported.length) return { kind: 'connecting', tone: 'idle', ab, ba, rtt, loss, proto: null };
  const best = up.find((l) => l.kind === 'relay') ?? up[0];
  const weak = (loss ?? 0) >= WEAK_LOSS_PCT || (rtt ?? 0) >= WEAK_RTT_MS;
  return { kind: best.kind, tone: weak ? 'warn' : 'good', ab, ba, rtt, loss, proto: up.map((l) => l.proto).find(Boolean) ?? null };
}
function pairs() {
  const ids = present().map((p) => p.peer);
  const out = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) out.push({ k: pairKey(ids[i], ids[j]), a: ids[i], b: ids[j], ...pairState(ids[i], ids[j]) });
  return out;
}
const pathLabel = (s) => (s.kind === 'relay' && s.proto ? `RELAY · ${s.proto.toUpperCase()}` : SHORT[s.kind]);
const ms = (v) => (typeof v === 'number' ? `${Math.round(v)} ms` : '—');
const pct = (v) => (typeof v === 'number' ? `${v}%` : '—');
function clockOf(at) {
  if (!at) return '—';
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString([], { hour12: false });
}
// side is only whether they own the room; a second lawyer or a guest shows their own role too.
const sideWord = (p) => {
  const side = p?.side ?? 'unknown role';
  return p?.role && p.role !== p.side ? `${side} (${p.role} account)` : side;
};

function sortedCalls() {
  return snap.calls.slice().sort((x, y) => {
    if (!!x.endedAt !== !!y.endedAt) return x.endedAt ? 1 : -1;
    return (y.people.filter((p) => !p.leftAt).length - x.people.filter((p) => !p.leftAt).length) || String(y.startedAt).localeCompare(String(x.startedAt));
  });
}
function renderPicker() {
  const sel = $('callPick');
  const calls = sortedCalls();
  sel.disabled = !calls.length;
  if (!calls.length) {
    sel.innerHTML = '<option>No calls yet</option>';
    return;
  }
  if (!calls.some((c) => c.room === selected)) selected = calls[0].room;
  sel.innerHTML = calls.map((c) => {
    const n = c.people.filter((p) => !p.leftAt).length;
    const label = `Room ${c.room} · ${n} ${n === 1 ? 'person' : 'people'}${c.openWarnings ? ` · ${c.openWarnings} not connected` : ''}${c.chatStuck ? ` · ${c.chatStuck} chat stuck` : ''}${c.endedAt ? ' · ended' : ''}`;
    return `<option value="${esc(c.room)}"${c.room === selected ? ' selected' : ''}>${esc(label)}</option>`;
  }).join('');
}
$('callPick').onchange = (e) => {
  selected = e.target.value;
  focusPeer = linePair = diagScope = null;
  openLines.clear();
  render();
};

function renderHeader() {
  const chip = $('chip');
  const [cls, text] = !online ? ['down', 'Disconnected'] : snap.input === 'ended' ? ['ended', 'Input ended'] : ['live', 'Live'];
  chip.className = 'chip ' + cls;
  $('chipText').textContent = text;
  if (!call) {
    $('summary').textContent = online ? 'Waiting for call lines…' : 'Lost the monitor; retrying…';
    return;
  }
  const n = present().length;
  const c = { lan: 0, stun: 0, relay: 0 };
  for (const p of pairs()) if (p.kind in c) c[p.kind]++;
  $('summary').innerHTML = `Room ${esc(call.room)} · ${n} ${n === 1 ? 'person' : 'people'}` +
    ` · <span class="kinds"><span class="kind lan">LAN ${c.lan}</span><span class="kind stun">STUN ${c.stun}</span><span class="kind relay">RELAY ${c.relay}</span>` +
    (() => {
      const cp = pairs().map((p) => chatPair(p.a, p.b).cs);
      return `<span class="kind ${cp.includes('stuck') ? 'failed' : 'connecting'}">CHAT ${cp.filter((x) => x === 'open').length}/${cp.length}</span>`;
    })() + '</span>' +
    (call.endedAt ? ` · ended ${esc(clockOf(call.endedAt))}` : '');
}
setInterval(() => {
  const el = $('clock');
  if (!call?.startedAt) {
    el.textContent = '--:--';
    return;
  }
  // A replayed log has no "now": its clock stops at the last line it holds.
  const last = [...call.lines, ...call.activity].map((x) => x.at).filter(Boolean).sort().at(-1);
  const end = new Date(call.endedAt ?? (snap.input === 'ended' && last ? last : Date.now()));
  const s = Math.max(0, Math.floor((end - new Date(call.startedAt)) / 1000));
  el.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}, 1000);

const ICON = {
  good: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="#5b6673" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#d99a00"/><path d="M12 7v6M12 16.5v.5" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>',
  bad: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#c02f2f"/><path d="M8.5 8.5l7 7M15.5 8.5l-7 7" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>',
  idle: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="#8a929c" stroke-width="2" stroke-dasharray="3 3"/></svg>',
};
const BUBBLE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z" fill="currentColor" fill-opacity=".18" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
const CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true" width="12" height="12" style="vertical-align:-1px"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
const who = (peer) => `<i style="background:${css(colorOf(peer))}"></i>${esc(nameOf(peer))}`;

function renderFlat() {
  const ps = pairs();
  const ids = present().map((p) => p.peer);
  const down = ps.filter((p) => p.tone === 'bad');
  const weak = ps.filter((p) => p.tone === 'warn');
  const waiting = ps.filter((p) => p.tone === 'idle');
  const nm = (p) => `${esc(nameOf(p.a))} and ${esc(nameOf(p.b))}`;
  let v;
  let cls;
  if (!ids.length) [cls, v] = ['idle', call?.endedAt ? 'This call has ended' : 'No one in the call'];
  else if (ids.length === 1) [cls, v] = ['idle', `${esc(nameOf(ids[0]))} is alone in the call`];
  else if (down.length) [cls, v] = ['bad', `${down.length} ${down.length === 1 ? 'connection is' : 'connections are'} down<small>${down.map(nm).join(', ')} cannot hear or see each other</small>`];
  else if (weak.length) [cls, v] = ['warn', `Everyone is connected, ${weak.length} weakly<small>${weak.map(nm).join(', ')}: may hear choppy sound or see frozen video</small>`];
  else if (waiting.length) [cls, v] = ['idle', `Connecting…<small>${ps.length - waiting.length} of ${ps.length} connections ready</small>`];
  else [cls, v] = ['good', `All ${ids.length} people can hear and see each other`];
  $('fVerdict').innerHTML = ICON[cls] + `<div>${v}</div>`;

  $('fPeople').innerHTML = ids.map((id) => {
    const mine = ps.filter((p) => p.a === id || p.b === id);
    const worst = mine.length ? mine.map((p) => p.tone).sort((x, y) => RANK[x] - RANK[y])[0] : 'idle';
    const ok = mine.filter((p) => p.tone === 'good' || p.tone === 'warn').length;
    const p = personOf(id);
    return `<div class="pcard"><div class="who">${who(id).replace('</i>', '</i><span class="nm">') + '</span>'}</div>` +
      `<div class="sub">${esc(sideWord(p))}${p.sharing ? ' · sharing screen' : ''}</div><div class="sub kit">${kitHtml(p)}</div>` +
      `<div class="q ${worst}">${mine.length ? QWORD[worst] : 'Alone in the call'}</div>` +
      `<div class="blocks">${mine.map((x) => `<b class="${x.tone}" title="${esc(nameOf(x.a === id ? x.b : x.a))}: ${QWORD[x.tone]}"></b>`).join('')}</div>` +
      `<div class="reach">Reaches ${ok} of ${mine.length}</div></div>`;
  }).join('');

  const sorted = ps.slice().sort((x, y) => RANK[x.tone] - RANK[y.tone]);
  $('fConns').innerHTML = sorted.map((p) => `<li><button type="button" data-k="${esc(p.k)}">${ICON[p.tone]}` +
    `<span><span class="pair">${who(p.a)} ↔ ${who(p.b)}</span> <b class="${p.tone}">${QWORD[p.tone]}</b> · <span class="how">${PLAIN[p.kind]} <span class="kind ${p.kind}">${esc(pathLabel(p))}</span></span></span>` +
    `<span class="ms">${p.rtt !== null ? ms(p.rtt) : ''}</span></button></li>`).join('') || '<li class="note">No pairs yet.</li>';

  $('fRows').innerHTML = ps.map((p) => `<tr tabindex="0" data-k="${esc(p.k)}"><td>${esc(nameOf(p.a))} ↔ ${esc(nameOf(p.b))}</td>` +
    `<td><span class="kind ${p.kind}">${esc(pathLabel(p))}</span></td>` +
    `<td class="m">${esc(p.ab?.verdict ?? '—')} / ${esc(p.ba?.verdict ?? '—')}</td><td class="r m">${ms(p.rtt)}</td><td class="r m">${pct(p.loss)}</td></tr>`).join('') ||
    '<tr><td colspan="5" class="idle">No pairs yet.</td></tr>';
}
const CQ = { good: 'Good', bad: 'Stuck', idle: 'Connecting' };
function renderChatFlat() {
  const ps = pairs().map((p) => ({ ...p, c: chatPair(p.a, p.b) }));
  const ids = present().map((p) => p.peer);
  const tone = (p) => CTONE[p.c.cs];
  const nm = (p) => `${esc(nameOf(p.a))} and ${esc(nameOf(p.b))}`;
  const stuck = ps.filter((p) => p.c.cs === 'stuck');
  const open = ps.filter((p) => p.c.cs === 'open');
  let v;
  let cls;
  if (!ids.length) [cls, v] = ['idle', 'No one in the call'];
  else if (ids.length === 1) [cls, v] = ['idle', `${esc(nameOf(ids[0]))} is alone in the call`];
  else if (stuck.length) {
    const causes = [...new Set(stuck.map((p) => causeOf(p.a, p.b)?.short).filter(Boolean))];
    [cls, v] = ['bad', `${stuck.length} ${stuck.length === 1 ? 'chat is' : 'chats are'} stuck<small>${stuck.map(nm).join(', ')} cannot message each other${causes.length ? ` · ${causes.map(esc).join(', ')}` : ''}</small>`];
  } else if (open.length < ps.length) [cls, v] = ['idle', `Connecting…<small>${open.length} of ${ps.length} chats open</small>`];
  else [cls, v] = ['good', `All ${ids.length} people can message each other`];
  $('cVerdict').innerHTML = ICON[cls] + `<div>${v}</div>`;
  $('cPeople').innerHTML = ids.map((id) => {
    const mine = ps.filter((p) => p.a === id || p.b === id);
    const worst = mine.length ? mine.map(tone).sort((x, y) => RANK[x] - RANK[y])[0] : 'idle';
    const p = personOf(id);
    return `<div class="pcard"><div class="who">${who(id).replace('</i>', '</i><span class="nm">') + '</span>'}</div>` +
      `<div class="sub">${esc(sideWord(p))}</div><div class="sub kit">${kitHtml(p)}</div>` +
      `<div class="q ${worst}">${mine.length ? CQ[worst] : 'Alone in the call'}</div>` +
      `<div class="blocks">${mine.map((x) => `<b class="${tone(x)}" title="${esc(nameOf(x.a === id ? x.b : x.a))}: ${CWORD[x.c.cs]}"></b>`).join('')}</div>` +
      `<div class="reach">Can message ${mine.filter((x) => x.c.cs === 'open').length} of ${mine.length}</div>` +
      personWarns(id).map((w) => `<div class="clkw">${esc(w)}</div>`).join('') + '</div>';
  }).join('');
  const detail = (p) => {
    if (p.c.cs === 'open') return 'encrypted line open';
    if (p.c.cs === 'stuck') return chatShort(p.c, p.a, p.b);
    const x = [p.c.ab, p.c.ba].find((r) => r && r.stage !== 'open');
    return x ? `${nameOf(x.from)} ${CHAT_STAGE[x.stage]}` : 'not reported yet';
  };
  $('cConns').innerHTML = ps.slice().sort((x, y) => RANK[tone(x)] - RANK[tone(y)]).map((p) => `<li><button type="button" data-ck="${esc(p.k)}">${ICON[tone(p)]}` +
    `<span><span class="pair">${who(p.a)} ↔ ${who(p.b)}</span> <b class="${tone(p)}">${CWORD[p.c.cs]}</b> · <span class="how">${esc(detail(p))}</span></span><span class="ms"></span></button></li>`).join('') || '<li class="note">No pairs yet.</li>';
  const clk = (peer) => `${skewOf(peer) > 0 ? '+' : ''}${skewOf(peer)}s`;
  $('cRows').innerHTML = ps.map((p) => `<tr tabindex="0" data-ck="${esc(p.k)}"><td>${esc(nameOf(p.a))} ↔ ${esc(nameOf(p.b))}</td>` +
    `<td class="m">${esc(p.c.ab?.stage ?? '—')} / ${esc(p.c.ba?.stage ?? '—')}</td><td class="m">${p.c.cs === 'stuck' ? dur(maxOf(p.c.ab?.forS, p.c.ba?.forS)) : '—'}</td>` +
    `<td class="m">${esc([p.c.ab?.err, p.c.ba?.err].filter((x) => x && x !== '-').join(' / ') || '—')}</td><td class="m">${clk(p.a)} / ${clk(p.b)}</td></tr>`).join('') ||
    '<tr><td colspan="5" class="idle">No pairs yet.</td></tr>';
}
$('flatChat').addEventListener('click', (e) => {
  const t = e.target.closest('[data-ck]');
  if (t) showChatPair(t.dataset.ck);
});
$('flat').addEventListener('click', (e) => {
  const t = e.target.closest('[data-k]');
  if (t) showPair(t.dataset.k);
});
$('flat').addEventListener('keydown', (e) => {
  const t = e.target.closest('tr[data-k]');
  if (t && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    showPair(t.dataset.k);
  }
});

function showTab(name) {
  // Opening a person or a line must not land in a panel the user folded away.
  if (typeof setSideCollapsed === 'function' && document.body.classList.contains('sidecol')) setSideCollapsed(false);
  for (const t of ['activity', 'diag', 'key', 'person', 'pair']) {
    $('tab-' + t).setAttribute('aria-selected', String(t === name));
    $('pane-' + t).hidden = t !== name;
  }
}
for (const b of document.querySelectorAll('[role=tab]')) b.onclick = () => showTab(b.id.slice(4));
function setSideCollapsed(col) {
  document.body.classList.toggle('sidecol', col);
  const b = $('sideBtn');
  b.setAttribute('aria-expanded', String(!col));
  b.setAttribute('aria-label', col ? 'Show details' : 'Collapse details');
  b.title = col ? 'Show details' : 'Collapse details';
  b.querySelector('path').setAttribute('d', col ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6');
}
$('sideBtn').onclick = () => setSideCollapsed(!document.body.classList.contains('sidecol'));

function activityText(a) {
  switch (a.kind) {
    case 'joined': return [`${esc(nameOf(a.peer))} joined`, ''];
    case 'left': return [`${esc(nameOf(a.peer))} left`, ''];
    case 'share': return [`${esc(nameOf(a.peer))} ${a.state === 'on' ? 'started' : 'stopped'} sharing the screen`, ''];
    case 'clock': return [a.state === 'approaching' ? 'Session time limit is near' : 'Session time limit reached', a.state === 'reached' ? 'bad' : ''];
    case 'link': {
      const tone = a.state === 'connected' ? 'good' : ['failed', 'unseen', 'closed', 'disconnected'].includes(a.state) ? 'bad' : '';
      return [`${esc(nameOf(a.peer))} sees ${esc(nameOf(a.other))}: ${esc(stateWords(a.state, a.verdict))}`, tone];
    }
    case 'chat': return [`${esc(nameOf(a.peer))}'s chat with ${esc(nameOf(a.other))}: ${a.state === 'open' ? 'open' : 'stuck, ' + esc(CHAT_STAGE[a.stage] ?? a.stage)}`, a.state === 'open' ? 'good' : 'bad'];
    case 'clockoff': return [`${esc(nameOf(a.peer))}'s clock is ${clockWords(a.s)} from the server`, 'bad'];
    case 'clockok': return [`${esc(nameOf(a.peer))}'s clock now matches the server`, 'good'];
    case 'note': return [esc(a.text), a.tone ?? ''];
    default: return [esc(a.kind), ''];
  }
}
function renderActivity() {
  const CHATTY = ['chat', 'clockoff', 'clockok'];
  const items = (call?.activity ?? []).filter((a) => (showChat || !CHATTY.includes(a.kind)) && (showVideo || !['link', 'share'].includes(a.kind))).slice().reverse();
  $('feed').innerHTML = items.map((a) => {
    const [text, tone] = activityText(a);
    return `<li${tone ? ` class="${tone}"` : ''}><time>${esc(clockOf(a.at))}</time><span>${text}</span></li>`;
  }).join('') || '<li class="idle"><span></span><span>Nothing yet.</span></li>';
}

const lineField = (text, k) => (new RegExp(`(?:^|\\s)${k}=([^\\s|]+)`).exec(text) || [])[1];
function lineMatches(l) {
  if (diagLevel === 'warn' && !l.warn) return false;
  if (diagSrc !== 'all' && !l.text.startsWith(`[${diagSrc}]`)) return false;
  if (!diagScope) return true;
  const peer = lineField(l.text, 'peer');
  const other = lineField(l.text, 'other');
  const s = diagScope.split('|');
  return s.length === 2 ? s.includes(peer) && s.includes(other) && peer !== other : peer === s[0] || other === s[0];
}
const shownLines = () => (call?.lines ?? []).filter(lineMatches);
const lineKey = (l) => `${l.at}|${l.text}`;
function renderDiag() {
  const count = (call?.openWarnings ?? 0) + (call?.chatStuck ?? 0);
  const badge = $('diagCount');
  badge.textContent = count;
  badge.hidden = !count;
  badge.title = `${count} video link${count === 1 ? '' : 's'} or chat${count === 1 ? '' : 's'} not connected right now`;
  const scopeText = diagScope ? diagScope.split('|').map((p) => esc(nameOf(p))).join(' ↔ ') : '';
  $('diagScope').innerHTML = diagScope ? `Showing <b>${scopeText}</b> · <button type="button" class="linkbtn" id="diagClear">Show everyone</button>` : 'Everyone in the call';
  const clr = $('diagClear');
  if (clr) clr.onclick = () => {
    diagScope = null;
    renderDiag();
  };
  const rows = shownLines().slice().reverse();
  $('diagList').innerHTML = rows.map((l) => {
    const peer = lineField(l.text, 'peer');
    const other = lineField(l.text, 'other');
    const state = lineField(l.text, 'state');
    const verdict = lineField(l.text, 'verdict');
    const pair = lineField(l.text, 'pair');
    const isChat = l.text.startsWith('[chat]');
    let what;
    if (isChat) {
      const st = lineField(l.text, 'stage');
      const f = lineField(l.text, 'for');
      const err = lineField(l.text, 'err');
      const clk = lineField(l.text, 'clock');
      const sg = lineField(l.text, 'signer');
      const rl = lineField(l.text, 'relays');
      what = [`chat ${CHAT_STAGE[st] ?? st}${st !== 'open' && f ? ` for ${dur(parseInt(f, 10))}` : ''}`, err && err !== '-' ? err : null,
        clk && Math.abs(parseInt(clk, 10)) >= SKEW_S ? `clock ${clockWords(parseInt(clk, 10))}` : null, sg && sg !== 'ok' ? `signer ${sg}` : null, rl && rl !== 'ok' ? `relays ${rl}` : null].filter(Boolean).join(' · ');
    } else if (!other || other === '-') what = 'no one else in the room';
    else what = stateWords(state, verdict) + (state === 'connected' && pair && pair !== '-' ? ` · ${pair}` : '');
    return `<li${l.warn ? ' class="warn"' : ''}><details data-key="${esc(lineKey(l))}"${openLines.has(lineKey(l)) ? ' open' : ''}><summary><time>${esc(clockOf(l.at))}</time>` +
      `<span class="dwho"><span class="lvl ${l.warn ? 'w">WARN' : 'i">INFO'}</span>${isChat ? '<span class="lvl c">CHAT</span>' : ''}<b>${esc(nameOf(peer))}</b>${other && other !== '-' ? `${isChat ? ' chat with' : ' sees'} <b>${esc(nameOf(other))}</b>` : ''}</span>` +
      `<span class="dwhat">${esc(what)}</span></summary><code>${esc(l.text)}</code></details></li>`;
  }).join('') || `<li class="empty">${call?.lines.length ? 'No lines match.' : 'No lines yet.'}</li>`;
  const room = call?.room ?? '';
  $('expTxt').textContent = fileName(room, diagScope, diagLevel, 'txt');
  $('expJson').textContent = fileName(room, diagScope, diagLevel, 'json');
}
$('diagList').addEventListener('toggle', (e) => {
  const k = e.target.dataset?.key;
  if (!k) return;
  if (e.target.open) openLines.add(k);
  else openLines.delete(k);
}, true);
function setDiagSrc(v) {
  diagSrc = v;
  for (const x of document.querySelectorAll('[data-src]')) x.setAttribute('aria-pressed', String(x.dataset.src === v));
}
for (const b of document.querySelectorAll('[data-src]')) b.onclick = () => {
  setDiagSrc(b.dataset.src);
  renderDiag();
};
for (const b of document.querySelectorAll('[data-lvl]')) b.onclick = () => {
  diagLevel = b.dataset.lvl;
  for (const x of document.querySelectorAll('[data-lvl]')) x.setAttribute('aria-pressed', String(x === b));
  renderDiag();
};

const expBtn = $('expBtn');
const expMenu = $('expMenu');
function setExpOpen(v) {
  expMenu.hidden = !v;
  expBtn.setAttribute('aria-expanded', String(v));
}
expBtn.onclick = (e) => {
  e.stopPropagation();
  setExpOpen(expMenu.hidden);
};
document.addEventListener('click', (e) => {
  if (!expMenu.hidden && !e.target.closest('.exp')) setExpOpen(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !expMenu.hidden) {
    setExpOpen(false);
    expBtn.focus();
  }
});
for (const b of expMenu.querySelectorAll('[data-fmt]')) b.onclick = () => {
  if (!call) return;
  const fmt = b.dataset.fmt;
  const lines = shownLines();
  const text = fmt === 'json' ? exportJson(call.room, diagLevel, diagScope, lines, call) : exportText(lines);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: fmt === 'json' ? 'application/json' : 'text/plain' }));
  a.download = fileName(call.room, diagScope, diagLevel, fmt);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  setExpOpen(false);
};

function setFocus(peer, open = true) {
  focusPeer = peer && personOf(peer) ? peer : null;
  const tab = $('tab-person');
  if (!focusPeer) {
    tab.hidden = true;
    if (tab.getAttribute('aria-selected') === 'true') showTab('activity');
    return;
  }
  tab.hidden = false;
  tab.textContent = nameOf(focusPeer);
  renderPerson();
  if (open) showTab('person');
}
function renderPerson() {
  if (!focusPeer) return;
  const p = personOf(focusPeer);
  if (!p) return setFocus(null);
  $('dName').textContent = nameOf(focusPeer);
  $('dKit').innerHTML = kitHtml(p);
  $('dSub').textContent = [sideWord(p), p.browser, `id ${p.peer}`, p.leftAt ? `left ${clockOf(p.leftAt)}` : null, p.signaling && p.signaling !== 'open' ? `signaling ${p.signaling}` : null].filter(Boolean).join(' · ');
  $('dRows').innerHTML = present().filter((o) => o.peer !== focusPeer).map((o) => {
    const l = linkOf(focusPeer, o.peer);
    const kind = l?.kind ?? 'unknown';
    const tone = kind === 'failed' ? 'bad' : ['lan', 'stun', 'relay'].includes(kind) ? 'good' : 'idle';
    return `<tr><td><span class="pathdot" style="--c:${css(colorOf(o.peer))}"></span>${esc(nameOf(o.peer))}</td>` +
      `<td class="${tone}">${esc(l ? (kind === 'relay' && l.proto ? 'RELAY · ' + l.proto.toUpperCase() : SHORT[kind]) : 'not reported')}</td><td class="m">${ms(l?.rttMs)}</td><td class="m">${pct(l?.lossPct)}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="idle">No one else.</td></tr>';
  $('dChatRows').innerHTML = present().filter((o) => o.peer !== focusPeer).map((o) => {
    const c = chatPair(focusPeer, o.peer);
    const mine = chatOf(focusPeer, o.peer);
    return `<tr><td><span class="pathdot" style="--c:${css(colorOf(o.peer))}"></span>${esc(nameOf(o.peer))}</td><td><span class="cst ${c.cs}">${CWORD[c.cs]}</span></td><td class="m">${esc(mine?.stage ?? '—')}</td></tr>`;
  }).join('') || '<tr><td colspan="3" class="idle">No one else.</td></tr>';
  const w = personWarns(focusPeer);
  $('dWarn').hidden = !w.length;
  $('dWarn').textContent = w.join(' · ');
}
$('dClose').onclick = () => setFocus(null);
$('dLog').onclick = () => {
  if (!focusPeer) return;
  diagScope = focusPeer;
  renderDiag();
  showTab('diag');
};

const SIDE_FIELDS = ['state', 'ice', 'path', 'verdict', 'pair', 'cand', 'audio', 'video', 'vcodec', 'vdec', 'dials', 'offer'];
function showChatPair(k) {
  lineKind = 'chat';
  linePair = k;
  $('tab-pair').hidden = false;
  renderLine();
  showTab('pair');
}
function showPair(k) {
  lineKind = 'video';
  linePair = k;
  $('tab-pair').hidden = false;
  renderLine();
  showTab('pair');
}
function renderLine() {
  if (!linePair || !call) return;
  const [a, b] = linePair.split('|');
  $('cVideo').hidden = lineKind !== 'video';
  $('cChatSec').hidden = lineKind !== 'chat';
  $('tab-pair').textContent = lineKind === 'chat' ? 'Chat' : 'Line';
  if (lineKind === 'chat') return renderChatLine(a, b);
  const s = pairState(a, b);
  $('cName').textContent = `${nameOf(a)} ↔ ${nameOf(b)}`;
  $('cKind').innerHTML = `<span class="kind ${s.kind}">${esc(pathLabel(s))}</span>`;
  const verdict = [s.ab?.verdict, s.ba?.verdict].find((x) => x && x !== '-');
  $('cHow').textContent = verdict ? VERDICT_TEXT[verdict] ?? verdict : s.kind === 'unknown' ? 'Neither browser has reported this link yet.' : '';
  $('cA').textContent = `${nameOf(a)}'s line`;
  $('cB').textContent = `${nameOf(b)}'s line`;
  const cell = (l, k) => `<td${l && l.state !== 'connected' && (k === 'state' || k === 'verdict') ? ' class="w"' : ''}>${esc(l ? l[k] ?? '—' : '—')}</td>`;
  $('cConn').innerHTML = s.ab || s.ba
    ? [`<tr><th scope="row">at</th><td>${esc(clockOf(s.ab?.at))}</td><td>${esc(clockOf(s.ba?.at))}</td></tr>`,
      ...SIDE_FIELDS.map((k) => `<tr><th scope="row">${k}</th>${cell(s.ab, k)}${cell(s.ba, k)}</tr>`),
      `<tr><th scope="row">delay</th><td>${ms(s.ab?.rttMs)}</td><td>${ms(s.ba?.rttMs)}</td></tr>`,
      `<tr><th scope="row">loss</th><td>${pct(s.ab?.lossPct)}</td><td>${pct(s.ba?.lossPct)}</td></tr>`].join('')
    : '<tr><td colspan="3">No lines for this pair yet.</td></tr>';
}
function renderChatLine(a, b) {
  const c = chatPair(a, b);
  $('cName').textContent = `${nameOf(a)} ↔ ${nameOf(b)}`;
  $('cKind').innerHTML = `<span class="cst ${c.cs}">CHAT · ${CWORD[c.cs].toUpperCase()}</span>`;
  $('cChatHow').textContent = chatWhy(a, b, c);
  $('cChatHow').className = 'chatbox' + (c.cs === 'stuck' ? '' : ' okc');
  $('cCA').textContent = `${nameOf(a)}'s line`;
  $('cCB').textContent = `${nameOf(b)}'s line`;
  const CF = [['at', (x) => clockOf(x.at)], ['stage', (x) => x.stage], ['verdict', (x) => x.verdict], ['for', (x) => (x.stage === 'open' ? '-' : dur(x.forS))], ['err', (x) => x.err],
    ['kp', (x) => x.kp], ['welcome', (x) => x.welcome], ['stale', (x) => x.stale], ['stale invites', (x) => x.staleInvites ?? '—'], ['ghosts', (x) => x.ghosts]];
  const cc = (x, k, f) => `<td${x && x.stage !== 'open' && (k === 'stage' || k === 'for') ? ' class="w"' : ''}>${esc(x ? f(x) : '—')}</td>`;
  const own = (peer, k, bad) => `<td${bad ? ' class="w"' : ''}>${esc(k)}</td>`;
  const pa = personOf(a);
  const pb = personOf(b);
  $('cChat').innerHTML = c.ab || c.ba
    ? [...CF.map(([k, f]) => `<tr><th scope="row">${k}</th>${cc(c.ab, k, f)}${cc(c.ba, k, f)}</tr>`),
      `<tr><th scope="row">clock</th>${own(a, `${skewOf(a) > 0 ? '+' : ''}${skewOf(a)}s`, skewed(a))}${own(b, `${skewOf(b) > 0 ? '+' : ''}${skewOf(b)}s`, skewed(b))}</tr>`,
      `<tr><th scope="row">signer</th>${own(a, pa?.signer ?? '—', pa?.signer && pa.signer !== 'ok')}${own(b, pb?.signer ?? '—', pb?.signer && pb.signer !== 'ok')}</tr>`,
      `<tr><th scope="row">relays</th>${own(a, pa?.relays ?? '—', pa?.relays && pa.relays !== 'ok')}${own(b, pb?.relays ?? '—', pb?.relays && pb.relays !== 'ok')}</tr>`].join('')
    : '<tr><td colspan="3">No chat lines for this pair yet.</td></tr>';
}
$('cChatLog').onclick = () => {
  diagScope = linePair;
  setDiagSrc('chat');
  renderDiag();
  showTab('diag');
};
$('cClose').onclick = () => {
  linePair = null;
  $('tab-pair').hidden = true;
  showTab('activity');
};
$('cLog').onclick = () => {
  diagScope = linePair;
  renderDiag();
  showTab('diag');
};

const scenes = { video: makeScene('video', $('stageVideo'), $('tagsVideo')), chat: makeScene('chat', $('stageChat'), $('tagsChat')) };
const scene3d = scenes.video;
if (!scene3d) {
  const b = document.querySelector('[data-view="3d"]');
  b.disabled = true;
  b.title = window.THREE ? '3D needs WebGL, which this browser does not offer' : '3D could not load three.js from the CDN';
}

function setView(v) {
  view = v === '3d' && scene3d ? '3d' : '2d';
  document.body.classList.toggle('is2d', view === '2d');
  for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  render();
}
for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => setView(b.dataset.view);

function makeScene(mode, stage, tagsLayer) {
  const chatMode = mode === 'chat';
  const THREE = window.THREE;
  if (!THREE) return null;
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true });
  } catch {
    return null;
  }
  const V3 = THREE.Vector3;
  const GROUND = 0xebe9e5;
  const HZ = 2.6;
  const APP_POS = new V3(-17.5, 0, -9.6);
  const TURN_POS = new V3(0, 0, -9.6);
  const TURN_PORT = new V3(0, 4.3, -9.6);
  const SPEED = reduceMotion ? 2.4 : 5.2;
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  stage.appendChild(renderer.domElement);
  const canvas = renderer.domElement;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', chatMode ? 'Chat map' : 'Call map');

  const scene = new THREE.Scene();
  // Sky and distance fade match the white page, so neither map shows an edge on a tall screen.
  scene.background = new THREE.Color(0xffffff);
  scene.fog = new THREE.Fog(0xffffff, 80, 150);
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xcfc9bf, 0.85));
  const sun = new THREE.DirectionalLight(0xffffff, 0.75);
  sun.position.set(9, 20, 12);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -30, right: 30, top: 24, bottom: -24, near: 1, far: 90 });
  sun.shadow.bias = -0.0005;
  scene.add(sun);

  const mat = (c, o = {}) => new THREE.MeshStandardMaterial(Object.assign({ color: c, roughness: 0.6, metalness: 0 }, o));
  const mesh = (geo, m, cast = true) => {
    const x = new THREE.Mesh(geo, m);
    x.castShadow = cast;
    x.receiveShadow = true;
    return x;
  };

  const floor = mesh(new THREE.PlaneGeometry(160, 160), mat(GROUND, { roughness: 1 }), false);
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const netEdge = mesh(new THREE.BoxGeometry(36.4, 0.08, 7.4), mat(0xcdc8bf), false);
  netEdge.position.set(-2, 0.04, -9.8);
  scene.add(netEdge);
  const netSlab = mesh(new THREE.BoxGeometry(36, 0.1, 7), mat(0xf7f6f3), false);
  netSlab.position.set(-2, 0.06, -9.8);
  scene.add(netSlab);

  const app = new THREE.Group();
  app.position.copy(APP_POS);
  scene.add(app);
  const appBody = mesh(new THREE.BoxGeometry(1.7, 1.8, 1.1), mat(0xdfe6f0, { roughness: 0.4 }));
  appBody.position.y = 1.0;
  app.add(appBody);
  const appScreen = new THREE.Mesh(new THREE.PlaneGeometry(1.3, 0.75), new THREE.MeshStandardMaterial({ color: 0xcfe0fb, emissive: 0x5d8ee0, emissiveIntensity: 0.25 }));
  appScreen.position.set(0, 1.3, 0.56);
  app.add(appScreen);

  const globe = new THREE.Group();
  globe.position.set(12, 0, -9.6);
  scene.add(globe);
  const gStand = mesh(new THREE.CylinderGeometry(0.55, 0.75, 0.25, 32), mat(0xfafaf9));
  gStand.position.y = 0.2;
  globe.add(gStand);
  const gBall = new THREE.Group();
  gBall.position.y = 1.85;
  gBall.rotation.z = 0.41;
  globe.add(gBall);
  gBall.add(mesh(new THREE.SphereGeometry(1.0, 40, 28), mat(0x3a7be6, { roughness: 0.45 })));
  const gLine = mat(0xdce8fc, { roughness: 0.4 });
  for (let i = 0; i < 3; i++) {
    const m = mesh(new THREE.TorusGeometry(1.01, 0.025, 8, 64), gLine, false);
    m.rotation.y = (i * Math.PI) / 3;
    gBall.add(m);
  }

  const turn = new THREE.Group();
  turn.position.copy(TURN_POS);
  scene.add(turn);
  const tBase = mesh(new THREE.CylinderGeometry(0.95, 1.1, 0.35, 40), mat(0xfafaf9));
  tBase.position.y = 0.28;
  turn.add(tBase);
  const tCol = mesh(new THREE.CylinderGeometry(0.3, 0.45, 3.7, 32), mat(0xf2ead8));
  tCol.position.y = 2.2;
  turn.add(tCol);
  const tCoreMat = new THREE.MeshStandardMaterial({ color: 0xf2c55c, emissive: 0xd99a00, emissiveIntensity: 0.25, roughness: 0.35 });
  const tCore = mesh(new THREE.SphereGeometry(0.42, 32, 24), tCoreMat);
  tCore.position.y = 4.25;
  turn.add(tCore);
  const rings = [];
  for (let i = 0; i < 3; i++) {
    const r = mesh(new THREE.TorusGeometry(1.15 - i * 0.15, 0.04, 10, 64), mat(0xe0b24a, { roughness: 0.3 }));
    r.position.y = 1.4 + i * 0.95;
    r.rotation.x = Math.PI / 2;
    turn.add(r);
    rings.push(r);
  }

  const tags = [];
  function addTag(cls, html, posFn, anchor = 'bottom', dynamic = false) {
    const el = document.createElement('div');
    el.className = 'tag ' + cls;
    el.innerHTML = html;
    tagsLayer.appendChild(el);
    const t = { el, posFn, anchor, dynamic, show: () => true };
    tags.push(t);
    return t;
  }
  addTag('box', '<b>Internet</b>', () => new V3(12, 0.12, -8.6), 'top');
  addTag('box', '<b>App</b>', () => new V3(-17.5, 0.12, -8.9), 'top');
  const turnTag = addTag('box', '<b>Relay</b><small>0 pairs</small>', () => new V3(0, 5.05, -9.6));
  // The chat map has no call relay: chat travels through public relays, drawn as a cloud where the tower stands.
  const CLOUD_POS = new V3(0, 3.9, -9.6);
  const cloud = new THREE.Group();
  cloud.position.copy(CLOUD_POS);
  scene.add(cloud);
  const cloudMat = mat(0xffffff, { roughness: 0.9 });
  [[0, 0, 0, 0.9], [0.85, -0.15, 0.1, 0.7], [-0.85, -0.2, 0, 0.65], [0.35, 0.45, -0.1, 0.6], [-0.4, 0.35, 0.2, 0.55]].forEach(([x, y, z, r]) => {
    const b = mesh(new THREE.SphereGeometry(r, 24, 16), cloudMat);
    b.position.set(x, y, z);
    cloud.add(b);
  });
  const cloudPost = mesh(new THREE.CylinderGeometry(0.06, 0.06, 3.3, 8), mat(0xcdc8bf));
  cloudPost.position.set(0, -2.05, 0);
  cloud.add(cloudPost);
  const cloudTag = addTag('box', '<b>Chat relays</b><small>0 open</small>', () => new V3(0, 5.1, -9.6));
  cloud.visible = chatMode;
  turn.visible = !chatMode;
  cloudTag.show = () => chatMode;
  turnTag.show = () => !chatMode;
  const tip = document.createElement('div');
  tip.className = 'tag tip';
  tip.style.display = 'none';
  tagsLayer.appendChild(tip);

  // Rebuilt only when homes or link kinds change; status text is updated in place.
  const dyn = new THREE.Group();
  scene.add(dyn);
  let figs = new Map();
  let legs = [];
  let lineHits = [];
  let pickable = [];
  let chips = [];
  let packetsRoutes = [];
  let packets = [];
  let homes = [];
  // Wide enough that a selected person's two-line tag clears the next home's tags.
  const HOME_GAP = 8.5;
  let homeSpan = 1;
  let shownFocus;
  let signature = '';
  let relayCount = 0;
  let hoverPeer = null;
  let hoverPk = null;
  const ballTex = new Map();
  // Equirectangular sphere map: u=0.25 faces the camera, u=0.75 the back; a 2:1 canvas keeps the design round.
  function ballTexture(fam) {
    if (!ballTex.has(fam)) {
      const c = document.createElement('canvas');
      c.width = 1024;
      c.height = 512;
      const g = c.getContext('2d');
      g.fillStyle = LOGO_BG[fam];
      g.fillRect(0, 0, 1024, 512);
      drawLogo(g, fam, 256, 256, 150);
      drawLogo(g, fam, 768, 256, 150);
      const t = new THREE.CanvasTexture(c);
      t.anisotropy = 4;
      ballTex.set(fam, t);
    }
    return ballTex.get(fam);
  }
  const ghostMat = new THREE.MeshBasicMaterial({ color: 0xb4bcc6, transparent: true, opacity: 0.5 });
  const pGeo = new THREE.SphereGeometry(0.08, 12, 10);
  const pMats = new Map();
  const pMat = (c) => pMats.get(c) || (pMats.set(c, new THREE.MeshBasicMaterial({ color: c })), pMats.get(c));
  const dotGeo = new THREE.SphereGeometry(0.035, 8, 6);
  const bMats = new Map();
  /** A speech bubble in the sender's colour: what a chat message looks like on its way. */
  function bubbleMat(c) {
    if (!bMats.has(c)) {
      const cv = document.createElement('canvas');
      cv.width = cv.height = 128;
      const g = cv.getContext('2d');
      g.fillStyle = css(c);
      g.strokeStyle = '#ffffff';
      g.lineWidth = 8;
      g.beginPath();
      g.roundRect(10, 14, 108, 78, 26);
      g.moveTo(34, 88); g.lineTo(24, 116); g.lineTo(60, 90);
      g.closePath();
      g.fill();
      g.stroke();
      g.fillStyle = '#ffffff';
      for (const x of [40, 64, 88]) { g.beginPath(); g.arc(x, 53, 8, 0, Math.PI * 2); g.fill(); }
      bMats.set(c, new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv), transparent: true }));
    }
    return bMats.get(c);
  }

  function clearDyn() {
    for (const L of legs) L.mat.dispose();
    dyn.traverse((o) => {
      if (o.geometry && o.geometry !== pGeo && o.geometry !== dotGeo && !o.isSprite) o.geometry.dispose();
      if (o.material && o.material !== ghostMat && ![...pMats.values()].includes(o.material) && ![...bMats.values()].includes(o.material)) {
        if (o.material.map && ![...ballTex.values()].includes(o.material.map)) o.material.map.dispose();
        o.material.dispose();
      }
    });
    dyn.clear();
    for (const t of tags.filter((x) => x.dynamic)) t.el.remove();
    tags.splice(0, tags.length, ...tags.filter((x) => !x.dynamic));
    for (const c of chips) c.el.remove();
    figs = new Map();
    legs = [];
    lineHits = [];
    pickable = [];
    chips = [];
    packetsRoutes = [];
    packets = [];
  }

  const arc = (a, b, lift) => {
    const m = a.clone().lerp(b, 0.5);
    m.y += lift;
    return new THREE.QuadraticBezierCurve3(a.clone(), m, b.clone());
  };
  function smooth(segs) {
    const cp = new THREE.CurvePath();
    segs.forEach((s) => cp.add(s));
    return new THREE.CatmullRomCurve3(cp.getSpacedPoints(160), false, 'centripetal');
  }

  function build(c, ps) {
    clearDyn();
    homes = c.homes.map((members, i) => ({ members, i }));
    const n = homes.length;
    const HX = (i) => (i - (n - 1) / 2) * HOME_GAP;
    homeSpan = Math.max(1, ((n - 1) * HOME_GAP) / 20);
    shownFocus = undefined;
    resize();
    const homeOf = new Map();
    const slotOf = new Map();
    homes.forEach((h) => h.members.forEach((p, j) => {
      homeOf.set(p, h.i);
      slotOf.set(p, (j - (h.members.length - 1) / 2) * 1.5);
    }));
    const GATE = (h) => new V3(HX(h), 1.27, HZ - 1.25);
    const basePos = (p) => new V3(HX(homeOf.get(p)) + slotOf.get(p), 0.14, HZ + 0.55);
    const chest = (p) => basePos(p).add(new V3(0, 0.95, 0));

    homes.forEach((h) => {
      const g = new THREE.Group();
      g.position.set(HX(h.i), 0, HZ);
      dyn.add(g);
      const w = Math.max(4.2, h.members.length * 1.5 + 1.2);
      const edge = mesh(new THREE.BoxGeometry(w + 0.22, 0.1, 4.02), mat(0xd6d2cb), false);
      edge.position.y = 0.05;
      g.add(edge);
      const rug = mesh(new THREE.BoxGeometry(w, 0.14, 3.8), mat([0xdde6f4, 0xdcefe2, 0xf4e7d8, 0xefdde6, 0xe6e1f4][h.i % 5], { roughness: 0.95 }), false);
      rug.position.y = 0.07;
      g.add(rug);
      const router = new THREE.Group();
      router.position.set(0, 0.14, -1.25);
      g.add(router);
      const rb = mesh(new THREE.BoxGeometry(0.95, 0.3, 0.58), mat(0xfbfbfa, { roughness: 0.35 }));
      rb.position.y = 0.15;
      router.add(rb);
      for (const s of [-1, 1]) {
        const ant = mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.55, 8), mat(0x3a4250));
        ant.position.set(s * 0.36, 0.55, -0.18);
        ant.rotation.z = -s * 0.22;
        router.add(ant);
      }
      const gate = mesh(new THREE.TorusGeometry(0.62, 0.05, 10, 48), mat(0xaeb6c1, { roughness: 0.35 }));
      gate.position.y = 1.13;
      router.add(gate);
      h.tag = addTag('home', '', () => new V3(HX(h.i), 0.15, HZ + 2.05), 'top', true);
    });

    for (const p of homes.flatMap((h) => h.members)) {
      const color = colorOf(p);
      const group = new THREE.Group();
      group.position.copy(basePos(p));
      dyn.add(group);
      const skin = mat(color, { roughness: 0.45 });
      const body = mesh(new THREE.CapsuleGeometry(0.36, 0.5, 8, 20), skin);
      body.position.y = 0.61;
      group.add(body);
      const head = new THREE.Group();
      head.position.y = 1.36;
      group.add(head);
      const skull = mesh(new THREE.SphereGeometry(0.37, 28, 20), skin);
      head.add(skull);
      const white = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3 });
      const dark = new THREE.MeshBasicMaterial({ color: 0x1c2430 });
      for (const s of [-1, 1]) {
        const w = new THREE.Mesh(new THREE.SphereGeometry(0.1, 16, 12), white);
        w.position.set(s * 0.13, 0.05, 0.3);
        head.add(w);
        const pu = new THREE.Mesh(new THREE.SphereGeometry(0.052, 12, 10), dark);
        pu.position.set(s * 0.13, 0.05, 0.39);
        head.add(pu);
      }
      for (const s of [-1, 1]) {
        const pivot = new THREE.Group();
        pivot.position.set(s * 0.37, 0.98, 0);
        pivot.rotation.z = s * 0.18;
        group.add(pivot);
        const a = mesh(new THREE.CapsuleGeometry(0.095, 0.36, 6, 12), skin);
        a.position.y = -0.25;
        pivot.add(a);
      }
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.03, 8, 48), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.7 }));
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 0.03;
      ring.visible = false;
      group.add(ring);
      const lawyer = personOf(p)?.side === 'lawyer';
      if (lawyer) {
        const halo = mesh(new THREE.TorusGeometry(0.24, 0.04, 10, 36), new THREE.MeshStandardMaterial({ color: 0xe8b93a, emissive: 0x8a5a00, emissiveIntensity: 0.35, roughness: 0.3 }));
        halo.rotation.x = Math.PI / 2;
        halo.position.y = 2.0;
        group.add(halo);
      }
      let screen = null;
      if (personOf(p)?.sharing) {
        screen = new THREE.Group();
        screen.position.set(-0.9, 2.3, -0.3);
        screen.rotation.y = 0.35;
        screen.add(mesh(new THREE.BoxGeometry(0.9, 0.6, 0.05), mat(0x1f2a3a, { roughness: 0.4 })));
        const sc = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.5), new THREE.MeshStandardMaterial({ color: 0xe8f0fd, emissive: 0x6f9be8, emissiveIntensity: 0.35 }));
        sc.position.z = 0.03;
        screen.add(sc);
        group.add(screen);
      }
      const who3 = personOf(p);
      const dev = who3?.device;
      const glow = (w, h) => new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ color: 0xe8f0fd, emissive: 0x6f9be8, emissiveIntensity: 0.4 }));
      if (dev === 'phone' || dev === 'tablet') {
        const big = dev === 'tablet';
        const ph = new THREE.Group();
        // Device always on the person's left as seen on screen, browser ball on the right.
        ph.position.set(-0.55, 0.66, 0.32);
        ph.rotation.set(-0.5, 0.35, 0);
        ph.scale.setScalar(1.5);
        ph.add(mesh(new THREE.BoxGeometry(big ? 0.36 : 0.2, big ? 0.48 : 0.36, 0.04), mat(0x1f2a3a, { roughness: 0.4 })));
        const sc = glow(big ? 0.31 : 0.16, big ? 0.42 : 0.3);
        sc.position.z = 0.025;
        ph.add(sc);
        group.add(ph);
      } else if (dev === 'desktop') {
        const lap = new THREE.Group();
        lap.position.set(-1.05, 0, 0.35);
        lap.rotation.y = 0.35;
        lap.scale.setScalar(1.6);
        const base = mesh(new THREE.BoxGeometry(0.62, 0.05, 0.42), mat(0x4a5260, { roughness: 0.35 }));
        base.position.y = 0.03;
        lap.add(base);
        const lid = new THREE.Group();
        lid.position.set(0, 0.05, -0.2);
        lid.rotation.x = -0.25;
        const sh = mesh(new THREE.BoxGeometry(0.62, 0.42, 0.03), mat(0x4a5260, { roughness: 0.35 }));
        sh.position.y = 0.21;
        lid.add(sh);
        const sc = glow(0.54, 0.34);
        sc.position.set(0, 0.21, 0.017);
        lid.add(sc);
        lap.add(lid);
        group.add(lap);
      }
      const bk = browserOf(who3);
      const ball = new THREE.Group();
      ball.position.set(0.9, 0.36, 0.2);
      ball.add(mesh(new THREE.SphereGeometry(0.34, 40, 28), new THREE.MeshStandardMaterial({ map: ballTexture(bk.fam), color: 0xbdbdbd, roughness: 0.4 })));
      group.add(ball);
      body.userData.peer = p;
      skull.userData.peer = p;
      pickable.push(body, skull);
      const mats = new Set();
      group.traverse((o) => o !== ring && o.material && mats.add(o.material));
      const f = { peer: p, group, head, ring, ball, base: basePos(p), phase: Math.random() * 6, hov: 0, dim: 0, op: 1, mats: [...mats] };
      f.kit = `${DEV_ICON[dev] ?? ''} ${esc(bk.label)}${dev ? ' · ' + esc(DEVICE_WORD[dev]) : ''}`;
      const dimmed = () => !!focusPeer && focusPeer !== p && figs.has(focusPeer);
      f.tag = addTag('', '', () => f.group.position.clone().add(new V3(0, lawyer ? 2.45 : 2.05, 0)), 'bottom', true);
      f.tag.show = () => !dimmed();
      const short = addTag('faded', esc(String(nameOf(p)).split(' ')[0]), () => f.group.position.clone().add(new V3(0.45, 1.5, 0)), 'left', true);
      short.show = dimmed;
      figs.set(p, f);
    }

    /* lanes keep parallel lines apart in each router gate, behind the router, and at the relay */
    const lanes = { home: {}, relay: [], person: {} };
    const drawn = chatMode ? ps.map((x) => ({ ...x, kind: 'chatvia', c: chatPair(x.a, x.b) })).filter((x) => x.c.cs !== 'unknown') : ps.filter((x) => x.kind !== 'unknown');
    for (const x of drawn) {
      for (const id of [x.a, x.b]) (lanes.person[id] ||= []).push(x.k);
      if (x.kind === 'lan') continue;
      for (const id of [x.a, x.b]) (lanes.home[homeOf.get(id)] ||= []).push(x.k);
      if (x.kind === 'relay' || x.kind === 'chatvia') lanes.relay.push(x.k);
    }
    const cloudPt = (k) => {
      const m = Math.max(1, lanes.relay.length);
      const i = Math.max(0, lanes.relay.indexOf(k));
      return CLOUD_POS.clone().add(new V3((i - (m - 1) / 2) * 0.45, -0.75, 0.6));
    };
    const spread = (i, m, step) => (i - (m - 1) / 2) * step;
    const laneOf = (k, h) => {
      const L = lanes.home[h] || [];
      return { i: Math.max(0, L.indexOf(k)), m: Math.max(1, L.length) };
    };
    const chestPt = (k, id) => {
      const L = lanes.person[id] || [];
      const i = Math.max(0, L.indexOf(k));
      return chest(id).add(new V3(spread(i, Math.max(1, L.length), 0.13), (i % 2) * 0.12, 0));
    };
    const gatePt = (k, h) => {
      const { i, m } = laneOf(k, h);
      if (m === 1) return GATE(h);
      const a = (i / m) * Math.PI * 2 + Math.PI / 2;
      return GATE(h).add(new V3(Math.cos(a) * 0.42, Math.sin(a) * 0.42, 0));
    };
    const behindPt = (k, h) => {
      const { i, m } = laneOf(k, h);
      return new V3(HX(h) + spread(i, m, 0.75), 1.4, HZ - 2.8);
    };
    const turnPt = (k) => {
      const m = Math.max(1, lanes.relay.length);
      const i = Math.max(0, lanes.relay.indexOf(k));
      const a = (i / m) * Math.PI * 2;
      return TURN_PORT.clone().add(new V3(Math.cos(a) * 1.3, (i % 3) * 0.35 - 0.35, Math.sin(a) * 1.3));
    };
    const outPath = (k, id) => {
      const h = homeOf.get(id);
      return [arc(chestPt(k, id), gatePt(k, h), 0.12), arc(gatePt(k, h), behindPt(k, h), 0.08)];
    };
    const inPath = (k, id) => {
      const h = homeOf.get(id);
      return [arc(behindPt(k, h), gatePt(k, h), 0.08), arc(gatePt(k, h), chestPt(k, id), 0.12)];
    };

    function addHit(curve, pk) {
      const hit = new THREE.Mesh(new THREE.TubeGeometry(curve, 48, 0.16, 5, false), new THREE.MeshBasicMaterial({ visible: false }));
      hit.userData.pk = pk;
      dyn.add(hit);
      lineHits.push(hit);
    }
    function leg(pk, curve, ca, cb, users) {
      const SEG = 160;
      const RAD = 6;
      const geo = new THREE.TubeGeometry(curve, SEG, 0.045, RAD, false);
      const cols = new Float32Array(geo.attributes.position.count * 3);
      const A = new THREE.Color(ca);
      const B = new THREE.Color(cb);
      const col = new THREE.Color();
      for (let i = 0; i <= SEG; i++) {
        col.copy(A).lerp(B, Math.min(1, Math.max(0, (i / SEG - 0.42) / 0.16)));
        for (let j = 0; j <= RAD; j++) {
          const v = (i * (RAD + 1) + j) * 3;
          cols[v] = col.r;
          cols[v + 1] = col.g;
          cols[v + 2] = col.b;
        }
      }
      geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
      const m = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.92 });
      const ms = new THREE.Mesh(geo, m);
      geo.setDrawRange(0, 0);
      dyn.add(ms);
      addHit(curve, pk);
      legs.push({ pk, mesh: ms, mat: m, p: 0, users: new Set(users), seg: SEG, unit: RAD * 6 });
    }
    function dashed(pk, curve, color, users, mark) {
      const N = 48;
      const m = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9 });
      for (let s = 0; s < N; s += 2) {
        const pts = [curve.getPointAt(s / N), curve.getPointAt((s + 0.5) / N), curve.getPointAt((s + 1) / N)];
        const d = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 4, 0.04, 6, false), m);
        dyn.add(d);
      }
      addHit(curve, pk);
      legs.push({ pk, mesh: null, mat: m, p: 1, users: new Set(users) });
      if (mark) addX(curve.getPointAt(0.5));
    }
    function addX(at) {
      {
        const cv = document.createElement('canvas');
        cv.width = cv.height = 128;
        const g = cv.getContext('2d');
        g.fillStyle = '#d23a3a';
        g.beginPath();
        g.arc(64, 64, 58, 0, 7);
        g.fill();
        g.strokeStyle = '#fff';
        g.lineWidth = 14;
        g.lineCap = 'round';
        g.beginPath();
        g.moveTo(40, 40);
        g.lineTo(88, 88);
        g.moveTo(88, 40);
        g.lineTo(40, 88);
        g.stroke();
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv) }));
        sp.position.copy(at).add(new V3(0, 0.15, 0));
        sp.scale.setScalar(0.55);
        dyn.add(sp);
      }
    }
    /** A chat path is only a guide: small dots, so the travelling bubbles carry the meaning. */
    function dotted(pk, curve, color, users, on) {
      const N = 46;
      const m = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: on });
      for (let i = 1; i < N; i++) {
        const d = new THREE.Mesh(dotGeo, m);
        d.position.copy(curve.getPointAt(i / N));
        dyn.add(d);
      }
      addHit(curve, pk);
      legs.push({ pk, mesh: null, mat: m, p: 1, users: new Set(users), on, off: 0.12 });
    }
    const mkRoute = (segs) => {
      let len = 0;
      for (const s of segs) {
        s.len = s.curve.getLength();
        s.start = len;
        len += s.len;
      }
      return { segs, len };
    };

    for (const x of drawn) {
      const ca = colorOf(x.a);
      const cb = colorOf(x.b);
      const ha = homeOf.get(x.a);
      const hb = homeOf.get(x.b);
      let curves;
      if (x.kind === 'chatvia') {
        const t = cloudPt(x.k);
        const lift = 1.2 + (lanes.relay.indexOf(x.k) % 3) * 0.5;
        curves = [smooth([...outPath(x.k, x.a), arc(behindPt(x.k, ha), t, lift)]), smooth([arc(t, behindPt(x.k, hb), lift), ...inPath(x.k, x.b)])];
        const tint = x.c.cs === 'stuck' ? 0xd23a3a : x.c.cs === 'open' ? null : 0x8a929c;
        curves.forEach((cv, i) => dotted(x.k, cv, tint ?? (i === 0 ? ca : cb), [x.a, x.b], x.c.cs === 'open' ? 0.45 : 0.8));
        if (x.c.cs === 'stuck') {
          const blame = causeOf(x.a, x.b)?.peer ?? stuckSide(x.c).from;
          addX(blame === x.a ? curves[0].getPointAt(0.72) : curves[1].getPointAt(0.28));
          // Blocked: each side's message sits still on its way out, so motion only ever means delivery.
          [[x.a, curves[0].getPointAt(0.55)], [x.b, curves[1].getPointAt(0.45)]].forEach(([who, at]) => {
            const sp = new THREE.Sprite(bubbleMat(colorOf(who)));
            sp.scale.setScalar(0.9);
            sp.position.copy(at).add(new V3(0, 0.12, 0));
            dyn.add(sp);
          });
        }
      } else if (x.kind === 'lan') {
        curves = [arc(chestPt(x.k, x.a), chestPt(x.k, x.b), 1.0)];
        leg(x.k, curves[0], ca, cb, [x.a, x.b]);
      } else if (x.kind === 'relay') {
        const t = turnPt(x.k);
        const lift = 1.6 + (lanes.relay.indexOf(x.k) % 4) * 0.6;
        curves = [smooth([...outPath(x.k, x.a), arc(behindPt(x.k, ha), t, lift)]), smooth([arc(t, behindPt(x.k, hb), lift), ...inPath(x.k, x.b)])];
        leg(x.k, curves[0], ca, ca, [x.a, x.b]);
        leg(x.k, curves[1], cb, cb, [x.a, x.b]);
      } else {
        const lift = 0.5 + 0.08 * Math.abs(HX(hb) - HX(ha)) + laneOf(x.k, ha).i * 0.7;
        curves = [smooth([...outPath(x.k, x.a), arc(behindPt(x.k, ha), behindPt(x.k, hb), lift), ...inPath(x.k, x.b)])];
        if (x.kind === 'stun') leg(x.k, curves[0], ca, cb, [x.a, x.b]);
        else dashed(x.k, curves[0], x.kind === 'failed' ? 0xd23a3a : 0x8a929c, [x.a, x.b], x.kind === 'failed');
      }
      if (['lan', 'stun', 'relay'].includes(x.kind) || (x.kind === 'chatvia' && x.c.cs === 'open')) {
        const ab = mkRoute(curves.map((c2) => ({ curve: c2, rev: false })));
        const ba = mkRoute(curves.slice().reverse().map((c2) => ({ curve: c2, rev: true })));
        packetsRoutes.push({ k: x.k, a: x.a, b: x.b, ab, ba, ta: Math.random() * 0.8, tb: 0.5 + Math.random() * 0.8, bubble: x.kind === 'chatvia' });
      }
      const el = document.createElement('div');
      el.className = 'tag chip ' + (x.kind === 'chatvia' ? (x.c.cs === 'stuck' ? 'failed' : 'connecting') : x.kind);
      el.textContent = x.kind === 'chatvia' ? `CHAT · ${CWORD[x.c.cs].toUpperCase()}` : pathLabel(x);
      el.style.display = 'none';
      tagsLayer.appendChild(el);
      chips.push({ el, pos: curves[0].getPointAt(x.kind === 'relay' || x.kind === 'chatvia' ? 0.55 : 0.5).add(new V3(0, 0.25, 0)), k: x.k, who: [x.a, x.b] });
    }
  }

  function refresh(c) {
    const ps = pairs();
    const sig = JSON.stringify([c.room, c.homes, ps.map((x) => [x.k, chatMode ? chatPair(x.a, x.b).cs : x.kind]), c.people.map((p) => [p.peer, p.side, p.role, p.sharing, p.browser, p.device])]);
    if (sig !== signature) {
      signature = sig;
      build(c, ps);
    }
    for (const f of figs.values()) {
      const mine = ps.filter((x) => x.a === f.peer || x.b === f.peer);
      const worst = mine.length ? mine.map((x) => (chatMode ? CTONE[chatPair(x.a, x.b).cs] : x.tone)).sort((x, y) => RANK[x] - RANK[y])[0] : 'idle';
      const p = personOf(f.peer);
      const warns = chatMode ? personWarns(f.peer) : [];
      const name = `<span class="sdot ${worst}"></span><b>${esc(nameOf(f.peer))}</b> <span class="role">${esc(p ? sideWord(p) : '')}</span>`;
      const chipsHtml = warns.map((w) => `<span class="clkin">${w.startsWith('Clock') ? CLOCK + ' ' : ''}${esc(TAG_WORD[w] ?? w.toLowerCase())}</span>`).join('');
      f.tag.el.innerHTML = warns.length ? `<div>${name}</div><div class="warns">${chipsHtml}</div>` : name;
      f.tag.el.classList.toggle('two', warns.length > 0);
    }
    const relayed = ps.filter((x) => x.kind === 'relay').length;
    relayCount = relayed;
    tCoreMat.emissiveIntensity = 0.2 + Math.min(0.5, relayed * 0.06);
    turnTag.el.innerHTML = `<b>Relay</b><small>${relayed} ${relayed === 1 ? 'pair' : 'pairs'}</small>`;
    cloudTag.el.innerHTML = `<b>Chat relays</b><small>${ps.filter((x) => chatPair(x.a, x.b).cs === 'open').length} of ${ps.length} open</small>`;
    canvas.setAttribute('aria-label', (chatMode ? 'Chat map: ' : 'Call map: ') + $('summary').textContent);
  }
  function clear() {
    signature = '';
    clearDyn();
  }

  const CAM0 = { az: 0.22, pol: 0.92, r: 50 };
  const cam = Object.assign({ target: new V3(-1, 0.6, -3.2) }, CAM0);
  let fit = 1;
  function placeCamera() {
    const r = cam.r * fit;
    camera.position.set(cam.target.x + r * Math.sin(cam.pol) * Math.sin(cam.az), cam.target.y + r * Math.cos(cam.pol), cam.target.z + r * Math.sin(cam.pol) * Math.cos(cam.az));
    camera.lookAt(cam.target);
  }
  function resize() {
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // Panels are half the screen, so frame the homes tighter than the full-screen page did.
    fit = Math.max(0.8, 1.15 / camera.aspect) * homeSpan;
  }
  const sizer = new ResizeObserver(resize);
  sizer.observe(stage);
  resize();
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let drag = null;
  let lastInteract = -10;
  let wall = 0;
  function pick(e) {
    const b = canvas.getBoundingClientRect();
    ndc.set(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(pickable, false)[0];
    return hit ? hit.object.userData.peer : null;
  }
  function tipFor(pk) {
    const [a, b] = pk.split('|');
    if (chatMode) {
      const c = chatPair(a, b);
      return `<b>${esc(nameOf(a))} ↔ ${esc(nameOf(b))}</b> · Chat ${esc(c.cs === 'stuck' ? chatShort(c, a, b) : CWORD[c.cs].toLowerCase())}<br><small>click for each side's report</small>`;
    }
    const s = pairState(a, b);
    return `<b>${esc(nameOf(a))} ↔ ${esc(nameOf(b))}</b> · ${esc(pathLabel(s))}${s.rtt !== null ? ' · ' + ms(s.rtt) : ''}<br><small>click for each side's report</small>`;
  }
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, moved: 0 };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      drag.moved += Math.abs(dx) + Math.abs(dy);
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (drag.moved > 4) {
        canvas.classList.add('dragging');
        cam.az -= dx * 0.005;
        cam.pol = Math.min(1.35, Math.max(0.35, cam.pol - dy * 0.004));
        lastInteract = wall;
      }
      return;
    }
    hoverPeer = pick(e);
    hoverPk = null;
    if (!hoverPeer) {
      const hit = ray.intersectObjects(lineHits, false)[0];
      if (hit) {
        hoverPk = hit.object.userData.pk;
        tip.innerHTML = tipFor(hoverPk);
        tip.style.display = '';
        const sr = stage.getBoundingClientRect();
        tip.style.transform = `translate(${e.clientX - sr.left + 14}px,${e.clientY - sr.top + 14}px)`;
      }
    }
    if (!hoverPk) tip.style.display = 'none';
    canvas.classList.toggle('hovering', !!(hoverPeer || hoverPk));
  });
  canvas.addEventListener('pointerleave', () => {
    hoverPk = hoverPeer = null;
    tip.style.display = 'none';
  });
  canvas.addEventListener('pointerup', (e) => {
    if (drag && drag.moved <= 4) {
      const id = pick(e);
      const hit = id ? null : ray.intersectObjects(lineHits, false)[0];
      if (hit) (chatMode ? showChatPair : showPair)(hit.object.userData.pk);
      else setFocus(id);
    }
    drag = null;
    canvas.classList.remove('dragging');
  });
  const zoom = (k) => {
    cam.r = Math.min(85, Math.max(18, cam.r * k));
    lastInteract = wall;
  };
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom(e.deltaY > 0 ? 1.08 : 1 / 1.08);
  }, { passive: false });
  $('zin').addEventListener('click', () => zoom(1 / 1.15));
  $('zout').addEventListener('click', () => zoom(1.15));
  $('rview').addEventListener('click', () => Object.assign(cam, CAM0));

  function placePacket(p) {
    const r = p.route;
    let s = r.segs[r.segs.length - 1];
    for (const x of r.segs) if (p.d <= x.start + x.len) {
      s = x;
      break;
    }
    const u = Math.min(1, Math.max(0, (p.d - s.start) / s.len));
    p.m.position.copy(s.curve.getPointAt(s.rev ? 1 - u : u));
  }

  let last = performance.now();
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (view !== '3d' || !call || !stage.offsetParent) return;
    wall += dt;
    const focus = hoverPeer || focusPeer;
    for (const L of legs) {
      if (L.mesh && L.p < 1) {
        L.p = Math.min(1, L.p + dt / 0.9);
        L.mesh.geometry.setDrawRange(0, Math.ceil(L.seg * L.p) * L.unit);
      }
      const lit = (L.mesh && L.p < 1) || (hoverPk ? L.pk === hoverPk : focus ? L.users.has(focus) : true);
      if (L.mesh) L.mesh.material = lit ? L.mat : ghostMat;
      else L.mat.opacity = lit ? (L.on ?? 0.9) : (L.off ?? 0.25);
    }
    for (const r of packetsRoutes) {
      for (const dir of ['a', 'b']) {
        const key = 't' + dir;
        r[key] -= dt;
        if (r[key] > 0) continue;
        const from = dir === 'a' ? r.a : r.b;
        const route = dir === 'a' ? r.ab : r.ba;
        let m;
        if (r.bubble) {
          m = new THREE.Sprite(bubbleMat(colorOf(from)));
          m.scale.setScalar(0.9);
        } else m = new THREE.Mesh(pGeo, pMat(colorOf(from)));
        dyn.add(m);
        packets.push({ m, route, d: 0, pk: r.k, people: [r.a, r.b], speed: r.bubble ? SPEED * 0.55 : SPEED });
        r[key] = r.bubble ? (reduceMotion ? 3 : 1.4) + Math.random() * 0.9 : (reduceMotion ? 1.3 : 0.5) + Math.random() * 0.3;
      }
    }
    for (let i = packets.length - 1; i >= 0; i--) {
      const p = packets[i];
      p.d += p.speed * dt;
      if (p.d >= p.route.len) {
        dyn.remove(p.m);
        packets.splice(i, 1);
        continue;
      }
      placePacket(p);
      p.m.visible = hoverPk ? p.pk === hoverPk : focus ? p.people.includes(focus) : true;
    }
    for (const f of figs.values()) {
      const hov = hoverPeer === f.peer || focusPeer === f.peer;
      f.hov += ((hov ? 1 : 0) - f.hov) * Math.min(1, dt * 10);
      f.dim += ((focusPeer && focusPeer !== f.peer && figs.has(focusPeer) ? 1 : 0) - f.dim) * Math.min(1, dt * 8);
      const op = f.dim < 0.01 ? 1 : 1 - 0.7 * f.dim;
      if (op !== f.op) {
        // Opaque again at rest, so an unselected scene never pays for transparent sorting.
        for (const m of f.mats) {
          if (m.transparent !== op < 1) {
            m.transparent = op < 1;
            m.needsUpdate = true;
          }
          m.opacity = op;
        }
        f.op = op;
      }
      const bob = reduceMotion ? 0 : Math.sin(wall * 2 + f.phase) * 0.02;
      f.group.position.set(f.base.x, f.base.y + bob, f.base.z);
      f.group.rotation.y = reduceMotion ? 0 : Math.sin(wall * 0.35 + f.phase) * 0.25;
      f.head.rotation.z = Math.sin(wall * 1.3 + f.phase) * 0.06;
      f.ring.visible = hov;
      f.ball.rotation.y += dt * (reduceMotion ? 0 : 0.6);
      f.ball.position.y = 0.36 + (reduceMotion ? 0 : Math.abs(Math.sin(wall * 1.6 + f.phase)) * 0.04);
    }
    rings.forEach((r, i) => {
      r.rotation.z += dt * (reduceMotion ? 0.1 : 0.35 + relayCount * 0.3) * (i % 2 ? -1 : 1);
    });
    gBall.rotation.y += dt * (reduceMotion ? 0.05 : 0.25);
    if (!reduceMotion && !drag && wall - lastInteract > 4) cam.az += Math.sin(wall * 0.12) * 0.0005;
    placeCamera();
    renderer.render(scene, camera);
    placeTags(focus);
  }
  function placeTags(focus) {
    // Hover and click both decide the home labels: hover picks whose kit shows, the click picks who fades.
    const fkey = `${focus}|${focusPeer}`;
    if (fkey !== shownFocus) {
      shownFocus = fkey;
      for (const h of homes) {
        if (!h.tag) continue;
        const kit = h.members.includes(focus) ? figs.get(focus)?.kit : '';
        h.tag.el.innerHTML = `<b>Home ${h.i + 1}</b><span>${h.members.length > 1 ? 'same network' : ''}</span>${kit ? `<span class="kit">${kit}</span>` : ''}`;
        h.tag.el.classList.toggle('dim', !!focusPeer && figs.has(focusPeer) && !h.members.includes(focusPeer));
      }
    }
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    for (const c2 of chips) {
      const on = hoverPk ? c2.k === hoverPk : focus ? c2.who.includes(focus) : false;
      if (!on) {
        c2.el.style.display = 'none';
        continue;
      }
      const v = c2.pos.clone().project(camera);
      c2.el.style.display = '';
      c2.el.style.transform = `translate(${(((v.x + 1) / 2) * w).toFixed(1)}px,${(((1 - v.y) / 2) * h).toFixed(1)}px) translate(-50%, -50%)`;
    }
    for (const t of tags) {
      const v = t.posFn().project(camera);
      if (v.z > 1 || (t.show && !t.show())) {
        t.el.style.display = 'none';
        continue;
      }
      t.el.style.display = '';
      const off = t.anchor === 'top' ? 'translate(-50%, 4px)' : t.anchor === 'left' ? 'translate(6px, -50%)' : 'translate(-50%, -100%)';
      t.el.style.transform = `translate(${(((v.x + 1) / 2) * w).toFixed(1)}px,${(((1 - v.y) / 2) * h).toFixed(1)}px) ${off}`;
    }
  }
  requestAnimationFrame(frame);
  return { refresh, clear };
}

/** A report says how long a line had waited when it was sent; the wait goes on until the next
 *  report, so a line seen once at 20 s still turns stuck on screen at a minute. */
function withAgedChat(c) {
  if (!c) return null;
  const last = [...c.lines, ...c.activity].map((x) => x.at).filter(Boolean).sort().at(-1);
  const now = c.endedAt ? Date.parse(c.endedAt) : snap.input === 'ended' && last ? Date.parse(last) : Date.now();
  return {
    ...c,
    chat: (c.chat ?? []).map((r) => {
      const at = Date.parse(r.at);
      if (r.stage === 'open' || typeof r.forS !== 'number' || Number.isNaN(at)) return r;
      return { ...r, forS: r.forS + Math.max(0, Math.round((now - at) / 1000)) };
    }),
  };
}

function render() {
  renderPicker();
  call = withAgedChat(snap.calls.find((c) => c.room === selected) ?? null);
  renderHeader();
  const has = !!call;
  $('empty').hidden = has;
  $('side').hidden = !has;
  $('views').hidden = !has;
  $('vpVideo').hidden = !showVideo;
  $('vpChat').hidden = !showChat;
  $('flat').hidden = !has || view !== '2d';
  $('flatChat').hidden = !has || view !== '2d';
  document.body.classList.toggle('is2d', view === '2d' || !has);
  if (!has) {
    scenes.video?.clear();
    scenes.chat?.clear();
    return;
  }
  if (view === '3d') {
    if (showVideo) scenes.video?.refresh(call);
    if (showChat) scenes.chat?.refresh(call);
  }
  if (view === '2d') {
    if (showVideo) renderFlat();
    if (showChat) renderChatFlat();
  }
  renderActivity();
  renderDiag();
  if (!$('keyBrowsers').childElementCount) {
    $('keyBrowsers').innerHTML = ['chrome', 'firefox', 'safari', 'edge', 'samsung', 'opera', 'facebook', 'instagram', 'line', 'google-app', 'other']
      .map((f) => `<span><img class="blogo" src="${badgeUrl(f)}" alt="">${esc(BROWSERS[f])}</span>`).join('');
  }
  if (focusPeer) {
    setFocus(focusPeer, false);
  }
  if (linePair) renderLine();
}
// Both pictures show by default; hiding one gives the other the whole width. One always stays on.
for (const b of document.querySelectorAll('[data-show]')) b.onclick = () => {
  const want = b.getAttribute('aria-pressed') !== 'true';
  const nv = b.dataset.show === 'video' ? want : showVideo;
  const nc = b.dataset.show === 'chat' ? want : showChat;
  if (!nv && !nc) return;
  showVideo = nv;
  showChat = nc;
  for (const x of document.querySelectorAll('[data-show]')) x.setAttribute('aria-pressed', String(x.dataset.show === 'video' ? showVideo : showChat));
  setDiagSrc(showVideo && showChat ? 'all' : showVideo ? 'conn' : 'chat');
  render();
};

const events = new EventSource('/events');
events.addEventListener('snapshot', (e) => {
  try {
    snap = JSON.parse(e.data);
  } catch {
    return;
  }
  online = true;
  render();
});
events.onopen = () => {
  online = true;
  renderHeader();
};
events.onerror = () => {
  online = false;
  renderHeader();
};
// Only the chat views follow the aged waits between reports; redrawing the whole page would
// reset the Diagnostics list under the reader every few seconds.
setInterval(() => {
  if (!online || snap.input === 'ended') return;
  const c = snap.calls.find((x) => x.room === selected);
  if (!c?.chat?.some((r) => r.stage !== 'open')) return;
  call = withAgedChat(c);
  renderHeader();
  if (showChat && view === '3d') scenes.chat?.refresh(call);
  if (showChat && view === '2d') renderChatFlat();
  if (linePair && lineKind === 'chat') renderLine();
}, 5000);

setView(innerWidth < 820 || !scene3d ? '2d' : '3d');
