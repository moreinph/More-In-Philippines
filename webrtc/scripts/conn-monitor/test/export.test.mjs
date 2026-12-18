// Checks the call monitor's exported files: only the shown lines, never a person's name.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLine } from '../parse.mjs';
import { createState, apply, snapshot } from '../state.mjs';
import { exportText, exportJson, fileName } from '../export.mjs';
import * as F from './fixtures.mjs';

function buildCall() {
  const s = createState();
  for (const l of [F.REGISTER_A, F.REGISTER_B, F.CONN_B_CONNECTING, F.CONN_B_CONNECTED, F.CONN_A_CONNECTED, F.AUDIO_A, F.LEAVE_B]) {
    apply(s, parseLine(l));
  }
  return snapshot(s).calls[0];
}

function lines() {
  return buildCall().lines;
}

test('text_has_only_shown_lines_with_level', () => {
  const shown = lines().filter((l) => l.warn);
  const out = exportText(shown);
  const rows = out.trimEnd().split('\n');
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^2026-11-25T03:07:10\.000000Z WARN \[conn\] t=0m09s /);
  assert.ok(out.endsWith('\n'));
});

test('text_marks_unknown_time', () => {
  assert.match(exportText([{ at: null, warn: false, text: '[conn] t=0m01s room=1' }]), /^- INFO \[conn\]/);
});

test('json_has_no_names', () => {
  const call = buildCall();
  const out = exportJson('22', 'all', '9c1e77ab|b0aa1111', call.lines, call);
  assert.ok(!out.includes('Juan'));
  assert.ok(!out.includes('Maria'));
  const j = JSON.parse(out);
  assert.equal(j.room, '22');
  assert.equal(j.filter, 'all');
  assert.equal(j.scope, '9c1e77ab|b0aa1111');
  assert.equal(j.lines.length, 3);
  assert.deepEqual(Object.keys(j.lines[0]).sort(), ['at', 'fields', 'level', 'text']);
  assert.equal(j.lines[0].level, 'WARN');
  assert.equal(j.lines[0].fields.state, 'connecting');
  assert.equal(j.summary.totalLines, 3);
  assert.equal(j.summary.warnLines, 1);
  assert.equal(j.summary.collapsedPeriodic, 0);
  assert.equal(j.summary.participants.length, 2);
  assert.equal(j.summary.links.find((l) => l.from === 'b0aa1111').peakRttMs, 40);
  assert.ok(j.summary.activity.some((a) => a.kind === 'left' && a.peer === '9c1e77ab'));
});

test('json_collapses_unchanged_consecutive_periodic_heartbeats', () => {
  const p1 = F.CONN_B_CONNECTED.replace('trigger=change', 'trigger=periodic');
  const p2 = p1.replace('03:07:20', '03:12:20').replace('t=0m19s', 't=5m19s');
  const p3 = p1.replace('03:07:20', '03:17:20').replace('t=0m19s', 't=10m19s');
  const s = createState();
  for (const l of [F.CONN_B_CONNECTED, p1, p2, p3]) apply(s, parseLine(l));
  const j = JSON.parse(exportJson('22', 'all', null, snapshot(s).calls[0].lines));
  assert.equal(j.summary.totalLines, 4);
  assert.equal(j.summary.collapsedPeriodic, 2);
  assert.equal(j.lines.length, 2);
  assert.equal(j.lines[1].repeatCount, 3);
  assert.equal(j.lines[1].lastAt, '2026-11-25T03:17:20.000000Z');
});

test('json_does_not_collapse_heartbeats_with_someone_joining_and_leaving_between', () => {
  const aloneAt = (ts, t) => F.CONN_ALONE.replace('03:02:20', ts).replace('t=0m06s', t).replace('trigger=change', 'trigger=periodic');
  const withB = F.CONN_A_CONNECTED.replace('03:07:21', '03:07:30').replace('t=5m08s', 't=5m06s').replace('trigger=change', 'trigger=periodic');
  const s = createState();
  for (const l of [aloneAt('03:02:30', 't=0m06s'), withB, aloneAt('03:12:30', 't=10m06s')]) apply(s, parseLine(l));
  const j = JSON.parse(exportJson('22', 'all', null, snapshot(s).calls[0].lines));
  assert.equal(j.summary.collapsedPeriodic, 0);
  assert.equal(j.lines.length, 3);
  assert.ok(j.lines.every((l) => l.repeatCount === undefined));
});

