# Marmot/MLS Web Chat: Architecture, Implementation, Security

End-to-end encrypted 1:1 chat between a client and a lawyer, built on MLS
(Messaging Layer Security) over Nostr relays. Message history survives a
browser reload.

## 1. Architecture

```mermaid
flowchart LR
    subgraph Client["Client (browser)"]
        CE["MLS engine (wasm, Rust)"]
        CI[("IndexedDB")]
        CE --- CI
    end

    subgraph Lawyer["Lawyer (browser)"]
        LE["MLS engine (wasm, Rust)"]
        LI[("IndexedDB")]
        LE --- LI
    end

    CE <-->|"encrypted bytes only"| R["Nostr relays<br/>relay.damus.io, nos.lol, etc."]
    R <--> LE
```

- **MLS does all the cryptography.** Every message is end-to-end encrypted.
  Only the two participants' browsers can decrypt it.
- **Nostr relays are dumb pipes.** They store and forward encrypted blobs.
  They never see plaintext.
- **The backend never sees message content.** Not plaintext, not ciphertext.
  That's why it's not in the diagram above. It only tracks that two accounts
  have a conversation, never what was said. Proof in the table below.
- **One MLS engine per logged-in user**, not one per conversation. It holds
  every conversation that user is part of.
- **Persistence** means the engine's full state (groups, keys, decrypted
  messages) is saved to "IndexedDB", per user. IndexedDB is a small database
  built into every browser, for storing data on the user's own device. Not a
  server, not the cloud, just a file on that computer, tied to this one
  website. A reload rebuilds the engine from that saved copy instead of
  starting empty.

  Where to find it, for real, in the browser's own dev tools:

  ```text
  Browser DevTools
  └── Application tab (Chrome/Edge)  or  Storage tab (Firefox)
      └── IndexedDB
          └── https://<our-site-origin>
              └── mls-cache-v1-<npub>      <- one per logged-in user
                  └── snapshot (object store)
                      └── "current"  <- the one saved row, overwritten each time
  ```

## 2. Implementation

What does what, and the one line to grep for it:

| Concern | File | Key line |
| --- | --- | --- |
| Real MLS state lives here | `mls-wasm/src/lib.rs` | `mdk: MDK<MdkMemoryStorage>` |
| Snapshot export/import | `mls-wasm/src/storage/persist.rs` | `pub(crate) fn export_snapshot_bytes(storage: &MdkMemoryStorage)` |
| JS engine API, restores from snapshot | `src/components/Utils/mlsEngine.ts` | `createEngine(pubkeyHex: string, snapshotHex?: string, deviceId?: string)` |
| Everything that needs the account key | `src/components/Utils/chatSigner.ts` | `export interface ChatSigner {` |
| Which signer this login gets | `src/components/Utils/chatSignerAccount.ts` | `export async function getChatSigner()` |
| Chat in one tab per account | `src/components/Chat/chatTabLock.ts` | `export function createChatTabLock({` |
| One engine per session | `src/components/Utils/mlsEngineShared.ts` | `getSharedMlsSession(signer: ChatSigner)` |
| Relay I/O only, no own relay list | `src/components/Utils/mlsTransport.ts` | `openInbox(session, signer, relays, handlers, pool, options)` |
| Handshake + history replay | `src/components/Utils/mlsChatSocket.ts` | `private async loadHistory(groupId: string)` |
| IndexedDB snapshot cache | `src/components/Utils/mlsStateCache.ts` | `putCachedMlsSnapshot(npub: string, snapshotHex: string)` |
| Backend: pairing only, zero content | `src-rust/src/components/api/chat.rs` | `INSERT INTO conversations (user_a_id, user_b_id)` |

That SQL line is the proof: two integer user ids, no message column. Nothing
said in a chat is ever written there.

**Signing: private key or extension.** The engine holds only the account's
public key. The few things that need the secret go through one `ChatSigner`:
signing the mailbox key (kind 30443, re-signed every 90 s), sealing and
opening invitations (NIP-59), Blossom auth for attachments, and the logout
deletion of this device's mailbox key. A private-key login signs with the key
in the browser, exactly the nostr-tools calls used before; a NIP-07 extension
login asks the extension (`signEvent`, `nip44.encrypt`/`decrypt`), which never
hands the key over. Everything above the signer is the same code for both.

- Extension requests run one at a time, each with a 60 s limit. After a
  refusal or timeout the signer pauses: nothing reaches the extension until the
  person presses Try again (`resumeChatSigner`), so timer-driven retries never
  open a stack of prompts.
- An extension user needs NIP-44 support (nos2x, Alby 3.7+) and the extension
  set to the signed-in account; otherwise chat says which of the two is wrong.
- Opened invitations are remembered per account (`mlsStateCache`,
  `unwrapped:` keys), so a reload doesn't open days of replayed gift wraps
  again: two extension round trips each. Other apps' DMs are stored only as
  "not ours", never their content.
- `VITE_CHAT_EXTENSION_SIGNER=false` turns extension chat off without a code
  change.

**Reload, step by step:**

