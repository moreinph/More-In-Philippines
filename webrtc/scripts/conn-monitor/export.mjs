// Saves the Diagnostics lines on screen as a text or JSON file to attach to a ticket.
// It fails as an empty file, lines the filter should have hidden, or a name in the file.
// This runs when the user picks Export, then Text file or JSON file. Shared with the page.

/** One row per line: time (or `-`), level, then the server's line unchanged. */
export function exportText(lines) {
  return lines.map((l) => `${l.at ?? '-'} ${l.warn ? 'WARN' : 'INFO'} ${l.text}`).join('\n') + '\n';
}

const FIELD = /([a-z_][a-z0-9_]*)=("((?:[^"\\]|\\.)*)"|[^\s|]+)/g;

function parseFields(text) {
  const out = {};
  for (const m of String(text ?? '').matchAll(FIELD)) {
    out[m[1]] = m[3] !== undefined ? m[3].replace(/\\(.)/g, '$1') : m[2];
  }
  return out;
}

/** Stable key for collapsing identical consecutive `trigger=periodic` heartbeats per pair. */
function periodicKey(fields) {
  return Object.entries(fields)
    .filter(([k]) => k !== 't' && k !== 'trigger')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
}

function summarizeCall(call) {
  if (!call) return null;
  const participants = (call.people ?? []).map((p) => ({
    peer: p.peer,
    side: p.side ?? null,
    role: p.role ?? null,
    browser: p.browser ?? null,
    device: p.device ?? null,
    clockS: p.clockS ?? null,
    signer: p.signer ?? null,
    relays: p.relays ?? null,
    joinedAt: p.joinedAt ?? null,
    leftAt: p.leftAt ?? null,
  }));
  const links = (call.links ?? []).map((l) => ({
    from: l.from,
    to: l.to,
    state: l.state ?? null,
    kind: l.kind ?? null,
    path: l.path ?? null,
    verdict: l.verdict ?? null,
    pair: l.pair ?? null,
    rttMs: l.rttMs ?? null,
    peakRttMs: l.peakRttMs ?? null,
    lossPct: l.lossPct ?? null,
    peakLossPct: l.peakLossPct ?? null,
  }));
  const chat = (call.chat ?? []).map((c) => ({
    from: c.from,
    to: c.to,
    at: c.at ?? null,
    stage: c.stage ?? null,
    verdict: c.verdict ?? null,
    forS: c.forS ?? null,
    err: c.err ?? null,
    staleInvites: c.staleInvites ?? null,
  }));
  const activity = (call.activity ?? []).map((a) => {
    const out = { at: a.at ?? null, kind: a.kind };
    if (a.peer) out.peer = a.peer;
    if (a.other) out.other = a.other;
    if (a.state) out.state = a.state;
    if (a.verdict) out.verdict = a.verdict;
    return out;
  });
  return {
    startedAt: call.startedAt ?? null,
    endedAt: call.endedAt ?? null,
    openWarnings: call.openWarnings ?? 0,
    chatStuck: call.chatStuck ?? 0,
    participants,
    links,
    chat,
    activity,
  };
}

/** Only the raw lines, parsed fields, and short peer ids go in: names stay on the screen that showed them. */
export function exportJson(room, filter, scope, lines, call = null) {
  const exported = [];
  const byPeer = new Map();
  let collapsedPeriodic = 0;

  for (const l of lines) {
    const fields = parseFields(l.text);
    // A person's [chat] and [conn] heartbeats interleave; each collapses only against its own kind.
    const peer = `${String(l.text).startsWith('[chat]') ? 'chat' : 'conn'}:${fields.peer ?? ''}`;
    const other = fields.other ?? '';
    const level = l.warn ? 'WARN' : 'INFO';
    const entry = { at: l.at ?? null, level, text: l.text, fields };
    if (fields.trigger === 'periodic') {
      let p = byPeer.get(peer);
      if (!p) byPeer.set(peer, (p = { t: null, prev: new Set(), cur: new Set(), runs: new Map() }));
      if (p.t !== fields.t) {
        p.prev = p.cur;
        p.cur = new Set();
        p.t = fields.t;
      }
      p.cur.add(other);
      // A pair missing from this person's previous heartbeat was broken in between: a
      // "still alone" either side of a whole conversation once collapsed into one entry,
      // as if the lawyer had been alone throughout.
      if (!p.prev.has(other)) p.runs.delete(other);
      const key = periodicKey(fields);
      const run = p.runs.get(other);
      if (run && run.key === key && run.entry.level === level) {
        run.entry.repeatCount = (run.entry.repeatCount ?? 1) + 1;
        run.entry.lastAt = l.at ?? null;
        collapsedPeriodic += 1;
        continue;
      }
      p.runs.set(other, { key, entry });
    } else {
      byPeer.delete(peer);
    }
    exported.push(entry);
  }

  const summary = {
    totalLines: lines.length,
    warnLines: lines.filter((l) => l.warn).length,
    collapsedPeriodic,
    ...(summarizeCall(call) ?? {}),
  };

  return JSON.stringify({
    room,
    exportedAt: new Date().toISOString(),
    filter,
    scope: scope ?? null,
    summary,
    lines: exported,
  }, null, 2);
}

const safe = (s) => String(s).replace(/[^A-Za-z0-9-]/g, '');

export function fileName(room, scope, level, ext) {
  const who = scope ? '-' + scope.split('|').map(safe).filter(Boolean).join('-') : '';
  return `conn-room${safe(room)}${who}${level === 'warn' ? '-warnings' : ''}.${ext}`;
}