test('json_still_collapses_each_pair_in_a_three_person_call', () => {
  const at = (line, ts, t) => line.replace(/^\S+/, ts).replace(/t=\S+/, t).replace('trigger=change', 'trigger=periodic');
  const toC = F.CONN_A_CONNECTED.replace('other=9c1e77ab', 'other=7b1d8004');
  const ticks = [['2026-11-25T03:10:00.000000Z', 't=8m00s'], ['2026-11-25T03:15:00.000000Z', 't=13m00s'], ['2026-11-25T03:20:00.000000Z', 't=18m00s']];
  const s = createState();
  for (const [ts, t] of ticks) for (const l of [F.CONN_A_CONNECTED, toC]) apply(s, parseLine(at(l, ts, t)));
  const j = JSON.parse(exportJson('22', 'all', null, snapshot(s).calls[0].lines));
  assert.equal(j.lines.length, 2);
  assert.deepEqual(j.lines.map((l) => l.repeatCount), [3, 3]);
});

test('json_carries_chat_lines_and_chat_summary_without_names', () => {
  const s = createState();
  for (const l of [F.REGISTER_A, F.REGISTER_B, F.CONN_B_DEVICE, F.CHAT_A_HEAD_ONLY, F.CHAT_A_CONFIRMING, F.CHAT_B_STUCK]) apply(s, parseLine(l));
  const call = snapshot(s).calls[0];
  const out = exportJson('22', 'all', null, call.lines, call);
  assert.ok(!out.includes('Juan') && !out.includes('Maria'));
  const j = JSON.parse(out);
  assert.equal(j.lines.filter((l) => l.text.startsWith('[chat] ')).length, 3);
  assert.equal(j.summary.chatStuck, 1);
  const ba = j.summary.chat.find((c) => c.from === '9c1e77ab');
  assert.deepEqual(ba, { from: '9c1e77ab', to: 'b0aa1111', at: '2026-11-25T03:08:10.000000Z', stage: 'awaiting-invite', verdict: 'awaiting-invite', forS: 63, err: 'mls-handshake-timeout', staleInvites: 2 });
  const a = j.summary.participants.find((p) => p.peer === 'b0aa1111');
  assert.equal(a.clockS, -243);
  assert.equal(a.signer, 'ok');
  assert.equal(j.summary.participants.find((p) => p.peer === '9c1e77ab').device, 'phone');
  assert.ok(j.summary.activity.some((x) => x.kind === 'chat' && x.state === 'stuck'));
});

test('json_collapses_chat_and_conn_heartbeats_of_one_pair_separately', () => {
  const at = (line, ts, t) => line.replace(/^\S+/, ts).replace(/t=\S+/, t).replace('trigger=change', 'trigger=periodic');
  const ticks = [['2026-11-25T03:10:00.000000Z', 't=8m00s'], ['2026-11-25T03:15:00.000000Z', 't=13m00s'], ['2026-11-25T03:20:00.000000Z', 't=18m00s']];
  const s = createState();
  for (const [ts, t] of ticks) for (const l of [F.CONN_A_CONNECTED, F.CHAT_A_OPEN]) apply(s, parseLine(at(l, ts, t)));
  const j = JSON.parse(exportJson('22', 'all', null, snapshot(s).calls[0].lines));
  assert.equal(j.lines.length, 2);
  assert.deepEqual(j.lines.map((l) => l.repeatCount), [3, 3]);
});

test('file_name_reflects_scope_and_filter', () => {
  assert.equal(fileName('22', null, 'all', 'txt'), 'conn-room22.txt');
  assert.equal(fileName('22', '9c1e77ab|b0aa1111', 'warn', 'json'), 'conn-room22-9c1e77ab-b0aa1111-warnings.json');
  assert.equal(fileName('22', '9c1e77ab', 'all', 'txt'), 'conn-room22-9c1e77ab.txt');
  assert.equal(fileName('2/2', '../x', 'all', 'txt'), 'conn-room22-x.txt');
});
