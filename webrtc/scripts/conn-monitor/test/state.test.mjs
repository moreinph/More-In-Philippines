// Checks how the call monitor builds each call's people, links, feed and activity from log events.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLine } from '../parse.mjs';
import { createState, apply, snapshot, MAX_LINES } from '../state.mjs';
import * as F from './fixtures.mjs';

function feed(...lines) {
  const s = createState();
  for (const l of lines) apply(s, parseLine(l));
  return s;
}
const call = (s, room = '22') => snapshot(s).calls.find((c) => c.room === room);
const person = (c, peer) => c.people.find((p) => p.peer === peer);
const link = (c, from, to) => c.links.find((l) => l.from === from && l.to === to);

test('join_then_conn_names_the_person', () => {
  const c = call(feed(F.REGISTER_B, F.CONN_B_CONNECTED));
  const b = person(c, '9c1e77ab');
  assert.equal(b.name, 'Juan Cruz');
  assert.equal(b.side, 'client');
  assert.equal(b.browser, 'chrome/131');
  // The other end is known only by its short id until its own lines arrive.
  assert.equal(person(c, 'b0aa1111').name, null);
});

test('registered_is_admin_sets_side_until_a_report_says_otherwise', () => {
  let c = call(feed(F.REGISTER_A, F.REGISTERED_A));
  assert.equal(person(c, 'b0aa1111').side, 'lawyer');
  c = call(feed(F.REGISTER_B, F.REGISTERED_A.replaceAll(F.PEER_A, F.PEER_B), F.CONN_B_CONNECTED));
  assert.equal(person(c, '9c1e77ab').side, 'client');
});

test('conn_keeps_latest_link_per_direction', () => {
  const c = call(feed(F.CONN_B_CONNECTING, F.CONN_B_CONNECTED, F.CONN_A_CONNECTED));
  assert.equal(c.links.length, 2);
  assert.equal(link(c, '9c1e77ab', 'b0aa1111').state, 'connected');
  assert.equal(link(c, 'b0aa1111', '9c1e77ab').offer, 'theirs');
  assert.equal(link(c, '9c1e77ab', 'b0aa1111').kind, 'lan');
  assert.equal(c.lines.length, 3);
  assert.deepEqual(c.lines.map((l) => l.warn), [true, false, false]);
  assert.ok(c.lines[0].text.startsWith('[conn] t=0m09s'));
});

test('link_kind_follows_verdict', () => {
  const stun = F.CONN_B_CONNECTED.replace('verdict=connected-lan pair=host/host/udp', 'verdict=connected-stun pair=srflx/srflx/udp');
  const relay = F.CONN_B_CONNECTED.replace('path=direct verdict=connected-lan pair=host/host/udp', 'path=relay verdict=connected-relay pair=relay/srflx/tcp');
  const failed = F.CONN_B_CONNECTING.replace('state=connecting', 'state=failed').replace('verdict=connecting', 'verdict=relay-never-allocated');
  assert.equal(link(call(feed(stun)), '9c1e77ab', 'b0aa1111').kind, 'stun');
  const r = link(call(feed(relay)), '9c1e77ab', 'b0aa1111');
  assert.equal(r.kind, 'relay');
  assert.equal(r.proto, 'tcp');
  assert.equal(link(call(feed(F.CONN_B_CONNECTING)), '9c1e77ab', 'b0aa1111').kind, 'connecting');
  assert.equal(link(call(feed(failed)), '9c1e77ab', 'b0aa1111').kind, 'failed');
});

test('lines_ring_caps_at_500', () => {
  const s = createState();
  for (let i = 0; i < MAX_LINES + 20; i++) apply(s, parseLine(F.CONN_B_CONNECTING.replace('dials=1', `dials=${i}`)));
  const c = call(s);
  assert.equal(c.lines.length, MAX_LINES);
  assert.ok(c.lines.at(-1).text.includes(`dials=${MAX_LINES + 19}`));
  assert.ok(c.lines[0].text.includes('dials=20 '));
});

