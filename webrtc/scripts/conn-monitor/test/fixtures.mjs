// Call log lines in the exact shapes the server writes, shared by the call monitor's tests.
// Compact tracing format unless a name says otherwise.

export const PEER_A = '22-17-0000-1111-2222-3333-4444b0aa1111';
export const PEER_B = '22-17-0000-1111-2222-3333-44449c1e77ab';

export const REGISTER_A = `2026-11-25T03:02:13.000000Z  INFO [presence] register session request peer_id="${PEER_A}" room_id="22" display_name="Atty Maria Santos"`;
export const REGISTERED_A = `2026-11-25T03:02:14.000000Z  INFO [presence] session registered peer_id="${PEER_A}" room_id="22" user_count=1 is_new_peer=true is_admin=true`;
export const REGISTER_B = `2026-11-25T03:07:01.000000Z  INFO [presence] register session request peer_id="${PEER_B}" room_id="22" display_name="Juan Cruz"`;
export const LEAVE_B = `2026-11-25T03:10:20.000000Z  INFO [presence] session unregistered peer_id="${PEER_B}" room_id="22" display_name="Juan Cruz" user_count=1 was_host=false`;
export const LEAVE_A = `2026-11-25T03:11:00.000000Z  INFO [presence] session unregistered peer_id="${PEER_A}" room_id="22" display_name="Atty Maria Santos" user_count=0 was_host=true`;

export const CONN_B_CONNECTING = '2026-11-25T03:07:10.000000Z  WARN [conn] t=0m09s room=22 side=client peer=9c1e77ab browser=chrome/131 signaling=open turn=yes trigger=change | other=b0aa1111 state=connecting ice=checking path=- verdict=connecting pair=- cand=h1s1p0r1m0/- audio=none video=none vcodec=- vdec=- dials=1 offer=ours';
export const CONN_B_CONNECTED = '2026-11-25T03:07:20.000000Z  INFO [conn] t=0m19s room=22 side=client peer=9c1e77ab browser=chrome/131 signaling=open turn=yes trigger=change | other=b0aa1111 state=connected ice=connected path=direct verdict=connected-lan pair=host/host/udp cand=h1s1p0r1m0/h1s1p0r1m0 audio=send+recv video=send+recv vcodec=vp8 vdec=ok dials=1 offer=ours';
export const CONN_A_CONNECTED = '2026-11-25T03:07:21.000000Z  INFO [conn] t=5m08s room=22 side=lawyer peer=b0aa1111 browser=firefox/133 signaling=open turn=yes trigger=change | other=9c1e77ab state=connected ice=connected path=direct verdict=connected-lan pair=host/host/udp cand=h1s1p0r1m0/h1s1p0r1m0 audio=send+recv video=send+recv vcodec=vp8 vdec=ok dials=0 offer=theirs';
export const CONN_A_UNSEEN = '2026-11-25T03:07:30.000000Z  WARN [conn] t=5m17s room=22 side=lawyer peer=b0aa1111 browser=firefox/133 signaling=open turn=yes trigger=periodic | other=7b1d8004 state=unseen';
export const CONN_ALONE = '2026-11-25T03:02:20.000000Z  INFO [conn] t=0m06s room=22 side=lawyer peer=b0aa1111 browser=firefox/133 signaling=open turn=yes trigger=change | other=-';
export const CONN_OTHER_ROOM = '2026-11-25T03:08:41.000000Z  INFO [conn] t=0m05s room=220 side=client peer=x browser=chrome/131 signaling=open turn=yes trigger=change | other=-';

export const AUDIO_A = '2026-11-25T03:08:31.000000Z  INFO [audio-health] t=13m59s room=22 side=lawyer peer=b0aa1111 other=9c1e77ab mic=ok hearing=ok | loss=0.2% uplink_loss=0.0% concealed=0.3% rtt=40ms glitch=0ms path=direct | mic_cut=- mic_speech=31s mic_quiet_p10=-58dB | nc=on eq=on share=on muted=off browser=firefox trigger=periodic period=60s';
export const AUDIO_EMPTY = '2026-11-25T03:04:31.635563Z  INFO [audio-health] t=9m59s room=22 side=lawyer peer=b0aa1111 other=- mic=ok hearing=- | - | mic_cut=- mic_quiet_p10=- | nc=on eq=on share=off muted=off browser=firefox trigger=periodic period=60s';
export const AUDIO_EVENT = '2026-11-25T03:09:04.000000Z  WARN [audio-health] EVENT t=14m32s room=22 side=lawyer peer=b0aa1111 event=mic-track-muted';
export const TIME_WARN = '2026-11-25T03:20:00.000000Z  INFO [session] approaching time limit — warning participants room_id="22"';
export const UNRELATED = '2026-11-25T03:08:42Z  INFO [ws] received text message';

