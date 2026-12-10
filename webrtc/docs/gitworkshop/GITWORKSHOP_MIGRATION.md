# Moving MoreInLaw - Online's development to gitworkshop

The findings and the steps for moving MoreInLaw - Online from GitHub to a team
repository on gitworkshop.dev. The checklist with each row's status is
[GITWORKSHOP_MIGRATION_REQUIREMENTS.md](GITWORKSHOP_MIGRATION_REQUIREMENTS.md);
the dated log is [GITWORKSHOP_STATE.md](GITWORKSHOP_STATE.md).

**New to this? Start with [MIGRATION_GUIDE.md](../../../MIGRATION_GUIDE.md)**, the
plain-English guide for developers, maintainers and the migration-day runner.

**Status, 2026-10-23: not migrated yet; migration day is Wednesday
2026-10-28** (GD.7). ngit-ci and the deploy scripts are built and rehearsed
on `autodrafter-test`, and production's deploy and rollback from gitworkshop
ran for real on 2026-10-23 (AD.3). The GitHub mirror, `to-github.sh`, is
built and tested on local folders (2026-10-26, GP.6), not yet rehearsed on
GitHub. **On migration day no history moves**
([One commit, no history](#one-commit-no-history)). **After it, CI and CD run
on gitworkshop and GitHub is a mirror only** (2026-10-16,
[A.3](#a3-what-is-different-ci-cd-and-issue-filing-run-on-github-today)).
MoreInLaw - Offline went through
the same move first, and its `mil-offline/docs/gitworkshop/GITWORKSHOP_MIGRATION.md` holds
the tested commands. The steps below name the MoreInLaw - Offline section to adapt;
a step gets its own commands here only once they have run for real on
MoreInLaw - Online.

---

## Part A: What was checked

### A.1 What is the same as MoreInLaw - Offline

The tool facts: what can be migrated (code, branches, tags; not issues or pull
requests), what gitworkshop lacks, ngit-ci, and encrypting before Blossom.
MoreInLaw - Offline's A.1, A.2, A.4 and A.5.

### A.2 What is different: personal data in history (2026-10-14)

`webrtc/db/dump.sql` is the CI fixture and holds real users' data. It has
**149 versions in history, 4.6 GB in total**. Seven shared-database backups
(`shared_auto_db_backup_*.dump`) are in history too, five still at `HEAD`
(four at the root, one in `db_backups/`), and three ~19 MB copies
(`dump.sql.new`, `.clean`, `.bak`).

Measured with:

```bash
git rev-list --objects --all \
  | git cat-file --batch-check='%(objecttype) %(objectsize) %(rest)' \
  | awk '$1=="blob" && $2>1000000 {n[$3]++; s[$3]+=$2}
         END {for (p in n) printf "%6.1f MB %3d versions %s\n", s[p]/1048576, n[p], p}' \
  | sort -rn
```

GitHub's copy is private. A grasp server's is public and cannot be taken
back, so the full history must not be published as it is (requirements Q.5,
GD.2). **Settled 2026-10-15: no history is published**
([One commit, no history](#one-commit-no-history)). What is left is `main`'s
own files: `dump.sql` and the five backups are in them today, and must leave
`main` before the single commit is made (AD.5, AD.6).

### A.3 What is different: CI, CD and issue filing run on GitHub today

- CI (`ci.yaml`): five jobs on self-hosted runners on main-org's PC.
- Deploy to the test server: Workload Identity Federation trusts only GitHub
  jobs on `main` (`GCP_WIF_PROVIDER` in `ci.yaml`).
- Production deploy, release and rollback: manual GitHub workflows.
- Reports about the web app come from the MoreInLaw phone app, as gitworkshop
  pull requests to `autodrafter-test` (AD.4). The "Report an Issue" button was
  removed on 2026-10-08; the server's GitHub issue outbox
  (`HOST_GITHUB_REPO_URL`) remains, with no caller in either app.

**Decided by the user on 2026-10-16: after migration day CI and CD run on
gitworkshop, and the new GitHub repository is a mirror only, where nothing
runs** (GD.5). It receives gitworkshop's `main` as the same commits, with the
same ids and the npubs as authors, pushed only as a fast-forward. What
follows, read in the code and MoreInLaw - Offline's docs, not tried:

- **CD needs a trusted path of its own** (AD.1, AD.3). Google's trust
  accepts only GitHub jobs of `main-dev-gh/MIL-Online` on `main` (read in
  Google Cloud on 2026-10-21: `cd-deployer` trusts the `refs/heads/main`
  subject, plus an `environment:production` one no workflow uses). ngit-ci passes secrets to a confirmed
  maintainer's own runs, on any branch, but a deploy job there would keep a
  long-lived Google key on the machine that runs strangers' pull requests.
  **Decided by the user on 2026-10-20: manual for now, automatic later.** A
  maintainer runs the deploy scripts in `webrtc/scripts/deploy/` from their
  own machine (AD.1). **Sign-in decided on 2026-10-21:** the maintainer's own
  Google account acts as `cd-deployer`, as GitHub's jobs do today through
  Workload Identity Federation; `cd-deployer`'s roles are unchanged. Not
  built.
- **Releases need a replacement** (AD.3). `release.yaml` tags the images and
  creates the GitHub Release; both run on GitHub today. Decided 2026-10-20:
  `release.sh` pushes the tag through ngit and tags the images; no release
  notes page.
- **CI needs Docker on ngit-ci** (AD.2, GD.10). Four of the five jobs use
  Docker, which MoreInLaw - Offline's coordinator keeps from jobs. Decided
  2026-10-20: jobs get it, for anyone, behind a guard in front of Docker,
  once escape tests prove the guard refuses every way out.
- **The mirror's Actions must be off.** `.github/workflows/` was in the files
  until 2026-11-24, so an older commit pushed there would start runs.
- **No longer needed:** a federation trust, runners and secrets for the new
  GitHub repository; a change to `ci.yaml`'s `merged-pr` job; an authors
  file (GD.12).
- **An archived repository is read-only,** so any ticket the server still
  files to `main-dev-gh/MIL-Online` (`HOST_GITHUB_REPO_URL`) would fail and
  end `abandoned`. Nothing in either app files one today (AD.4);
  `HOST_GITHUB_*` is emptied on the servers before the archive (AD.4,
  decided 2026-10-20). VD's `AD_REPO_*` move to the team repository on
  migration day.

### A.4 What is different: secrets in history (2026-10-14)

Since 2026-10-15 none of this history is published; what matters is the
live credential, readable on private GitHub today and still to rotate. The
four test-persona nsecs in `NOSTR_INTEGRATIONS.md` are published on purpose
(the user's decision 2026-10-27: MoreInLaw - Online is the development environment, real users' instances come from MoreInPhilippines), so they are on `made-up-allow.txt`.

Every version of every file under 2 MB in history, dumps and binaries
excluded (7,694 blobs), was scanned for recognisable secret formats: Nostr
private keys, GitHub, Slack and Google tokens, AWS key ids and private-key
blocks. Findings were checked with the values masked; the summary is
requirements Q.7, and where each one is only in the gitignored state log.
The one that matters most: **a cloud credential in an old setup guide is
still live**, and readable now by anyone with access to the private GitHub
repository. Rotating it does not wait for the migration (AD.7).

The scan is a pattern scan: a password or token with no recognisable format
would not be found. A dedicated scanner (gitleaks or trufflehog) over the
single commit is part of AD.5/AD.7's check.

### A.5 What is different: commit authors (2026-10-14)

History carries 26 distinct author emails, personal Gmail addresses and a
student address among them. Since 2026-10-15 none of them is published: the
single commit is authored by the team npub. Since 2026-10-23 the GitHub
mirror turns each developer's npub into their GitHub account from a gitignored
authors file (GD.12; [Mirror to GitHub](#mirror-to-github)).

### One commit, no history

**Decided by the user on 2026-10-15, the same decision as MoreInLaw - Offline's
that day** (VD's GITWORKSHOP_MIGRATION.md, "One commit, no history"). On
migration day neither repository receives the history: the team repository
on gitworkshop and a **new** GitHub repository each start from **one and the
same commit**, holding `main`'s files and nothing else. No authors, no
dates, no commit messages, no branch names. Only `main` moves; other
branches and the tags do not, and unfinished work comes back as `pr/*`
branches (VD 3.1, step 5).

![Migration day: the old GitHub repository's main files become one new commit with no parent, authored by the team npub and dated in UTC; it is rehearsed in two local folders, pushed first to a new private GitHub repository and last to the team repository on gitworkshop, so both hold the same commit id; afterwards merges happen on gitworkshop, where CI and deploys run, and each is mirrored to the new GitHub, where nothing runs. The old repository is archived as the private backup](one-commit-migration.svg)

- **A new GitHub repository, not a squash of the old one.** GitHub keeps a
  read-only `refs/pull/<n>/head` for every pull request ever opened (114
  here), and no push removes it, so a squash would leave the whole history,
  `dump.sql` included, fetchable. Its account and name will be provided
  later.
- **The old repository stays, archived and private,** as the backup of the
  full history, the 248 issues, the 114 pull requests and the releases.
  Never delete it. It still holds the personal data and the secrets, so it
  stays private for good.
- **`main`'s files must be clean first.** The commit is made from `main`'s
  tree as it is: `dump.sql`, `dump.sql.*` and the `*.dump` backups leave
  `main` (CI moves to a fixture without personal data, AD.6), before
  migration day. The test-persona nsecs in `NOSTR_INTEGRATIONS.md` stay
  (2026-10-27, A.4).
  Then the single commit is scanned (AD.5, AD.7).
- **Made once, then pushed to both:** GitHub first, because a mistake there
  can be deleted and redone; gitworkshop last, because a push there is public
  for good. Pushing the same object guarantees the same id.
- **Author and committer: More In Law's team npub**
  (`npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v`), as
  `<npub> <npub>`, the user's choice of 2026-10-15. The mirror copies the
  single commit unchanged, so it keeps its id on GitHub. From the first
  developer commit on, the mirror turns each npub into that developer's
  GitHub dev account (GD.5, changed by the user 2026-10-23), so later ids
  differ between the two. Not rehearsed (GP.5).
- **Dated in UTC** (`+0000`).
- **Only the history is hidden, not the files.** Docs and comments that name
  people, branches such as `teammate-c-dev`, emails or home-directory paths go
  public as they are. Scrubbing them is a separate task (TODO C15).

---

### Attaching the old history

**Decided by the user on 2026-11-06, reversing the section above.** The old
`main` is rewritten so every author and committer is an npub, and grafted
under the single commit: `git log` and `git blame` then run through it into
the old commits for anyone who runs `attach-history.sh` in their clone. The single commit and the
commits after it keep their ids; only the rewritten old commits are new.

- **Tool:** `webrtc/scripts/gitworkshop/import-history.sh [--push] <old-repo>
  <old-tip> <nostr-url|folder>` publishes the rewritten history as the branch
  `history`. The old tip is `a63c49e2` (the archive's
  `main` on 2026-10-29): its files equal the single commit's `7e74f38`, which
  the script checks, so blame credits no line to the single commit.
- **Who is which npub:** `webrtc/gitworkshop-history-authors.txt` (gitignored;
  `.example` committed), one `<email> <npub>` per line, every one of the 28
  emails, non-people included. The run lists the missing ones and writes
  nothing.
- **What changes in the commits:** names and emails become npubs. Trees,
  messages and dates stay. GitHub's signatures are dropped, which makes 169
  signed twins one commit each: 2,549 commits become 2,380. **Messages are not
  scrubbed**: `Merge pull request ... from <user>/...` and `Co-authored-by:`
  lines still name people.
- **Readers** run `webrtc/scripts/gitworkshop/attach-history.sh` once per
  clone: it fetches `history` and grafts it under the single commit with
  `git replace`, kept in that clone's `.git` only (undo: `git replace -d
  <id>`). It refuses a `history` whose files differ from the first commit's. A
  plain clone, and the website, still start at the single commit.
- **Why a branch:** tried 2026-11-06 on `autodrafter-test`, as dev3, ngit
  rejects `refs/replace/*` (a one-commit replace ref was refused in 20 s; the
  first full attempt ran 7 min 55 s and failed the same way). A branch is
  accepted: the 2,380 rewritten commits went up in **8 min 51 s**, and
  `attach-history.sh` in a clone took **2 min 35 s**, after which `git log`
  showed 2,462 commits from "Initial commit" (2024-09-11), every old author an
  npub, `git fsck --strict` clean, and `git blame` reaching old dates. Only
  the branch `history` was added to the test repository; its `main` is as it
  was.
- **Done on the team repository, 2026-11-06:** `history` is `7d258d37`, pushed in
  9 min 7 s; `main` and the developer branches are untouched. Checked from a
  scratch clone: `attach-history.sh` (16 s) gave 2,463 commits from "Initial
  commit", 0 non-npub identities before 2026-10-28, `fsck --strict` clean.

## Part B: The migration, step by step

### Phase 0: Decide

GD.1 to GD.13 in the requirements. GD.2 was decided on 2026-10-15: no
history. Still open: the team repository's name (GD.3), the new GitHub
repository's account and name (GD.5), and the migration day (GD.7).

**Not waiting for any decision: rotate the live credential (AD.7).** It is
readable on private GitHub today, and stays so on the archived repository.

### Phase 1: Before migration day

1. **Rotate the live secrets (AD.7).** The live credential; confirm the old database
   password was changed.
2. **Clean `main`'s files (AD.5, AD.7).** Remove the dumps and backups from
   `main` (the backups went 2026-10-27), then scan the tree with gitleaks or
   trufflehog and for user rows. No history is rewritten.
3. **CI fixture without personal data (AD.6).** Comes before 2: CI loads
   `dump.sql` today. Built 2026-10-16: `make-clean-fixture.py` writes made-up
   copies of `dump.sql` and the Postman collections into `webrtc/ci/ngit/`,
   keeping every row, id, status, date and amount and replacing every
   personal value; values listed in `made-up-allow.txt` (test keys, test
   placeholders) stay as they are. Re-run it after a schema change until
   migration day, when the copies replace the real files.
4. **Author mapping for the mirror (GD.12).** Dropped 2026-10-16, back
   2026-10-23 (the user): the mirror turns each developer's npub into their
   GitHub dev account, with `to-github.sh` (built 2026-10-26, see
   [Mirror to GitHub](#mirror-to-github)). The single commit is the
   team account's and needs no mapping.
5. **ngit everywhere (GP.1).** MoreInLaw - Offline 1.1.
6. **Nostr identities (GP.2).** MoreInLaw - Offline 1.2.
7. **Prove the push on a scratch repository (GP.3, Q.6).** MoreInLaw - Offline 1.3.
   Pushing one commit was shown on 2026-10-15 (17.3 MiB, `autodrafter-test`);
   repeat it with the real single commit once 2 is done.
8. **Commits under your npub (GP.4).** MoreInLaw - Offline 3.4.
9. **Mirror to GitHub (GP.6, GD.5).** gitworkshop's `main` copied to the
   new GitHub repository by `to-github.sh`, developers' npubs rewritten to
   their GitHub dev accounts (step 4), never forced.
10. **CI on gitworkshop pull requests (AD.2, GD.10).** MoreInLaw - Offline's
    coordinator and its `NGIT_CI.md`, with Docker given to jobs behind a
    guard. In order: the guard and its escape tests on a scratch copy of the
    coordinator, then the live one; MoreInLaw - Online's `.ngit/act/workflows/ci.yml`;
    one maintainer-triggered run on `autodrafter-test`, timed; then the
    standing request. The workflow was written on 2026-10-21 (with a drift
    test against GitHub's `ci.yaml`, removed 2026-11-09 once GitHub's CI no
    longer ran); integration legs
    build the fixture into their images through
    `webrtc/ci/ngit/docker-compose.ngit.yaml`, since the guard refuses folder
    mounts. Not yet run on the coordinator. On 2026-10-27 a saved cargo
    target went corrupt and failed every later `code-quality` run (rustc
    E0786), so that job now builds once right after restoring its cache and
    deletes a corrupt target first (`discard-corrupt-target.sh`, tested in
    `tests/`). Clearing a cache by hand is in
    `MIGRATION_GUIDE.md`, "When something goes wrong".
11. **The push guard (GD.11).** MoreInLaw - Offline's GD.14. Built 2026-10-20:
    `webrtc/scripts/gitworkshop/hooks/pre-push` refuses real data, GitHub's
    history, and any author, committer or tagger not `<npub> <npub>`.
12. **Rehearse on a test repository (GP.5),** the one-commit method of the
    Migration-day list below, including the mirror push fast-forwarding over
    the single commit between two local folders. MoreInLaw - Offline 1.4. The test
    repository is `autodrafter-test` on the user's test key (user's choice,
    2026-10-15):
    https://gitworkshop.dev/npub1kz3y64xq7u27tyhreh30t7cn0056ychmgdsl7fd5atg6dldk845s3nqj5h/relay.ngit.dev/autodrafter-test
13. **CD from gitworkshop (AD.1, AD.3).** Manual for now: `deploy-test.sh`,
    `deploy-production.sh`, `rollback.sh` and `release.sh` in
    `webrtc/scripts/deploy/`, run by a maintainer, tests first. Maintainers
    sign in with their own Google account and act as `cd-deployer` (decided
    2026-10-21, AD.1). The automatic version is built for the test server
    only: `auto-deploy-test.sh`, run every 5 minutes by `autodeploy.timer` on
    the mini PC, signed in as `test-deployer`. It deployed for real on
    2026-10-23 and was then paused until migration day, so GitHub alone
    deploys the test server until then. Production stays by hand (the
    user's decision, 2026-10-22).
    `deploy-test.sh` is built and was rehearsed on 2026-10-22: a commit of
    `autodrafter-test` with a green ngit-ci run reached the test server.
    `rollback.sh` is built and was run for real on 2026-10-22 (onto the commit the test server already ran, since the test repository's `main` holds one commit): it puts the
    test server back on an earlier commit of gitworkshop's `main` whose four
    images are still in Artifact Registry, rebuilding nothing. Production's
    rollback is `deploy-production.sh` with an older commit. The steps both
    scripts share live in `deploy-lib.sh`. `deploy-production.sh` was built
    on 2026-10-23: what `deploy-production.yaml` does. It builds nothing and
    refuses a commit whose four images are not in the registry, so production
    only runs what the test server ran. It asks for the production VM's name
    to be typed, and reads `PROD_VM_NAME`/`PROD_VM_ZONE`, never the test
    server's `VM_NAME`/`VM_ZONE`. `release.sh` was built on 2026-10-23.
    gitworkshop has no Releases page, so a release is an annotated tag on
    gitworkshop (title and notes, tagged as the maintainer's npub) plus the
    version as a label on the commit's four images (the user's choice,
    2026-10-23). It refuses a commit without a green ngit-ci run or without
    images, and pushes the tag last.
    ```bash
    webrtc/scripts/deploy/deploy-test.sh [--repo <nostr-url>] [--no-chunks] <commit-id>
    webrtc/scripts/deploy/rollback.sh [--repo <nostr-url>] <commit-id>
    webrtc/scripts/deploy/deploy-production.sh [--repo <nostr-url>] <commit-id>
    webrtc/scripts/deploy/release.sh [--repo <nostr-url>] [--stage <stage>] [--summary <text>] <version> [<commit-id>]
    ```

    ![Deploying from gitworkshop: a merge into main on gitworkshop is checked by ngit-ci; every 5 minutes the mini PC's autodeploy.timer runs auto-deploy-test.sh, signed in with the test-deployer key, which hands a new green commit to deploy-test.sh; it builds the four images, pushes them to Artifact Registry by commit id, and runs deploy-roll.sh on the test server, which rolls itself back if unhealthy. By hand, a maintainer acting as cd-deployer runs rollback.sh onto the test server, deploy-production.sh onto the production server with images the test server already ran, and release.sh, which tags gitworkshop and labels the images. All four scripts share deploy-lib.sh](gitworkshop-deploy-pipeline.svg)

### Phase 2: Migration day

MoreInLaw - Offline 2.1 to 2.7, with MoreInLaw - Online's GS.1 to GS.7. GS.7 includes a
deploy from gitworkshop reaching the test server. Where those steps clone, push or compare a
history, the Migration-day list below wins.

#### Migration-day list

Adapted on 2026-10-15 from MoreInLaw - Offline's items 4, 5, 7, 12 and 13.
**Items 1–3 rehearsed 2026-10-20** (TODO C13) in a scratch clone of `teammate-c-dev`
with no remote, after doing C17 there; item 6's checks ran on
`autodrafter-test`. Items 4, 5 and 7 are not rehearsed. `<team-repo>` is GD.3's name, `<new-github-url>`
GD.5's.

1. **Freeze GitHub (GS.1), and take `main` alone.** The five backups and
   `GeoLite2-Country.mmdb` (unused, its licence forbids publishing it, GD.8)
   were deleted on `teammate-c-dev` 2026-10-27 and `leave-out.txt` emptied, reaching
   `main` with `teammate-c-dev`'s pull request; if anything is listed there again,
   delete it from `main` and empty the list, so the one commit is `main`
   exactly. The "Dummy Accounts" section of `NOSTR_INTEGRATIONS.md` stays and is
   published (A.4). **Before C17 swaps the made-up files in, copy the real
   `webrtc/db/dump.sql` and `webrtc/postman/` somewhere private outside the
   repository:** the guard compares against them, and after C17 `main` no
   longer has them. In a clone of `main-dev-gh/MIL-Online`, check `main`'s
   files are clean (each check prints only when it fails):
   ```bash
   git fetch origin main
   m=origin/main
   [ -z "$(git ls-tree -r --name-only $m | grep -E '\.dump$')" ] || echo "NOT CLEAN: a .dump file"
   [ "$(git rev-parse $m:webrtc/db/dump.sql)" = "$(git rev-parse $m:webrtc/ci/ngit/db/dump.sql)" ] \
     || echo "NOT CLEAN: dump.sql is not the made-up copy"
   git diff --quiet $m:webrtc/postman/collections $m:webrtc/ci/ngit/postman/collections \
     || echo "NOT CLEAN: Postman collections are not the made-up copies"
   [ -z "$(git show $m:webrtc/scripts/gitworkshop/leave-out.txt | grep -vE '^\s*(#|$)')" ] \
     || echo "NOT CLEAN: leave-out.txt still lists files"
   ```
   (Not `grep -E '\.dump$|db/dump\.sql'`, the first version: C17 keeps
   `dump.sql` as the made-up copy, so that check could never pass. And not
   `grep -q` in a pipe: under `pipefail` it reads as a failure.)
   Then export `main`'s files and run the guard against the private copy,
   then gitleaks (AD.5/AD.7):
   ```bash
   python3 -I webrtc/scripts/gitworkshop/check-no-real-data.py \
     --real-dump <private>/dump.sql --real-postman <private>/postman \
     --allow webrtc/scripts/gitworkshop/made-up-allow.txt <exported tree>
   docker run --rm -v <exported tree>:/repo:ro zricethezav/gitleaks:v8.21.2 dir /repo --redact
   ```
   Rehearsed: the guard found nothing real; gitleaks found the six known
   harmless values (AD.7's row).
   The migrations job's `BASE_REPO_URL` in `.ngit/act/workflows/ci.yml`
   already points at
   `https://relay.ngit.dev/npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v/MoreInLaw-Online.git`
   (AD.2, changed 2026-10-27); check that `main` still says so.
2. **Make the one commit.**
   ```bash
   T=npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v
   when="$(date -u +%s) +0000"
   root="$(GIT_AUTHOR_NAME=$T GIT_AUTHOR_EMAIL=$T GIT_AUTHOR_DATE="$when" \
           GIT_COMMITTER_NAME=$T GIT_COMMITTER_EMAIL=$T GIT_COMMITTER_DATE="$when" \
           git commit-tree --no-gpg-sign -m "chore: start from one commit" 'origin/main^{tree}')"
   echo "$root"                                   # both repositories must end on it
   ```
3. **Rehearse into two local folders,** nothing published:
   ```bash
   git init -q --bare /tmp/one-github.git && git init -q --bare /tmp/one-gitworkshop.git
   git push /tmp/one-github.git "$root:refs/heads/main"
   git push /tmp/one-gitworkshop.git "$root:refs/heads/main"
   git rev-list --count "$root"                   # 1
   git cat-file -p "$root"                        # no parent line; "$T <$T> … +0000"
   [ "$(git rev-parse "$root^{tree}")" = "$(git rev-parse 'origin/main^{tree}')" ] && echo same files
   ```
   Then prove the mirror push fast-forwards over it: commit once in a clone
   of `/tmp/one-gitworkshop.git` as a developer's npub, push, then
   ```bash
   git fetch /tmp/one-gitworkshop.git main
   git push /tmp/one-github.git FETCH_HEAD:refs/heads/main   # never --force
   ```
   Accepted, and both folders end on the same commit id; a refusal means the
   single commit got a new id. Rehearsed: both checks as described (a second
   single commit made 5 seconds later was refused with "fetch first"). The
   rehearsed single commit's files equal what `to-gitworkshop.sh` sent to
   `autodrafter-test` except `NOSTR_INTEGRATIONS.md` (kept, minus its keys)
   and `leave-out.txt` (emptied), so today's test pushes match migration day.
4. **The new GitHub repository (GD.5).** Create it private and empty, with no
   README. Push, then check:
   ```bash
   git push <new-github-url> "$root:refs/heads/main"
   git ls-remote <new-github-url>                 # main alone, at $root
   ```
   Then turn its Actions off, since older commits carry `.github/workflows/` and
   nothing is to run there (GD.5):
   ```bash
   gh api -X PUT repos/<owner>/<repo>/actions/permissions -F enabled=false
   ```
   It needs no federation trust, runners or secrets: CI and CD run from
   gitworkshop (AD.1–AD.3). `HOST_GITHUB_*` is emptied on the servers before
   the archive (AD.4), and the mirror push is pointed at it.
5. **The team repository, last** (permanent). It is `MoreInLaw-Online`
   (GD.3), which already holds a placeholder commit (`12738c70`, "Initial
   commit", `README.md` only), so the single commit replaces it with **one
   forced push, signed by the lead**. First check `main` is still only that
   placeholder; anything else means someone pushed to it, so stop:
   ```bash
   L=npub10s66qv7qjlrvpscqt87nguln2ug69d39j2qnk74agkgz07dswhvs0hw08v
   git ls-remote https://relay.ngit.dev/$L/MoreInLaw-Online.git   # main at 12738c70 only
   git push --force nostr://$L/relay.ngit.dev/MoreInLaw-Online "$root:refs/heads/main"
   ```
   Run it only once 4 has passed. (`git ls-remote nostr://…` hung twice on
   2026-10-20; the grasp server's `https://` address answers.) The same
   forced replacement ran on `autodrafter-test` on 2026-10-20, signed through
   a scratch `HOME` holding only the owner's key.
6. **Check it,** in a fresh directory: clone with plain git from a grasp
   server, set `origin` to the `nostr://` URL, then `git rev-parse
   origin/main` equals `$root`; `git rev-list --count --all` is 1;
   `git log --all --format='%an <%ae>%n%cn <%ce> %ad' | sort -u` is the team
   npub alone, `+0000`; no other branches, no tags; `ngit repo --json`
   `health.status: ok`. MoreInLaw - Offline's item 7 has the commands. Rehearsed
   on `autodrafter-test` 2026-10-20: all as described. **But `--all` only
   counts what was fetched:** also run `git ls-remote <grasp-https-url>` on
   every grasp server. On `autodrafter-test` it showed five `refs/nostr/…`
   refs (other people's proposals) still built on the old snapshot that
   `main` was overwritten from. Overwriting `main` does not unpublish a
   commit that a proposal is built on, which is why nothing real may ever be
   pushed to the team repository, even briefly.
7. **Archive the old repository** once 4 and 6 pass:
   `gh repo archive main-dev-gh/MIL-Online --yes`. Private, read-only,
   **never deleted.**

### Phase 3: Developers

MoreInLaw - Offline 3.1 to 3.3 (GT.1 to GT.3), adapted for MoreInLaw - Online in
[MIGRATION_GUIDE.md](../../../MIGRATION_GUIDE.md#developers): what to install, the
one-time setup, and day-to-day work.

### Phase 4: After the migration

GA.1, GA.2: update CLAUDE.md's CI/CD and commit sections and `webrtc/docs/`
(including the repository name in `CLAUDE.md` and the workflows), and
automate the mirror push.

How a change travels once the move is done: CI and CD on gitworkshop, GitHub
a mirror only (GD.5). CI and CD are built and rehearsed on `autodrafter-test`
(AD.1 to AD.3); the mirror is built, not yet rehearsed on GitHub (GP.6).

![After migration day: a developer commits as their npub and the push guard refuses real data; pushing a pr/ branch opens a pull request on gitworkshop, where ngit-ci runs the CI jobs; a maintainer merges it into main on gitworkshop. After each merge the mini PC deploys each green commit to the test server, signed in as test-deployer, and production, release and rollback are run by hand as cd-deployer; the commits are copied to the private GitHub mirror with each npub turned into the developer's GitHub account, and nothing runs there. The old repository stays archived as the private backup; problem reports arrive as pull requests from the MoreInLaw phone app](after-migration-mirror.svg)

---

## Mirror to GitHub

`webrtc/scripts/gitworkshop/to-github.sh` copies gitworkshop's `main` to the
GitHub mirror (GD.5, GP.6), ported from MoreInLaw - Offline's on 2026-10-26:

```bash
# Report only; nothing is sent
webrtc/scripts/gitworkshop/to-github.sh nostr://<team npub>/MoreInLaw-Online git@github.com:<account>/<repo>.git main
# Send, as a fast-forward of GitHub's main
webrtc/scripts/gitworkshop/to-github.sh --push nostr://… git@github.com:… main
# Rehearse onto a scratch branch that starts from GitHub's main
webrtc/scripts/gitworkshop/to-github.sh --push --onto main nostr://… git@github.com:… main:mirror-test
```

- **Who becomes whom:** `webrtc/gitworkshop-authors.txt`, gitignored, in
  MoreInLaw - Offline's format (`<email> <username> <npub>`), so one list
  serves both repositories. Copy `gitworkshop-authors.example.txt` to start.
  An npub becomes a GitHub account when the file gives it one username and
  one `@users.noreply.github.com` email, which is how GitHub links a commit
  to the account.
- **An npub not in the file still goes through,** as an npub, and the copy
  names it so a forgotten developer can be added (the user, 2026-10-23,
  option C). The team npub stays an npub too, since several people share it.
- **The single commit keeps its id** on GitHub, so both repositories start
  from the same commit. Every later commit gets a new id on GitHub, since its
  names change; files, message and dates stay byte for byte.
- **Commits already on GitHub are recognised by content** (files, message,
  dates, parents), not by name. So adding someone to the authors file later,
  or two maintainers' files differing, never blocks the mirror: what was
  copied keeps its names, and only new commits use today's file.
- **It never forces.** A commit made directly on GitHub, or a branch that does
  not start from GitHub's single commit, is refused before anything is sent.
- Tests: `bash webrtc/scripts/gitworkshop/tests/to-github.test.sh` (offline).

### Automatic backup

Since 2026-12-07 the user chose a plain backup over the rewritten mirror
(option A): `webrtc/scripts/gitworkshop/github-backup.sh`, run every 15
minutes on serverlan by `github-backup.timer` as `autodeploy`, copies each
team repository's `main` **unchanged** (same commit ids, npub authors) to a
private repository on the `MoreInLaw` GitHub account:

| Team repository | GitHub backup |
|---|---|
| `MoreInLaw-Online` | `MoreInLaw/MoreInLaw-Online` |
| `MoreInLaw-Offline` (its main line is `main-dev`) | `MoreInLaw/MoreInLaw-Offline`, branch `main-dev` |
| `MoreInLaw-Download` | `MoreInLaw/MoreInLaw.net` (since 2026-12-09; its GitHub-made LICENSE-only first commit was replaced once, by hand, the user's choice) |
| `PerContribution` | `MoreInLaw/PerContribution` (since 2026-12-09) |
| `Gemma4Abstraction` | `MoreInLaw/Gemma4Abstraction` (since 2026-12-09) |
| `ContinuousProjectsGUI` | `MoreInLaw/ContinuousProjectsGUI` (since 2026-12-10) |

- Only the main line (`main`, or the third word of a `GITHUB_BACKUP_REPOS`
  line); no other branch, tag or `history`.
- **It never forces.** If GitHub's `main` is not part of the team's `main`
  (someone committed on GitHub, or `main` was rewritten), that repository is
  not sent and the run fails in `journalctl -u github-backup`; the other one
  still goes.
- Each read and push gives up after 5 minutes, so a stuck relay fails one
  run instead of holding the timer.
- **Sign-in:** a fine-grained token on the `MoreInLaw` account, limited to
  the two repositories, *Contents: Read and write*, in
  `/home/autodeploy/.config/github-backup/token` (mode 600). Git reads it
  through a credential helper, never a URL. When it expires every run fails
  with a 401 until a new one is put there.
- Actions are off on both GitHub repositories.
- Install: copy the script to `/home/autodeploy/deploy/` and the two units
  from `webrtc/scripts/deploy/systemd/` to `/etc/systemd/system/`, then
  `systemctl enable --now github-backup.timer`. Seed the mirrors in
  `~/.local/state/github-backup/<repo>.git` from a local clone first: a
  first read of a whole `main` from the relay does not fit in 5 minutes.
- Tests: `bash webrtc/scripts/gitworkshop/tests/github-backup.test.sh`
  (offline).

## Rollback

To write before migration day. Until then nothing has moved, and GitHub is
the only repository.