1. Page loads. `mlsEngineShared.ts` loads the last saved snapshot from
   IndexedDB and rebuilds the engine, instead of starting empty.
2. Opening a chat checks: is there already a group with this person? If yes,
   skip the handshake.
3. Fetch that group's full decrypted history from the engine and hand it to
   the UI. This is why old messages reappear instead of an empty chat.
4. Reconnect to the group's live message feed on the relays.
5. Every state change (sent, received, joined a group) re-saves the snapshot,
   so the next reload is just as complete.

**Device clocks: chat runs on the server's time:**

Every invite, key package and group message carries a `created_at`, and both
sides judge it: our code drops invites older than 180 s (room lines), openmls
refuses a key package from a device more than 1 h ahead, and mdk-core drops a
group message more than 5 min in the future. Judged on each device's own clock,
a clock a few minutes off broke chat silently (seen on prod, 2026-12-16). So
the browser measures its offset from the server (`GET /time`, `serverClock.ts`)
before publishing its key package, judges ages with `serverNowS()`, and runs
every engine call inside `withServerTime`, which points `Date.now` at the
corrected time for the length of that synchronous call. The generated glue
reads the time only through `Date.now` (a test in
`mlsEngineServerTime.test.ts` fails if a rebuild adds another source), so the
libraries' own checks and stamps use server time too. The 180 s window itself
is unchanged: it is what keeps a replayed invite from an earlier call out. If
`/time` can't be reached, the offset stays 0, which is the old behaviour.

**Logout, relogin, and abandoned groups:**

Logout deletes the snapshot (`clearMlsStateCache`), which is what keeps MLS
private keys off a shared device — but it also destroys the private keys
backing the key package that user last published to the relays. That package
stays fetchable for `STALE_KEY_PACKAGE_MAX_AGE_S` (180s) afterwards, so a peer
who messages them in that window builds a group they can **never join**, and
every message published into it collects a relay accept while reaching nobody.
When they do come back they find no group of their own, create a fresh one and
welcome the other side into it, which supersedes the dead one. Two consequences
the code deals with explicitly:

- **A relay accept alone is not delivery for a group the peer may never have
  joined.** `collectUndeliveredOwnMessages` only distrusts a confirmed relay
  accept when the peer has **never posted a single message** in the abandoned
  group — the tell that they may never have joined it at all — and in that
  case redelivers every one of our own messages there. If the peer posted
  *anything*, ever, that proves the group once worked, and a relay accept is
  trusted as delivered same as always; only messages that never even got that
  (still in flight, rejected, or the publish threw) get redelivered. This
  distinction matters: a normal conversation where one side sends the last few
  messages and the other simply hadn't replied yet before logging out is the
  common case, not evidence of a delivery failure — treating "no reply yet" as
  "not delivered" would flood the peer with everything they already received
  the moment they reconnect. Redeliveries carry a `resent-of` tag naming the
  original event id, and `toChatMessage` surfaces them under that id, so every
  id-keyed dedup treats a redelivery as the same message instead of a second
  copy.
- **Abandoned groups are never cleaned up**, so one peer accumulates several
  groups with the identical two members, and `getGroups()` cannot order them
  (a snapshot round-trip rebuilds its LRU out of a `HashMap`). Which one is
  live is therefore recorded explicitly, per peer, next to the snapshot
  (`putCachedActiveGroupId`) rather than guessed on each reload.

**Who may chat, and chats started in another app:**

- Lawyers may chat with lawyers and clients; clients only with lawyers
  (`chat_pair_allowed` in `chat_auth.rs`, checked in `resolve_chat_peer`, which every
  pairing path uses). Both people need an eligible account on this instance. A refused
  pair gets the same 403 as an unknown npub, so it can't be used to find out who is a
  client. Client↔client rows made before the rule stay in the table but aren't listed.
- The Messages list is built from the server's `conversations` rows, and the encryption
  layer never tells the server about a chat. So when a 1:1 message arrives from someone
  with no row (typically a chat started in the MoreInLaw phone app), `MlsPresence` asks
  the server to create one first (`adoptConversation`). If the server refuses, the
  message is dropped: not stored, not announced, and no delivery receipt. The web can't
  explain the refusal to the sender; the phone app is expected to check the rule before
  sending.
- Lawyers start a chat with a colleague from New on their Chat tab. Lawyer↔client chats
  still start from the client's side (the picker or a booking).

**Several devices, one tab per account:**

- **One tab per account in each browser** (`chatTabLock.ts`). The first tab to
  log in takes a Web Lock (`navigator.locks`) for the account and runs chat.
  Any other tab of that account shows "Chat is open in another tab." with a
  "Use it here" button. Opening a conversation or joining a call in a tab moves
  chat there: the old tab saves its snapshot and stops before the new one loads
  it, coordinated over a `BroadcastChannel`. This is deliberate. Two tabs
  running the same keys would each move the MLS state forward and overwrite
  each other's saved snapshot, and messages would be lost.