/** The same [conn] line as LOG_FORMAT=json writes it. */
export const CONN_JSON = JSON.stringify({
  timestamp: '2026-11-25T03:07:20.000000Z',
  level: 'INFO',
  fields: { message: CONN_B_CONNECTED.slice(CONN_B_CONNECTED.indexOf('[conn]')) },
});
export const REGISTER_B_JSON = JSON.stringify({
  timestamp: '2026-11-25T03:07:01.000000Z',
  level: 'INFO',
  fields: { message: '[presence] register session request', peer_id: PEER_B, room_id: '22', display_name: 'Juan Cruz' },
});

// A second lawyer in someone else's room: not the owner (side=client), but a lawyer account.
export const CONN_B_ROLE = CONN_B_CONNECTED.replace('side=client peer=', 'side=client role=lawyer peer=');
export const AUDIO_B_ROLE = '2026-12-02T03:08:31.000000Z  WARN [audio-health] t=1m00s room=22 side=client role=lawyer peer=9c1e77ab other=b0aa1111 mic=ok hearing=late-packets sending=ok | loss=0.0% uplink_loss=0.0% concealed=31.0% concealed_audible=29.4% jitter=48ms late=2.1% rtt=207ms glitch=0ms path=relay | mic_cut=0ms/0 mic_speech=31s mic_quiet_p10=-58dB | nc=on eq=on share=off muted=off browser=chrome trigger=dropout period=12s';

// [chat] lines: A's clock is 4 minutes slow, so B drops A's invite and waits.
export const CHAT_A_HEAD_ONLY = '2026-11-25T03:02:22.000000Z  WARN [chat] t=0m08s room=22 side=lawyer role=lawyer peer=b0aa1111 clock=-243s signer=ok relays=ok trigger=change | other=-';
export const CHAT_A_CONFIRMING = '2026-11-25T03:07:12.000000Z  WARN [chat] t=5m00s room=22 side=lawyer role=lawyer peer=b0aa1111 clock=-243s signer=ok relays=ok trigger=change | other=9c1e77ab stage=confirming verdict=confirming-peer for=4s err=- kp=1 welcome=1 stale=no stale_invites=0 ghosts=0';
export const CHAT_B_WAITING = '2026-11-25T03:07:12.000000Z  INFO [chat] t=0m11s room=22 side=client role=client peer=9c1e77ab clock=1s signer=ok relays=ok trigger=change | other=b0aa1111 stage=awaiting-invite verdict=awaiting-invite for=5s err=- kp=0 welcome=0 stale=no stale_invites=1 ghosts=0';
export const CHAT_B_STUCK = '2026-11-25T03:08:10.000000Z  WARN [chat] t=1m09s room=22 side=client role=client peer=9c1e77ab clock=1s signer=ok relays=ok trigger=change | other=b0aa1111 stage=awaiting-invite verdict=awaiting-invite for=63s err=mls-handshake-timeout kp=0 welcome=0 stale=no stale_invites=2 ghosts=0';
export const CHAT_A_OPEN = '2026-11-25T03:09:30.000000Z  INFO [chat] t=7m18s room=22 side=lawyer role=lawyer peer=b0aa1111 clock=0s signer=ok relays=ok trigger=change | other=9c1e77ab stage=open verdict=connected for=2s err=- kp=1 welcome=1 stale=no stale_invites=0 ghosts=0';
export const CHAT_B_OPEN = '2026-11-25T03:09:31.000000Z  INFO [chat] t=2m30s room=22 side=client role=client peer=9c1e77ab clock=1s signer=ok relays=ok trigger=change | other=b0aa1111 stage=open verdict=connected for=1s err=- kp=0 welcome=0 stale=no stale_invites=2 ghosts=0';
export const CHAT_B_LEAVE = '2026-11-25T03:10:19.000000Z  INFO [chat] t=3m18s room=22 side=client role=client peer=9c1e77ab clock=1s signer=ok relays=ok trigger=leave | other=b0aa1111 stage=open verdict=connected for=49s err=- kp=0 welcome=0 stale=no stale_invites=2 ghosts=0';
export const CONN_B_DEVICE = CONN_B_CONNECTED.replace('browser=chrome/131 signaling=', 'browser=samsung/27 device=phone signaling=');