test('audio_sets_rtt_and_loss_on_link', () => {
  const c = call(feed(F.CONN_A_CONNECTED, F.AUDIO_A));
  const l = link(c, 'b0aa1111', '9c1e77ab');
  assert.equal(l.rttMs, 40);
  assert.equal(l.lossPct, 0.2);
  assert.equal(person(c, 'b0aa1111').sharing, true);
});

test('role_from_either_line_is_kept_beside_side', () => {
  const c = call(feed(F.CONN_B_ROLE));
  assert.equal(person(c, '9c1e77ab').side, 'client');
  assert.equal(person(c, '9c1e77ab').role, 'lawyer');
  assert.equal(person(call(feed(F.AUDIO_B_ROLE)), '9c1e77ab').role, 'lawyer');
});

test('audio_before_any_conn_line_still_shows_once_the_link_exists', () => {
  const c = call(feed(F.AUDIO_A, F.CONN_A_CONNECTED));
  assert.equal(link(c, 'b0aa1111', '9c1e77ab').rttMs, 40);
});

test('leave_sets_left_at_and_ends_room_when_empty', () => {
  let c = call(feed(F.REGISTER_A, F.REGISTER_B, F.LEAVE_B));
  assert.equal(person(c, '9c1e77ab').leftAt, '2026-11-25T03:10:20.000000Z');
  assert.equal(c.endedAt, null);
  c = call(feed(F.REGISTER_A, F.REGISTER_B, F.LEAVE_B, F.LEAVE_A));
  assert.equal(c.endedAt, '2026-11-25T03:11:00.000000Z');
  c = call(feed(F.REGISTER_A, F.REGISTER_B, F.LEAVE_B, F.LEAVE_A, F.REGISTER_B.replace('03:07:01', '03:12:00')));
  assert.equal(c.endedAt, null, 'a rejoin reopens the call');
});

test('unseen_and_unconnected_count_as_open_warnings', () => {
  assert.equal(call(feed(F.CONN_B_CONNECTED, F.CONN_A_CONNECTED)).openWarnings, 0);
  assert.equal(call(feed(F.CONN_B_CONNECTING, F.CONN_A_CONNECTED, F.CONN_A_UNSEEN)).openWarnings, 2);
  // A person who left no longer counts against the call.
  assert.equal(call(feed(F.REGISTER_B, F.CONN_B_CONNECTING, F.LEAVE_B)).openWarnings, 0);
});

test('activity_records_link_state_changes_only', () => {
  const c = call(feed(F.REGISTER_B, F.CONN_B_CONNECTING, F.CONN_B_CONNECTING, F.CONN_B_CONNECTED, F.LEAVE_B, F.TIME_WARN));
  assert.deepEqual(
    c.activity.map((a) => [a.kind, a.state ?? null]),
    [['joined', null], ['link', 'connecting'], ['link', 'connected'], ['left', null], ['clock', 'approaching']],
  );
});

test('rooms_stay_apart', () => {
  const s = feed(F.CONN_B_CONNECTED, F.CONN_OTHER_ROOM);
  assert.deepEqual(snapshot(s).calls.map((c) => c.room).sort(), ['22', '220']);
  assert.equal(call(s).lines.length, 1);
});

test('homes_group_lan_pairs_only', () => {
  const third = '2026-11-25T03:07:40.000000Z  INFO [conn] t=0m10s room=22 side=client peer=55aa66bb browser=chrome/131 signaling=open turn=yes trigger=change | other=b0aa1111 state=connected ice=connected path=direct verdict=connected-stun pair=srflx/srflx/udp cand=h1s1p0r1m0/h1s1p0r1m0 audio=send+recv video=send+recv vcodec=vp8 vdec=ok dials=1 offer=ours';
  const homes = call(feed(F.REGISTER_A, F.REGISTER_B, F.CONN_B_CONNECTED, third)).homes;
  assert.equal(homes.length, 2);
  assert.deepEqual(homes.find((h) => h.includes('b0aa1111')).sort(), ['9c1e77ab', 'b0aa1111']);
  assert.deepEqual(homes.find((h) => h.includes('55aa66bb')), ['55aa66bb']);
});

test('snapshot_reports_input_state', () => {
  const s = createState();
  assert.equal(snapshot(s).input, 'live');
  s.input = 'ended';
  assert.equal(snapshot(s).input, 'ended');
});
