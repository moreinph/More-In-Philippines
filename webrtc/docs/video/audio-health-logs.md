# Reading a call's audio-health log

How to find out *why* sound cut out in a video call, from the server log, without asking anyone
in the call to export anything.

Every participant's browser reports its sound to the backend over the call's existing signalling
socket: a summary once a minute, at once when sound drops, and the moment something happens to
the microphone, the connection or the computer. The backend writes each report as plain
`[audio-health]` lines. It sends numbers only: no names, IP addresses, npubs or device labels.
Every string is checked against a short fixed pattern before it reaches the log.

Code: `src/components/Video/audioHealthReporter.ts`, `audioEventTracker.ts`,
`src/components/Utils/audioStats.ts`, `dspCutMonitor.ts` (browser);
`src-rust/src/components/websockets/audio_health.rs` (format, tests).

## Watching a call

```bash
# during the call, about 1 s behind, straight from the backend container
webrtc/scripts/audio-health-logs.sh live --room 22

# after the call, from GCP Cloud Logging (survives restarts and log rotation)
webrtc/scripts/audio-health-logs.sh call 22 --since 3h

# local backend
cargo run 2>&1 | webrtc/scripts/audio-health-logs.sh format
```

The room ID is the `room` value in the call's address bar. `--server test` points at the test VM.
The script shortens each server line to one row in your local time, adds who joined and left,
and hides gcloud's tunnel notices:

```
10:54:32          ▶ lawyer b0aa1111  joined
11:04:31  t 9m59  · lawyer b0aa1111  mic ok  firefox
11:16:25          ▶ client 9c1e77ab  joined
11:19:22  t 2m57  ✖ client 9c1e77ab  mic CUT 0.4s/3  quiet -46dB  hears b0aa1111 network-loss  loss 2.6% rtt 263ms relay
11:19:31  t24m59  ! lawyer b0aa1111  ice-state  other 9c1e77ab  state disconnected
11:20:33          ■ client 9c1e77ab  SUMMARY call 4m07  25/26 bad  cut 9.5s/48  network loss 25  worst t0m(mic)
11:20:33          ◀ client 9c1e77ab  left
```

`t` is time since that person joined. A row leaves out empty fields, the normal `direct` path and
settings at their default, and shows the browser only the first time. `✖` and red mark a problem,
`!` an event, `⏱` the session time limit. Names and full session IDs are never printed. A line
the script does not recognise is shown as the server wrote it; the field tables below describe
that raw form, which is also what Logs Explorer holds. Summaries show in bold. If `call` finds nothing, the VM's Ops Agent may not
be shipping logs: `call 22 --from-vm` reads the container instead. Both commands are read-only.

## Read the SUMMARY first

Each participant gets one line when they leave, even if their tab crashed or lost its network:

```
[audio-health] SUMMARY room=22 side=lawyer role=lawyer peer=1a2b3c4d call=48m12s | reports=48 bad_reports=6 | mic_cut_total=19.4s/97 network_loss=0 late_packets=0 glitch_no_loss=0 send_loss=0 | warn_events=mic-track-muted:2 dropped_events=0 | worst=t26m(mic) | nc=on
```

`worst=t26m(mic)` says where to look next: minute 26, and the cause was on this person's
microphone side.

## The minute lines

One line per participant per minute, per other participant they hear:

```
[audio-health] t=26m10s room=22 side=lawyer role=lawyer peer=1a2b3c4d other=9c1e77ab mic=cut hearing=ok sending=ok | loss=0.0% uplink_loss=0.0% concealed=0.3% concealed_audible=0.1% jitter=4ms late=0.0% rtt=40ms glitch=0ms path=direct | mic_cut=2350ms/14 mic_speech=31s mic_quiet_p10=-58dB | nc=on eq=on share=on muted=off browser=chrome trigger=dropout period=12s
```

