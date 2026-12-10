// Draws a live call in 3D or 2D: who is in it, how each pair connects, and each side's report.
// If it breaks, the page stays on "Waiting for call lines", lines never change, or Export saves
// nothing. This runs when the user opens the call monitor page and picks a call.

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
    const label = `Room ${c.room} · ${n} ${n === 1 ? 'person' : 'people'}${c.openWarnings ? ` · ${c.openWarnings} not connected` : ''}${c.endedAt ? ' · ended' : ''}`;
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
    ` · <span class="kinds"><span class="kind lan">LAN ${c.lan}</span><span class="kind stun">STUN ${c.stun}</span><span class="kind relay">RELAY ${c.relay}</span></span>` +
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
      `<div class="sub">${esc(sideWord(p))}${p.browser ? ' · ' + esc(p.browser) : ''}${p.sharing ? ' · sharing screen' : ''}</div>` +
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
  for (const t of ['activity', 'diag', 'key', 'person', 'pair']) {
    $('tab-' + t).setAttribute('aria-selected', String(t === name));
    $('pane-' + t).hidden = t !== name;
  }
}
for (const b of document.querySelectorAll('[role=tab]')) b.onclick = () => showTab(b.id.slice(4));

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
    default: return [esc(a.kind), ''];
  }
}
function renderActivity() {
  const items = (call?.activity ?? []).slice().reverse();
  $('feed').innerHTML = items.map((a) => {
    const [text, tone] = activityText(a);
    return `<li${tone ? ` class="${tone}"` : ''}><time>${esc(clockOf(a.at))}</time><span>${text}</span></li>`;
  }).join('') || '<li class="idle"><span></span><span>Nothing yet.</span></li>';
}

