# Call monitor

A live picture of a video call, drawn from the server log: who is in the call, how each pair is
connected (same network, direct, or through the relay), which pairs failed and why, plus delay and
loss; and beside it, whose encrypted chat is open and why a stuck one is stuck (a device clock off,
relays blocked, or the signing prompt). Each picture is a 3D map or a 2D health view, either can
be hidden with Show, and the raw `[conn]` and `[chat]` lines can be exported.

It is a temporary diagnostic that runs only on your computer. It changes nothing in the app and is
never deployed.

## Run it

From `webrtc/`, the quickest test is one command that starts the whole app (like `npm run dev`)
with the backend feeding the monitor, and opens the monitor page:

```bash
npm run conn-monitor:local
```

Then start a session in the app and join it from two or three browser windows. Ctrl-C stops
everything. It refuses to start if one of the app's ports is already taken.

Or pipe any log stream in yourself:

```bash
# A call on prod, live (needs gcloud access to the VM, like audio-health-logs.sh)
scripts/audio-health-logs.sh live --raw --server prod | npm run conn-monitor

# The test server, or one room only
scripts/audio-health-logs.sh live --raw --server test --room 22 | npm run conn-monitor

# A call that already ended (Cloud Logging); the page shows how it ended up
scripts/audio-health-logs.sh call 22 --raw --since 3h --server prod | npm run conn-monitor

# Your local backend: pipe its output in
<command that runs the backend> 2>&1 | npm run conn-monitor
```

Then open <http://127.0.0.1:4646>. Set `PORT=4647` if 4646 is taken. Ctrl-C stops it.

The page updates as lines arrive. A `[conn]` line is written when a link changes (after it holds
about 6 s), every 5 minutes, and when someone leaves; a `[chat]` line on the same schedule, plus
once when a chat line has gone a minute without opening. Between reports the page keeps counting
how long a chat has been stuck. Delay and loss come from the sound reports,
about once a minute. "Input ended" means the log stream stopped (a finished `call` read, or the
backend exited); what was received stays on screen and can still be exported.

## What it reads

| Log line | Gives |
|---|---|
| `[presence] register session request` | the person's display name |
| `[presence] session registered` / `unregistered` | lawyer or client before a report arrives; leaving |
| `[conn] …` | each person's view of every link: state, path, verdict, address types, counts; browser and device |
| `[chat] …` | each person's chat line to every other: stage, how long, errors; their clock offset, signer and relays |
| `[audio-health] … other=` | delay (`rtt`), loss and screen sharing per link |
| `approaching time limit` / `time limit reached` | the session clock, in Activity |

How to read the fields: [docs/video/audio-health-logs.md](../../docs/video/audio-health-logs.md).
Homes in 3D are a guess: people whose link is LAN share a home; everyone else gets their own.

## Privacy

`--raw` keeps display names, which the default `audio-health-logs.sh` output removes. The monitor
holds them in memory only, answers only on 127.0.0.1 to a localhost address, and writes nothing to
disk. Exports contain only the raw `[conn]` and `[chat]` lines and short peer ids, never names, so a file can go
into a ticket. Keep the page itself off shared screens.

## Tests

```bash
npm run conn-monitor:test                 # parser, call state, export, local server
bash scripts/tests/audio-health-logs.test.sh raw
```

## Removing it

Delete this folder, the three `conn-monitor` scripts in `package.json`, the `--raw` option in
`scripts/audio-health-logs.sh` (with its `t_raw_*` tests), and the "Watching a call live" section in
`docs/video/audio-health-logs.md`.
