// Checks that the call monitor reads every server log line shape it relies on, and ignores the rest.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLine, shortId } from '../parse.mjs';
import * as F from './fixtures.mjs';

test('parses_compact_conn_line', () => {
  const e = parseLine(F.CONN_B_CONNECTED);
  assert.equal(e.kind, 'conn');
  assert.equal(e.at, '2026-11-25T03:07:20.000000Z');
  assert.equal(e.room, '22');
  assert.equal(e.peer, '9c1e77ab');
  assert.equal(e.side, 'client');
  assert.equal(e.browser, 'chrome/131');
  assert.equal(e.other, 'b0aa1111');
  assert.equal(e.fields.state, 'connected');
  assert.equal(e.fields.verdict, 'connected-lan');
  assert.equal(e.fields.pair, 'host/host/udp');
  assert.equal(e.head.signaling, 'open');
  assert.equal(e.head.turn, 'yes');
  assert.equal(e.text, F.CONN_B_CONNECTED.slice(F.CONN_B_CONNECTED.indexOf('[conn]')));
  assert.equal(e.warn, false);
});

test('parses_conn_line_with_no_other_and_unseen', () => {
  assert.equal(parseLine(F.CONN_ALONE).other, null);
  const u = parseLine(F.CONN_A_UNSEEN);
  assert.equal(u.other, '7b1d8004');
  assert.equal(u.fields.state, 'unseen');
  assert.equal(u.warn, true);
});

test('parses_json_conn_line', () => {
  const e = parseLine(F.CONN_JSON);
  assert.equal(e.kind, 'conn');
  assert.equal(e.at, '2026-11-25T03:07:20.000000Z');
  assert.equal(e.level, 'INFO');
  assert.equal(e.other, 'b0aa1111');
  assert.equal(e.fields.verdict, 'connected-lan');
});

test('parses_bare_gcloud_message', () => {
  const bare = F.CONN_B_CONNECTING.slice(F.CONN_B_CONNECTING.indexOf('[conn]'));
  const e = parseLine(bare);
  assert.equal(e.kind, 'conn');
  assert.equal(e.at, null);
  assert.equal(e.level, null);
  // No level in the line: the server's own warning rule decides.
  assert.equal(e.warn, true);
});

test('parses_register_request_name_compact_and_json', () => {
  for (const line of [F.REGISTER_B, F.REGISTER_B_JSON]) {
    const e = parseLine(line);
    assert.equal(e.kind, 'join');
    assert.equal(e.room, '22');
    assert.equal(e.peer, '9c1e77ab');
    assert.equal(e.name, 'Juan Cruz');
  }
});

test('parses_registered_is_admin', () => {
  const e = parseLine(F.REGISTERED_A);
  assert.equal(e.kind, 'registered');
  assert.equal(e.peer, 'b0aa1111');
  assert.equal(e.isAdmin, true);
});

test('parses_unregistered', () => {
  const e = parseLine(F.LEAVE_B);
  assert.equal(e.kind, 'leave');
  assert.equal(e.room, '22');
  assert.equal(e.peer, '9c1e77ab');
  assert.equal(e.at, '2026-11-25T03:10:20.000000Z');
});

test('parses_audio_health_other_line_rtt_loss_share', () => {
  const e = parseLine(F.AUDIO_A);
  assert.equal(e.kind, 'audio');
  assert.equal(e.peer, 'b0aa1111');
  assert.equal(e.other, '9c1e77ab');
  assert.equal(e.rttMs, 40);
  assert.equal(e.lossPct, 0.2);
  assert.equal(e.share, true);
  assert.equal(e.side, 'lawyer');
  const empty = parseLine(F.AUDIO_EMPTY);
  assert.equal(empty.other, null);
  assert.equal(empty.rttMs, null);
  assert.equal(empty.share, false);
});

test('parses_role_on_audio_and_conn_lines_and_null_without_it', () => {
  assert.equal(parseLine(F.CONN_B_ROLE).role, 'lawyer');
  assert.equal(parseLine(F.AUDIO_B_ROLE).role, 'lawyer');
  assert.equal(parseLine(F.CONN_B_CONNECTED).role, null);
  assert.equal(parseLine(F.AUDIO_A).role, null);
});

test('parses_time_limit_line', () => {
  const e = parseLine(F.TIME_WARN);
  assert.equal(e.kind, 'clock');
  assert.equal(e.room, '22');
  assert.equal(e.state, 'approaching');
});