const lineField = (text, k) => (new RegExp(`(?:^|\\s)${k}=([^\\s|]+)`).exec(text) || [])[1];
function lineMatches(l) {
  if (diagLevel === 'warn' && !l.warn) return false;
  if (!diagScope) return true;
  const peer = lineField(l.text, 'peer');
  const other = lineField(l.text, 'other');
  const s = diagScope.split('|');
  return s.length === 2 ? s.includes(peer) && s.includes(other) && peer !== other : peer === s[0] || other === s[0];
}
const shownLines = () => (call?.lines ?? []).filter(lineMatches);
const lineKey = (l) => `${l.at}|${l.text}`;
function renderDiag() {
  const count = call?.openWarnings ?? 0;
  const badge = $('diagCount');
  badge.textContent = count;
  badge.hidden = !count;
  badge.title = `${count} link${count === 1 ? '' : 's'} not connected right now`;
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
    let what;
    if (!other || other === '-') what = 'no one else in the room';
    else what = stateWords(state, verdict) + (state === 'connected' && pair && pair !== '-' ? ` · ${pair}` : '');
    return `<li${l.warn ? ' class="warn"' : ''}><details data-key="${esc(lineKey(l))}"${openLines.has(lineKey(l)) ? ' open' : ''}><summary><time>${esc(clockOf(l.at))}</time>` +
      `<span class="dwho"><span class="lvl ${l.warn ? 'w">WARN' : 'i">INFO'}</span><b>${esc(nameOf(peer))}</b>${other && other !== '-' ? ` sees <b>${esc(nameOf(other))}</b>` : ''}</span>` +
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
  $('dSub').textContent = [sideWord(p), p.browser, `id ${p.peer}`, p.leftAt ? `left ${clockOf(p.leftAt)}` : null, p.signaling && p.signaling !== 'open' ? `signaling ${p.signaling}` : null].filter(Boolean).join(' · ');
  $('dRows').innerHTML = present().filter((o) => o.peer !== focusPeer).map((o) => {
    const l = linkOf(focusPeer, o.peer);
    const kind = l?.kind ?? 'unknown';
    const tone = kind === 'failed' ? 'bad' : ['lan', 'stun', 'relay'].includes(kind) ? 'good' : 'idle';
    return `<tr><td><span class="pathdot" style="--c:${css(colorOf(o.peer))}"></span>${esc(nameOf(o.peer))}</td>` +
      `<td class="${tone}">${esc(l ? (kind === 'relay' && l.proto ? 'RELAY · ' + l.proto.toUpperCase() : SHORT[kind]) : 'not reported')}</td><td class="m">${ms(l?.rttMs)}</td><td class="m">${pct(l?.lossPct)}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="idle">No one else.</td></tr>';
}
$('dClose').onclick = () => setFocus(null);
$('dLog').onclick = () => {
  if (!focusPeer) return;
  diagScope = focusPeer;
  renderDiag();
  showTab('diag');
};

const SIDE_FIELDS = ['state', 'ice', 'path', 'verdict', 'pair', 'cand', 'audio', 'video', 'vcodec', 'vdec', 'dials', 'offer'];
function showPair(k) {
  linePair = k;
  $('tab-pair').hidden = false;
  renderLine();
  showTab('pair');
}
function renderLine() {
  if (!linePair || !call) return;
  const [a, b] = linePair.split('|');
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

const scene3d = makeScene();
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

function makeScene() {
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
  const stage = $('stage');
  const tagsLayer = $('tags');
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  stage.appendChild(renderer.domElement);
  const canvas = renderer.domElement;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Call map');

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(GROUND);
  scene.fog = new THREE.Fog(GROUND, 80, 150);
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
  let signature = '';
  let relayCount = 0;
  let hoverPeer = null;
  let hoverPk = null;
  const ghostMat = new THREE.MeshBasicMaterial({ color: 0xb4bcc6, transparent: true, opacity: 0.5 });
  const pGeo = new THREE.SphereGeometry(0.08, 12, 10);
  const pMats = new Map();
  const pMat = (c) => pMats.get(c) || (pMats.set(c, new THREE.MeshBasicMaterial({ color: c })), pMats.get(c));

  function clearDyn() {
    for (const L of legs) L.mat.dispose();
    dyn.traverse((o) => {
      if (o.geometry && o.geometry !== pGeo) o.geometry.dispose();
      if (o.material && o.material !== ghostMat && ![...pMats.values()].includes(o.material)) {
        if (o.material.map) o.material.map.dispose();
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
    const HX = (i) => (i - (n - 1) / 2) * 7;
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
      const tag = addTag('home', '', () => new V3(HX(h.i), 0.15, HZ + 2.05), 'top', true);
      tag.el.innerHTML = `<b>Home ${h.i + 1}</b><span>${h.members.length > 1 ? 'same network' : ''}</span>`;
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
      body.userData.peer = p;
      skull.userData.peer = p;
      pickable.push(body, skull);
      const f = { peer: p, group, head, ring, base: basePos(p), phase: Math.random() * 6, hov: 0 };
      f.tag = addTag('', '', () => f.group.position.clone().add(new V3(0, lawyer ? 2.45 : 2.05, 0)), 'bottom', true);
      figs.set(p, f);
    }

    /* lanes keep parallel lines apart in each router gate, behind the router, and at the relay */
    const lanes = { home: {}, relay: [], person: {} };
    const drawn = ps.filter((x) => x.kind !== 'unknown');
    for (const x of drawn) {
      for (const id of [x.a, x.b]) (lanes.person[id] ||= []).push(x.k);
      if (x.kind === 'lan') continue;
      for (const id of [x.a, x.b]) (lanes.home[homeOf.get(id)] ||= []).push(x.k);
      if (x.kind === 'relay') lanes.relay.push(x.k);
    }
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
      if (mark) {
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
        sp.position.copy(curve.getPointAt(0.5)).add(new V3(0, 0.15, 0));
        sp.scale.setScalar(0.55);
        dyn.add(sp);
      }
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
      if (x.kind === 'lan') {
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
      if (['lan', 'stun', 'relay'].includes(x.kind)) {
        const ab = mkRoute(curves.map((c2) => ({ curve: c2, rev: false })));
        const ba = mkRoute(curves.slice().reverse().map((c2) => ({ curve: c2, rev: true })));
        packetsRoutes.push({ k: x.k, a: x.a, b: x.b, ab, ba, ta: Math.random() * 0.4, tb: 0.2 + Math.random() * 0.4 });
      }
      const el = document.createElement('div');
      el.className = 'tag chip ' + x.kind;
      el.textContent = pathLabel(x);
      el.style.display = 'none';
      tagsLayer.appendChild(el);
      chips.push({ el, pos: curves[0].getPointAt(x.kind === 'relay' ? 0.55 : 0.5).add(new V3(0, 0.25, 0)), k: x.k, who: [x.a, x.b] });
    }
  }

  function refresh(c) {
    const ps = pairs();
    const sig = JSON.stringify([c.room, c.homes, ps.map((x) => [x.k, x.kind]), c.people.map((p) => [p.peer, p.side, p.role, p.sharing])]);
    if (sig !== signature) {
      signature = sig;
      build(c, ps);
    }
    for (const f of figs.values()) {
      const mine = ps.filter((x) => x.a === f.peer || x.b === f.peer);
      const worst = mine.length ? mine.map((x) => x.tone).sort((x, y) => RANK[x] - RANK[y])[0] : 'idle';
      const p = personOf(f.peer);
      f.tag.el.innerHTML = `<span class="sdot ${worst}"></span><b>${esc(nameOf(f.peer))}</b> <span class="role">${esc(p ? sideWord(p) : '')}</span>`;
    }
    const relayed = ps.filter((x) => x.kind === 'relay').length;
    relayCount = relayed;
    tCoreMat.emissiveIntensity = 0.2 + Math.min(0.5, relayed * 0.06);
    turnTag.el.innerHTML = `<b>Relay</b><small>${relayed} ${relayed === 1 ? 'pair' : 'pairs'}</small>`;
    canvas.setAttribute('aria-label', 'Call map: ' + $('summary').textContent);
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
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    fit = Math.max(1, 1.7 / camera.aspect);
  }
  addEventListener('resize', resize);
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
        tip.style.transform = `translate(${e.clientX + 14}px,${e.clientY + 14}px)`;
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
      if (hit) showPair(hit.object.userData.pk);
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
  $('zin').onclick = () => zoom(1 / 1.15);
  $('zout').onclick = () => zoom(1.15);
  $('rview').onclick = () => Object.assign(cam, CAM0);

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
    if (view !== '3d' || !call) return;
    wall += dt;
    const focus = hoverPeer || focusPeer;
    for (const L of legs) {
      if (L.mesh && L.p < 1) {
        L.p = Math.min(1, L.p + dt / 0.9);
        L.mesh.geometry.setDrawRange(0, Math.ceil(L.seg * L.p) * L.unit);
      }
      const lit = (L.mesh && L.p < 1) || (hoverPk ? L.pk === hoverPk : focus ? L.users.has(focus) : true);
      if (L.mesh) L.mesh.material = lit ? L.mat : ghostMat;
      else L.mat.opacity = lit ? 0.9 : 0.25;
    }
    for (const r of packetsRoutes) {
      for (const dir of ['a', 'b']) {
        const key = 't' + dir;
        r[key] -= dt;
        if (r[key] > 0) continue;
        const from = dir === 'a' ? r.a : r.b;
        const m = new THREE.Mesh(pGeo, pMat(colorOf(from)));
        dyn.add(m);
        packets.push({ m, route: dir === 'a' ? r.ab : r.ba, d: 0, pk: r.k, people: [r.a, r.b] });
        r[key] = (reduceMotion ? 1.3 : 0.5) + Math.random() * 0.3;
      }
    }
    for (let i = packets.length - 1; i >= 0; i--) {
      const p = packets[i];
      p.d += SPEED * dt;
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
      f.group.scale.setScalar(1 + 0.12 * f.hov);
      const bob = reduceMotion ? 0 : Math.sin(wall * 2 + f.phase) * 0.02;
      f.group.position.set(f.base.x, f.base.y + bob, f.base.z);
      f.group.rotation.y = reduceMotion ? 0 : Math.sin(wall * 0.35 + f.phase) * 0.25;
      f.head.rotation.z = Math.sin(wall * 1.3 + f.phase) * 0.06;
      f.ring.visible = hov;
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
    const w = innerWidth;
    const h = innerHeight;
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
      if (v.z > 1) {
        t.el.style.display = 'none';
        continue;
      }
      t.el.style.display = '';
      const off = t.anchor === 'top' ? 'translate(-50%, 4px)' : 'translate(-50%, -100%)';
      t.el.style.transform = `translate(${(((v.x + 1) / 2) * w).toFixed(1)}px,${(((1 - v.y) / 2) * h).toFixed(1)}px) ${off}`;
    }
  }
  requestAnimationFrame(frame);
  return { refresh, clear };
}

function render() {
  renderPicker();
  call = snap.calls.find((c) => c.room === selected) ?? null;
  renderHeader();
  const has = !!call;
  $('empty').hidden = has;
  $('side').hidden = !has;
  $('flat').hidden = !has || view !== '2d';
  document.body.classList.toggle('is2d', view === '2d' || !has);
  if (!has) {
    scene3d?.clear();
    return;
  }
  if (scene3d && view === '3d') scene3d.refresh(call);
  if (view === '2d') renderFlat();
  renderActivity();
  renderDiag();
  if (focusPeer) {
    setFocus(focusPeer, false);
  }
  if (linePair) renderLine();
}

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

setView(innerWidth < 820 || !scene3d ? '2d' : '3d');