| Field | Meaning |
|---|---|
| `t` | Time since this participant joined, by the server's clock |
| `side` | `lawyer` if this is the room's owner, else `client`. Decided by the server, not the browser |
| `role` | The account's own role from its login (`lawyer`, `client`, `guest`, `host`…), so a second lawyer or a guest is not just `client`. Also on EVENT, SUMMARY and `[conn]` lines |
| `mic` | What this person's **own** microphone chain did to what they said |
| `hearing` | What this person **received** from `other` |
| `sending` | What `other` reports losing of what this person **sent**. Kept out of `hearing`, so a bad uplink does not read as this person hearing badly |
| `loss` / `uplink_loss` | Packets lost coming in / reported lost going out (the number behind `sending`) |
| `concealed` | Share of played sound the browser had to invent to cover gaps, worst sample of the period |
| `concealed_audible` | The part of `concealed` invented over sound. Invented silence is inaudible, so only this counts towards a verdict |
| `jitter` | How unevenly packets arrive; a few ms is normal, 30 ms or more means they bunch up and come late |
| `late` | Packets that arrived after their moment and were thrown away, as a share of those received |
| `glitch` | Sound invented on the listener's side, not because of the network (Chrome only) |

`concealed_audible`, `jitter` and `late` read `-` from a tab loaded before they were added.
| `path` | `direct` or `relay` (through the TURN server) |
| `mic_cut` | Speech muted by noise cancellation before it was sent: total ms / number of cuts. Close to `mic_speech` for a whole minute while the person talks means noise cancellation has stopped sending sound altogether; nothing recovers that automatically, so they should turn noise cancellation off and on |
| `mic_quiet_p10` | How quiet this speaker gets (10th percentile of speech level). Below about -50 dB, noise cancellation starts cutting words |
| `trigger` | `periodic`, `dropout`, `event` or `leave` |

## Verdicts and where they point

| Verdict | Means | Points at |
|---|---|---|
| `mic=track-ended` | The microphone went away (unplugged, headset switched off) | The speaker's device; the call moves to another mic on its own, see `mic-switched` |
| `mic=cut` | Speech went in, near-silence came out | Noise cancellation (the gate or RNNoise) on the **speaker's** computer |
| `mic=no-packets-sent` | Nothing sent while not muted | The speaker's microphone or browser |
| `hearing=network-loss` | 3% or more of packets lost on the way | The network; check `path` and `rtt` |
| `hearing=late-packets` | Audible gaps (5% or more) with no loss, and `jitter` 30 ms or more or `late` 1% or more | The route, not either computer: a relay or congested link delivers packets too late to play. Check `path` and `rtt` |
| `hearing=glitch-no-loss` | Audible gaps with no loss and packets on time | The **listener's** computer (CPU); check `cpu-pressure` events |
| `sending=network-loss` | The other end lost 3% or more of what this person sent | This person's uplink; the other person's `hearing` usually agrees |

Under 3% loss Opus hides the gaps, so it is not a verdict. The 30 ms and 1% limits are judgment
calls not yet checked against our own calls; the numbers sit beside the verdict to retune them.

A cut that shows as `mic=cut` on the speaker's line, with `hearing=ok` on the listener's line, is
the speaker's noise cancellation. A silence that arrives is never a dropout on its own: the
noise gate sends pure silence whenever someone is just listening.

## Events

Written the moment they happen. Paired events carry how long the gap lasted:

```
[audio-health] EVENT t=26m04s room=22 side=lawyer role=lawyer peer=1a2b3c4d event=mic-track-muted
[audio-health] EVENT t=26m09s room=22 side=lawyer role=lawyer peer=1a2b3c4d event=mic-track-unmuted gap_ms=5100
```