test('takes_level_from_tracing_prefix', () => {
  assert.equal(parseLine(F.CONN_B_CONNECTING).level, 'WARN');
  assert.equal(parseLine(F.CONN_B_CONNECTED).level, 'INFO');
});

test('strips_terminal_colour_codes', () => {
  const coloured = F.REGISTER_B
    .replace('2026-11-25T03:07:01.000000Z', '\x1b[2m2026-11-25T03:07:01.000000Z\x1b[0m')
    .replace(' INFO ', ' \x1b[32m INFO\x1b[0m ')
    .replace('display_name=', '\x1b[3mdisplay_name\x1b[0m\x1b[2m=\x1b[0m');
  const e = parseLine(coloured);
  assert.equal(e.kind, 'join');
  assert.equal(e.at, '2026-11-25T03:07:01.000000Z');
  assert.equal(e.level, 'INFO');
  assert.equal(e.name, 'Juan Cruz');
});

test('short_id_matches_server_validation_and_trailing_slice', () => {
  assert.equal(shortId('12345-1733050000000-0f8fad5b-d9cb-469f-a165-70867728950e'), '7728950e');
  assert.equal(shortId('abc123'), 'abc123');
  assert.equal(shortId(''), '?');
  assert.equal(shortId('npub1qyzzhe7gnjfnwyfthzazfw'), '?');
  assert.equal(shortId('10.0.0.7 npub1abc'), '?');
  assert.equal(shortId('peer_with_underscore'), '?');
});

test('ignores_unrelated_lines', () => {
  for (const line of [F.UNRELATED, F.AUDIO_EVENT, '', '   ', '{not json', '[conn] t=0m01s', 'random text']) {
    assert.equal(parseLine(line), null, line);
  }
});

test('parses_chat_line_with_clock_and_counts', () => {
  const e = parseLine(F.CHAT_B_STUCK);
  assert.equal(e.kind, 'chat');
  assert.equal(e.room, '22');
  assert.equal(e.peer, '9c1e77ab');
  assert.equal(e.side, 'client');
  assert.equal(e.role, 'client');
  assert.equal(e.other, 'b0aa1111');
  assert.equal(e.clockS, 1);
  assert.equal(e.signer, 'ok');
  assert.equal(e.relays, 'ok');
  assert.equal(e.trigger, 'change');
  assert.deepEqual(e.fields, { stage: 'awaiting-invite', verdict: 'awaiting-invite', forS: 63, err: 'mls-handshake-timeout', kp: 0, welcome: 0, stale: 'no', staleInvites: 2, ghosts: 0 });
  assert.equal(e.text, F.CHAT_B_STUCK.slice(F.CHAT_B_STUCK.indexOf('[chat]')));
  assert.equal(e.warn, true);
});

test('parses_chat_head_only_and_negative_clock', () => {
  const e = parseLine(F.CHAT_A_HEAD_ONLY);
  assert.equal(e.kind, 'chat');
  assert.equal(e.other, null);
  assert.equal(e.clockS, -243);
  assert.equal(e.fields.stage, undefined);
});

test('chat_line_without_level_falls_back_to_the_server_warn_rule', () => {
  const strip = (l) => l.slice(l.indexOf('[chat]'));
  assert.equal(parseLine(strip(F.CHAT_B_WAITING)).warn, true, 'a stale invite warns');
  assert.equal(parseLine(strip(F.CHAT_A_OPEN)).warn, false);
  assert.equal(parseLine(strip(F.CHAT_A_HEAD_ONLY)).warn, true, 'a slow clock warns');
  assert.equal(parseLine(strip(F.CHAT_B_STUCK)).warn, true);
  const mismatch = parseLine(strip(F.CHAT_A_OPEN).replace('signer=ok', 'signer=mismatch'));
  assert.equal(mismatch.signer, 'mismatch');
  assert.equal(mismatch.warn, true, 'a mismatched signer warns');
});

test('chat_clock_dash_is_unknown', () => {
  const e = parseLine(F.CHAT_A_OPEN.replace('clock=0s', 'clock=-'));
  assert.equal(e.clockS, null);
});

test('reads_device_from_conn_head', () => {
  assert.equal(parseLine(F.CONN_B_DEVICE).device, 'phone');
  assert.equal(parseLine(F.CONN_B_CONNECTED).device, null);
});