- **Several devices of one account** (`VITE_CHAT_MULTI_DEVICE`, on by
  default). Each install has its own device id, kept with the chat keys in
  IndexedDB (`getCachedDeviceId`), so the first login after a logout is a new
  device. A new 1:1 room is built with every device of both people that has a
  live key (`fetchRoomDevices`, then `createGroupWithMembers`). Logout retires
  this device's key (`retireThisDevice`) so new rooms stop including it. Set to
  `false`, a room is built from the other person's newest key only, as before.
- **Rooms built without this device** (the MoreInLaw phone app invites one device per person).
  The invitation reaches every device of the account, but this device's keys aren't in it, so
  `openInbox` can't join and reports it (`onInvitationForOtherDevice`) when the other person built
  it. `MlsPresence` writes that down (`putLeftOut`) and starts a catch-up; a chat that opens later
  reads the same record. `answerLeftOutInvitation` then builds a newer room with every live device
  of both people and re-sends what never arrived, unless the peer has written in the current room
  since inviting (it still reaches them). Each invitation is answered once (`answered` in the
  record), because relays replay invitations on every reload.
- **The other person's new device** (they reinstalled the app, got a new phone, or logged out
  and back in). The room they were in was built for keys that are gone, and a client can't start
  a new conversation, so this side has to act. Each 1:1 room's device ids for the other person are
  recorded (`putRoomDevices`): exactly when this browser builds it, and from their live keys the
  first time it checks a room it didn't build. `answerNewPeerDevice` runs on chat open, when the
  tab comes back to the front, and on the 90 s key refresh. A live device id missing from the
  record builds a room with every live device. Only own messages newer than the other person's
  last message in the old room are re-sent, because their phone never sends receipts and the
  usual rule would re-send up to 50 messages they already saw.
- **Delivery to someone offline or logged out** (`VITE_CHAT_OFFLINE_DELIVERY`,
  on by default). Chat keys and invitations up to a week old are accepted
  (`DM_KEY_PACKAGE_MAX_AGE_S`, `OFFLINE_WELCOME_MAX_AGE_S`), and conversations
  catch up in the background. Set to `false`, both people must be online, as
  before.
- **Both switches are build-time.** Vite bakes them into the bundle, read in
  `src/config/api.ts`. They're build args in `Dockerfile.frontend`, defaulting
  to `true`, so changing one means rebuilding the web image. Either can be
  turned off without a code change.

## 3. Security

**Protected:**

- End-to-end encryption. Nothing outside the two browsers can read a message.
- Forward secrecy, via a "ratchet". A ratchet is a mechanical tool that only
  turns one way and can't go back. MLS uses the same idea for keys: every
  message moves the encryption key one step forward, and the old key is
  thrown away and can't be recovered from the new one. So if a key leaks
  today, yesterday's messages stay safe. It only protects the past, not the
  future: if an attacker steals today's key, they can still read messages
  from this point forward until the next key rotation.
- No message content in the backend database, by design.

**Not hardened yet (known gaps):**

- The IndexedDB snapshot stores real MLS private key material in plaintext.
  Local access to the browser's storage, or malware, could read it. No
  encryption at rest yet.
- A device has only the messages sent after it joined a room. Earlier history
  stays on the devices that received it (an MLS property: a new member can't
  read what came before). Chat also runs in one tab per account in each
  browser, by design (see "Several devices, one tab per account" above).
- Old key packages and invites pile up forever on public relays (Nostr has no
  delete). Filtered by age on the client, not actually removed.
- A message sent into a group the peer can never join (see "Logout, relogin,
  and abandoned groups" above) is *recovered*, not *prevented*: the redelivery
  needs the sender's app to run again after the peer comes back and welcomes
  them into a new group. Opening the site within 7 days is enough (the
  invitation window with offline delivery on): the background catch-up follows
  the invitation and re-sends without the chat being opened. Logging out first
  wipes the sender's own copy and loses it for good. Logout now asks relays to
  delete this device's key package (NIP-09, best effort), so fewer groups get
  built on dead keys, but a relay may ignore the request. Preventing the case
  entirely needs a join acknowledgement from the peer, so a sender queues
  instead of publishing into an unconfirmed group.
- Two rooms built at the same moment, with both people typing before either
  switches, can leave the chat split until the next message. The smaller-key
  side keeps its room by the tie-break (`keepOwnRoomAgainstInvite`) and the
  other side follows its invitation (`acceptWelcomeIfMine`), but the other
  side's typed message in its own room then moves the first side there
  (`noteStrayMessage`, `followPeerIfMoved`), so they swap. Both messages show,
  ticks stay at one, and the next typed message from either side converges
  them; nothing is lost. The reload path (`groupPeerMovedTo`,
  `followRecordedInvite`) has the same blind spot. Left as is on purpose
  (2026-10-19): closing it needs a wait-for-proof timer plus a new "I'm here"
  signal across the follow rule, re-sends and receipts, or a time-window rule
  that trades it for a different rare glitch (someone who logs out and back in
  inside the window becomes unreachable for its length). It is rare: a visible
  chat on the larger-key side waits 9 s for the invitation before building, so
  it takes a slow relay or two background catch-ups building at once.
