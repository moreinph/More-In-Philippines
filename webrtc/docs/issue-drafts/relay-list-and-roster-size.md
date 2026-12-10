Replace unusable default relays and fit the Host-group roster within relay limits

## 💡 Story

The relay test for bulk lawyer accounts (results in `webrtc/docs/lawyers/bulk-lawyer-accounts.md`,
"Relay test", 2026-12-07) found two problems that live in the shared kernel (`moreinlaw-kernel`),
not in this app:

1. **Most default relays do not take our events.** Of the 10 in `DEFAULT_RELAYS`, only
   relay.primal.net, relay.snort.social and relay.nostr.net took every badge. The others refuse by
   policy (offchain.pub: web of trust; relay.nostrplebs.com: needs its own NIP-05), are broken
   (nostr.oxtr.dev: out of disk; nostr-pub.wellorder.net: HTTP 503) or could not be reached
   (nos.lol, nostr.mom). Badges and rosters therefore reach far fewer relays than the list suggests.
2. **The roster outgrows every relay.** `MAX_ROSTER_MEMBERS` was 10,000 in kernel 0.5.1 (2,000 again in 0.6.0), but no relay took a
   10,000-member roster (713 KB). primal and relay.nostr.net cap events at 2,000 tags (about 1,999
   members), snort.social at 512 KB (5,000 members took), offchain.pub at 64 KB. A Host with more
   than about 2,000 members publishes a roster most relays drop.

## 🛠️ Acceptance Criteria

- [ ] Every relay in `DEFAULT_RELAYS` accepts a badge (kind 30777 plus the NIP-58 definition and
      award) from a fresh key, checked from the production server, not only a dev machine.
- [ ] Unusable relays are removed or replaced, and the reason for each change is recorded next to
      the list. (Partly done: the app now skips the refusing relays and records why, in its relay
      policy table; the kernel list itself is unchanged.)
- [ ] A Host-group roster of 10,000 members is accepted by at least three default relays: either
      split across several events (for example 1,500 members each, with a part number in the `d`
      tag) or the cap lowered to what the relays take.
- [ ] Every roster reader (the Host panel here, and any reader in the other app) reads the new
      shape; the kind, `d` tag and `p` tag rules stay shared through the kernel.
- [ ] The Host panel's "The roster lists X of N members" notice matches the new cap.
- [x] The badge outbox paces writes per relay so it stays under each relay's limit (damus about
      6 notes a minute per IP), and backs off a relay that answers `banned:` instead of retrying it
      every sweep.
- [x] The relay test is re-run and its tables in `bulk-lawyer-accounts.md` are updated.
- [ ] The test events from 2026-12-07 are cleaned up: deletions re-sent for the badge test key
      (kept out of git with a cleanup script), and relay.damus.io retried once its ban lifts.

## 📜 Notes

- **Until the kernel changes, only this app leaves the dead defaults out.** Its relay policy skips
  relay.nostrplebs.com, nostr-pub.wellorder.net and nostr.oxtr.dev for badges, the roster and the
  Host registration. Other instances still publish to them. Once the kernel drops them, remove
  those three skip entries.

- **Why relay.damus.io banned us.** It runs strfry with the noteguard write policy, which limits
  writes (about 6 notes a minute) and, per its operator, times out or IP-blocks senders who keep
  hitting the limit. The test broke that: several large events in seconds, reconnecting after
  each, then the badge test kept sending to it after the first `banned:` answer, which likely
  extended the ban. The ban was temporary: by 2026-12-09 the same IP could connect, read and
  write again (exact length unknown, under two days). The same thing will happen in production: the outbox sends about 55 events a
  minute during a claim wave, so the server's IP would get banned by damus. Its NIP-11 limit
  (1 MB) suggests it takes larger rosters; retest from the server, one connection, slowly.
- Deletions cannot be sent for the two roster test keys: they were generated in memory and not
  kept. Their rosters (random member keys only, `d` tag `moreinlaw-relay-size-test`) may remain on
  relay.snort.social, where the deletion failed, and on any relay that ignores NIP-09.
- relay.nostr.net limits each key to 60 events a minute. With NIP-58 on, the badge outbox sends
  about 55 a minute (3 events per badge, about 3.3 s per badge), so bursts get refused there and
  are retried on later sweeps. Pacing per relay, or fewer events per badge, would avoid that.
- Badge rate for planning: about 1,100 badges an hour, so 10,000 claims take about 9 hours to
  badge. Logins are not delayed; lawyers are approved at claim.
- Splitting the roster changes a shared protocol, so the kernel change and every reader ship
  together.
- `HOST_BADGE_RELAYS` already lets a deployment add relays without a kernel release; it is a
  stopgap, not a fix for the defaults.