| Event | Warning? | Means |
|---|---|---|
| `mic-track-muted` / `-unmuted` / `-ended` | muted, ended | The system took the microphone, a headset switched or was unplugged |
| `remote-track-muted` / `-unmuted` | muted | The other person's sound stopped arriving |
| `devices-changed` | | Audio devices changed (`audio_in`, `audio_out` counts) |
| `mic-switched` | | The call moved microphones on its own: `reason=pinned` at start (the browser's "default" was swapped for the same mic by its own id, so plugging another one in cannot move the call), `reason=unplugged` after the mic in use went away |
| `dsp-suspended` / `dsp-resumed` / `dsp-fallback-raw` | suspended, fallback | Noise cancellation stopped; fallback means the browser suspended its audio, it could not be resumed, and noise cancellation was switched off for the rest of the call; later lines read `nc=off eq=off` and still count `mic_speech`, with no cuts since nothing processes the sound |
| `playback-failed` / `playback-stalled` | yes | The listener's browser could not play the other person |
| `ice-state` | disconnected, failed | Connection state changed |
| `path-changed` | | Switched between `direct` and `relay` |
| `tab-hidden` / `tab-visible` | | The call tab went to the background and back |
| `self-muted` / `self-unmuted` | | The mute button |
| `cpu-pressure` | serious, critical | The computer is under load (Chrome only) |
| `dropped` | yes | More than 20 events in a minute; this many were not written |

## Connection lines (`[conn]`)

Who each person is connected to, and whether each link carries sound and picture. Written when a
link changes (after it has held for about 6 s), every 5 minutes, and when the person leaves. One
line per other person:

```
[conn] t=0m12s room=22 side=client role=client peer=7728950e browser=chrome/131 device=desktop signaling=open turn=yes trigger=change | other=9c1e77ab state=connected ice=connected path=direct verdict=connected-stun pair=srflx/srflx/udp cand=h1s1p0r1m1/h1s1p0r1m0 audio=send+recv video=send+recv vcodec=vp8 vdec=ok vfps=24 vfreeze=0 qlim=none vplay=ok dials=1 drops=0 offer=ours
```

The browser reports what it can see. The server adds what only it knows: everyone else in the
room. A room member the browser never mentioned gets its own `state=unseen` line.

Code: `src/components/Video/connectionReporter.ts`, `src/components/Utils/mediaFlow.ts`
(browser); `src-rust/src/components/websockets/conn_report.rs` (format, tests).

| Field | Means |
|---|---|
| `browser` | Browser name and major version. `chrome-ios`, `firefox-ios` and `edge-ios` are those apps on an iPhone. `facebook`, `instagram`, `line` and `google-app` are in-app browsers, and `ios-webview` is some other iPhone app. |
| `device` | `phone`, `tablet` or `desktop`, from the browser's own description; an iPad that calls itself a Mac counts as a tablet. `-` from a browser on a build before this field. |
| `signaling` | This person's connection to our PeerJS signaling server: `open`, `connecting` or `down`. Not `open` means they cannot be introduced to anyone. |
| `state` | `connected` means the link works. `new`, `connecting`, `disconnected`, `failed` and `closed` are the browser's link states. For the other values, see the next table. |
| `ice` | The network half of the link, for comparing with `state` |
| `turn` | In the header: whether this call was given a relay (TURN) server. `yes`, `no`, or `unknown` before the call's network settings arrived. |
| `path` | `direct` or `relay` (through our TURN server). Loss on 2026-11-24 was on relay links only. |
| `verdict` | How this link connected, or why it did not. The same answer as the on-screen diagnostics panel; see the table under "Two people in the room who never connect". It describes the latest attempt, so a `none` link can still show why the last one ended. `-` when this browser never tried. |
| `pair` | The address types the link uses, this side then theirs, then `udp` or `tcp`: `host/host/udp` is the same network, `srflx` is a public address found through STUN, `relay` is our TURN server. `-` until a pair is chosen. |
| `cand` | How many addresses each side found, this side then theirs: `h` local network, `s` public (STUN), `p` public found during the handshake, `r` relay, `m` local addresses hidden by the browser (counted inside `h`). Counts only, never the addresses. |
| `audio`, `video` | Packets actually moving to and from that person: `send+recv`, `send`, `recv`, `none` (`unknown` on the first reading) |
| `vcodec` | Video format arriving from that person: `vp8`, `vp9`, `h264` or `av1`. `-` when no video arrives, or when the browser does not say (some Firefox versions). |
| `vdec` | `ok`: this browser is turning their video into pictures. `stuck`: video arrives but nothing is played, for two readings in a row. `-`: no video arriving, for example a camera that is off. |
| `vfps` | Incoming decoded video frame rate (rounded fps), or `-` when no video is arriving. |
| `vfreeze` | Cumulative video freeze count reported by the browser on incoming video, or `-` when absent. |
| `qlim` | Outbound video quality limitation reason on this sender (`none`, `cpu`, `bandwidth`, `other`, or `-`). |
| `vplay` | DOM `<video>` playback state when remote video is arriving: `ok`, `paused`, `blank` (element missing, detached, or zero video dimensions for two readings in a row), or `-`. |
| `dials` | How many times this browser tried to call that person |
| `drops` | How many times this link entered `disconnected` or `failed` (catches brief <6 s ICE hiccups that self-heal between reports) |
| `offer` | Which side should start the call for this pair: `ours` or `theirs` |
| `room=absent` | This browser still shows someone the server no longer has in the room (a ghost) |

The level is `WARN` when `state` is not `connected`, `signaling` is not `open`, there is
`room=absent`, `vdec=stuck`, or `vplay` is `blank` or `paused`. Sound or video flow alone is never a warning: a muted microphone
or a camera that is off looks the same.

| `state` | Points to |
|---|---|
| `unseen` (server line) | The server has them in the room, but this browser never heard of them. Its room list missed them. |
| `parked` | It knows them, but it is waiting for its own PeerJS connection or camera before calling. Check `signaling`. |
| `none` | It knows them and has no call with them. If `offer=theirs`, check the other person's line for this pair. |
| `awaiting-answer` | A call came in from them and has not been answered yet |

### Checking a call's connections, step by step

The `[conn]` lines go through the same script as `[audio-health]`, and every mode picks up both.

1. **During a test call**, follow it live and leave it running:
   `webrtc/scripts/audio-health-logs.sh live --room 22 --server prod`
2. **Note the time** whenever someone says they can't see or hear another person. The `t=`
   clock is minutes since that person joined.
3. **After the call**, pull the whole call from Cloud Logging:
   `webrtc/scripts/audio-health-logs.sh call 22 --since 3h --server prod > call.log`
4. **List who is who.** Each person has one `peer=`, plus their `side` and `browser`:
   `grep '\[conn\]' call.log | grep -o 'side=[a-z]* \(role=[^ ]* \)\?peer=[^ ]* browser=[^ ]*' | sort -u`
5. **Find the problems.** Look at the warning lines first:
   `grep '\[conn\]' call.log | grep WARN`
6. **Read both ends of a pair.** Each pair has two views, A's line for B and B's line for A:
   `grep '\[conn\]' call.log | grep -E 'peer=<A>.*other=<B>|peer=<B>.*other=<A>'`
   Then use the tables above, and the two cases below, to name the cause.
7. **Line up with sound.** The same person's `[audio-health]` lines have the same `peer=`.
   A `path=relay` link with loss in `[audio-health]` and `path=relay` in `[conn]` is the same
   link.

Locally (`npm run dev`), pipe the backend's output through
`webrtc/scripts/audio-health-logs.sh format --room <id>` instead.

## Chat lines (`[chat]`)

Whether each person can message each other person in the call's encrypted chat, and where the
line stalls. Room chat goes through public Nostr relays, not our servers, so video can work while
chat stays on "Waiting for … to connect". Written on the same schedule as `[conn]`, plus once when
a line has gone a minute without opening. One line per other person, or `other=-` before the chat
has any lines:

```
[chat] t=12m04s room=22 side=lawyer role=lawyer peer=57aa1111 clock=-243s signer=ok relays=ok trigger=change | other=c9bb2222 stage=awaiting-invite verdict=awaiting-invite for=247s err=mls-handshake-timeout kp=3 welcome=0 stale=no stale_invites=2 ghosts=0
```

The browser reports its lines. The server adds `clock`: how far that browser's clock is from the
server's. A device clock more than 3 minutes off makes the other side throw away its chat
invites as stale (`STALE_ROOM_WELCOME_MAX_AGE_S` in `mlsChatSocket.ts`), and the person whose
clock is wrong sees nothing unusual. Two browsers on one machine share a clock, which is why
this never reproduces there.

Since chat started running on the server's time (`serverClock.ts`), a wrong `clock` alone no
longer stops chat: the line should still reach `open`. `clock` keeps reporting the device's real
clock so the skew stays visible. A wrong `clock` together with a stuck line now points at the
browser failing to reach the server's `/time`.

Code: `src/components/Video/chatReporter.ts`, `src/components/Utils/chatDiagnostics.ts`
(browser); `src-rust/src/components/websockets/chat_report.rs` (format, tests).

| Field | Means |
|---|---|
| `clock` | This browser's clock minus the server's, in seconds. Negative is slow. `-` when the report carried no time. |
| `signer` | Whether the browser can sign its chat key: `ok`, `refused` (the extension prompt was refused or is waiting), `missing` (nothing to sign with), `-` not known yet |
| `relays` | `ok`, or `degraded` when the chat's relay check failed. `-` not known yet. |
| `stage` | How far the line got: `engine`, `relays`, `publishing-key-package`, `awaiting-invite`, `fetching-peer-key-package`, `creating-group`, `sending-welcome`, `confirming`, `open`, `failed` |
| `verdict` | The same diagnosis as the chat's own diagnostics panel (`connected`, `awaiting-invite`, `waiting-for-peer`, `timed-out`, `relays-unreachable`, …) |
| `for` | Seconds in the current stage when the report was sent |
| `err` | The line's last error code, lower case (`mls-handshake-timeout`), `other` for anything that is not a code, `-` for none |
| `kp`, `welcome` | Attempts to fetch the other person's key, and to send them an invite |
| `stale` | `yes` when the other person's key was found but too old to use |
| `stale_invites` | Invites from the other person thrown away because they looked 3 to 30 minutes old. On a line stuck waiting for an invite, this is the clock problem caught in the act. Older invites, left on the relays by earlier calls, are not counted. |
| `ghosts` | Groups this line joined and then left because the other person never answered in them |

The level is `WARN` when `clock` is a minute or more off, `signer` is not `ok`, a line has been
short of `open` for a minute, `verdict` is `failed`, `timed-out`, `relays-unreachable` or
`peer-key-package-stale`, or `stale_invites` is above 0.

Reading a stuck pair: put both people's lines for each other side by side. A slow or fast
`clock` on one side, or `stale_invites` on the other, is the clock. `relays=degraded` or
`verdict=relays-unreachable` is a network that blocks the relays. `signer` other than `ok` is the
signing prompt. The call monitor names the cause the same way.

### Watching a call live

To see these lines as a picture instead (who is in the call, how each pair connected, which pair
failed and why), pipe the same stream, with `--raw`, into the local call monitor:
`webrtc/scripts/audio-health-logs.sh live --raw --server prod | npm run conn-monitor`, then open
<http://127.0.0.1:4646>. `--raw` keeps display names, so keep it off shared screens. Details and
how to remove it: [scripts/conn-monitor/README.md](../../scripts/conn-monitor/README.md).

### Two people in the room who never connect

As on the first join of the second call on 2026-11-24: both people sat in the room for 6 minutes
with `[audio-health] other=-`. Their `[conn]` lines show which side stopped. `signaling` other
than `open`, or `state=parked`, means the browser never reached the PeerJS signaling server.
`state=unseen` means the room list never told it about the other person. `state=none` with
`offer=ours` and `dials=0` means it should have called and did not.

When both sides did try, `verdict` names the cause. Read both lines of the pair; they should
agree.

| `verdict` | Means | Look at |
|---|---|---|
| `connected-lan` | Direct on the local network | Nothing, the best case |
| `connected-stun` | Direct across networks via STUN | Nothing, the normal case for two places |
| `connected-hairpinned` | Same network, but routed out and back | Latency; the router or Wi-Fi hides local addresses |
| `connected-relay` | Relayed through our TURN server | Expected on mobile data and strict networks; check `[audio-health]` loss |
| `connecting` | Still negotiating | Wait for the next line |
| `no-remote-candidates` | The other side sent no addresses at all | Signaling, not the network: their `signaling`, `dials` and `offer` |
| `mdns-blocked` | Only hidden local addresses, which the network will not resolve | Same-Wi-Fi pair on a network that isolates devices; TURN rescues it |
| `no-stun-reflexive` | Neither side got a public address | UDP blocked on a network, or the STUN servers unreachable |
| `symmetric-nat-or-hairpin` | Both had public addresses and still could not pair, with no relay | A strict network on one side; only a relay fixes it, so check `turn` |
| `relay-never-allocated` | Relay offered, but no relay address ever came | Our coturn: reachability, shared secret, firewall |
| `relay-allocated-still-failed` | The relay worked and the link still failed | The other person's network blocks calls outright |
| `unknown` | The counts match no known pattern | `cand` on both lines, and the panel's export |

### Can hear but can't see

Read the viewer's line for the person they can't see:

- `video=send+recv vdec=stuck`: the video arrives but their browser can't play it. Note `vcodec`
  and `browser`.
- No `recv` in `video` while the sender's line shows `send` to them: the video never reached that
  connection.
- `vdec=ok vplay=blank` or `vplay=paused`: video is decoding in WebRTC, but the tile's `<video>` element is not painting it (blank/detached or paused).

## Logs Explorer queries

`call` runs these for you; for the GCP console:

- every problem in one call: `jsonPayload.message:"[audio-health]" AND jsonPayload.message:"room=22" AND jsonPayload.message:"WARN"`
  (the level is in the shipped line in both `LOG_FORMAT`s; GCP's own severity field is not set, so
  the severity dropdown does not filter these)
- each person's verdict for a call: `jsonPayload.message:"[audio-health] SUMMARY" AND jsonPayload.message:"room=22"`
- every call where speech was cut: `jsonPayload.message:"mic=cut"`
- every connection line in one call: `jsonPayload.message:"[conn]" AND jsonPayload.message:"room=22"`
- every chat line in one call: `jsonPayload.message:"[chat]" AND jsonPayload.message:"room=22"`
- chat invites dropped as stale (a device clock is off): `jsonPayload.message:"[chat]" AND NOT jsonPayload.message:"stale_invites=0"`
- pairs that were never introduced: `jsonPayload.message:"state=unseen"`
- video arriving that could not be played: `jsonPayload.message:"vdec=stuck"`
- lining up the time warning: `jsonPayload.message:"room" AND (jsonPayload.message:"[audio-health]" OR jsonPayload.message:"time limit")`

The server's own `[session] approaching time limit` line is in the same log, so a report like
"lost sound when the remaining-time notice appeared" can be matched by time.

## Measuring the microphone chain locally

`e2e/audio-dsp-dropout.spec.ts` plays a speech clip through the real noise-cancellation chain at
normal, quiet and distant volume and reports how much speech it mutes. Make the clip with
`bash e2e/support/make-speech-fixture.sh` (or pass your own with `E2E_SPEECH_WAV`), start
`npm run dev`, then `npx playwright test e2e/audio-dsp-dropout.spec.ts`. What counts as speech
comes from the clip itself: anything 10 dB above its own background.

To compare gate settings, list them in `E2E_GATE_CANDIDATES`, for example
`E2E_GATE_CANDIDATES=current,none,o55h300f`. `current` is what ships, `none` is RNNoise with no
gate, and `o<open>h<hold>f` opens at -open dB, closes 10 dB lower, holds for hold ms, and fades
in over 5 ms and out over 80 ms.

On 2026-11-25, with 30 s of a real voice on a laptop mic, the share of speech cut was:

| Setting | Normal | Quiet (-10 dB) | Distant (-20 dB) |
|---|---|---|---|
| old gate (-45 dB, hard switch, 150 ms hold) | 22.8% | 65.6% | 72.9% |
| no gate | 3-14% | 10% | 12-16% |
| `o50h300f` | 18% | 22.6% | 72.3% |
| `o55h300f` | 14.9% | 11.9% | 62.3% |
| **`o60h300f` (shipped)** | 6-7% | 18-21% | 26-29% |
| `o60h500f` | 11.8% | 14.8% | 25.9% |

Ranges are two runs. RNNoise alone cuts 3-14%, so no gate can do better than that. The aim is for
the gate to add no more than about 3 points on top of it; at quiet volume the shipped gate still adds
8-11, so one clip is not enough to tune further. Noise in the pauses stayed within 2 dB of the old gate for every
setting. The gate is kept rather than removed because one clip from a quiet room can't show its real
job: muting leftover noise between words in a noisy room.

## Related

- [Diagnosing a video connection failure](../networking/video-connection-diagnostics.md): the
  per-browser export, for connections that never come up at all.