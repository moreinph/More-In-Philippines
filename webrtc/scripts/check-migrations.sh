#!/usr/bin/env bash
# Checks the migrations a change adds, before they reach a server. Run by the `migrations` job in
# .ngit/act/workflows/ci.yml on every PR and every push to main; run it yourself before pushing.
#
# The servers run db/migrations/*.sql through scripts/deploy-migrate.sh: in version order, each
# file once, in its own transaction, stopping the deploy on the first error. Until this existed,
# CI replayed migrations with plain `psql -f` (exit 0 on SQL errors) and `|| true`, so the first
# strict run of every migration was on the test server. This script gives each new migration that
# strict run here instead, and checks the four things that have actually gone wrong:
#
#   1. A migration already on the base branch was edited or renamed. deploy-migrate.sh tracks
#      applied files by NAME, so an edit never reaches a server that already ran the file, and a
#      rename runs it a second time. A move into db/migrations/archive/ is allowed: that file is
#      never run again anywhere, which is the point of archiving.
#   2. A new file carries its own BEGIN/COMMIT, or CONCURRENTLY -- deploy-migrate.sh supplies the
#      transaction, and Postgres refuses CONCURRENTLY inside one.
#   3. A new file fails against the schema the servers have (the base branch's dump.sql, data
#      included, so a NOT NULL column added without a default fails here like it would there),
#      or fails when run a second time. CLAUDE.md requires re-runnable migrations because the
#      shared dev database is caught up by hand.
#   0. The made-up data and its CI copy have drifted apart: webrtc/db/dump.sql and
#      webrtc/postman/collections must stay identical to webrtc/ci/ngit/db/dump.sql and
#      webrtc/ci/ngit/postman/collections. Checked on every PR, migration or not.
#   4. webrtc/db/dump.sql -- what CI's integration tests and every new database are built from --
#      does not match what the migrations produce. Schema changes are written twice, once as a
#      migration and once mirrored into dump.sql; this is the check that the two agree. It found
#      053's missing primary key and 063's id columns, both mirrored wrong for weeks.
#
# Usage: bash webrtc/scripts/check-migrations.sh [base-ref] [head-ref]
#   base-ref  what the servers already have (default origin/main); its merge-base with the head
#             is used, so commits that landed on main after you branched don't count as yours
#   head-ref  the change to check (default: the working tree, uncommitted files included)
# Needs: Docker and python3. Takes about a minute.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

BASE_REF="${1:-origin/main}"
HEAD_REF="${2:-}"
MIG=db/migrations
DUMP=webrtc/db/dump.sql

if { [ -n "$HEAD_REF" ] && [ -z "$(git ls-tree --name-only "$HEAD_REF" "$MIG/" 2>/dev/null | awk '/\.sql$/')" ]; } \
   || { [ -z "$HEAD_REF" ] && { [ ! -d "$MIG" ] || [ -z "$(find "$MIG" -maxdepth 1 -name '*.sql' -print -quit)" ]; }; }; then
  echo "!!! $MIG is missing or has no .sql files" >&2
  exit 1
fi

git cat-file -e "$BASE_REF^{commit}" 2> /dev/null \
  || { echo "!!! base ref '$BASE_REF' is not a commit here (fetch it first)" >&2; exit 2; }
if [ -n "$HEAD_REF" ]; then
  BASE=$(git merge-base "$BASE_REF" "$HEAD_REF")
  head_show() { git show "$HEAD_REF:$1"; }
  head_blob() { git rev-parse -q --verify "$HEAD_REF:$1" 2> /dev/null; }
  head_sql() { git ls-tree --name-only "$HEAD_REF" "$MIG/" | awk '/\.sql$/' | xargs -rn1 basename; }
  echo "==> checking $HEAD_REF against $(git log -1 --format='%h %s' "$BASE")"
else
  BASE=$(git merge-base "$BASE_REF" HEAD)
  head_show() { cat "$1"; }
  head_blob() { [ -f "$1" ] && git hash-object "$1"; }
  head_sql() { find "$MIG" -maxdepth 1 -name '*.sql' -printf '%f\n'; }
  echo "==> checking the working tree against $(git log -1 --format='%h %s' "$BASE")"
fi
base_sql() { git ls-tree --name-only "$BASE" "$MIG/" | awk '/\.sql$/' | xargs -rn1 basename; }

failed=0
fail() { echo "!!! $*" >&2; failed=1; }

# --- 0. the made-up data and its CI copy are the same files ---------------------------------
# Since migration day webrtc/db/dump.sql and webrtc/postman/collections are the made-up copies,
# and webrtc/ci/ngit/ holds the same files for ngit-ci's integration tests. When a change
# reaches only one side, CI tests a different schema than the servers get, and the push guard,
# which recognises the made-up dump by comparing it with the CI copy, takes webrtc/db/dump.sql
# for the real data and reports every value in it as real.
CI_DUMP=webrtc/ci/ngit/db/dump.sql
POSTMAN=webrtc/postman/collections
CI_POSTMAN=webrtc/ci/ngit/postman/collections
if [ "$(head_blob "$DUMP" || true)" != "$(head_blob "$CI_DUMP" || true)" ]; then
  fail "$DUMP and $CI_DUMP differ. They are the same made-up file: make every change in both."
fi
if [ -n "$HEAD_REF" ]; then
  postman_same() { git diff --quiet "$HEAD_REF:$POSTMAN" "$HEAD_REF:$CI_POSTMAN" 2> /dev/null; }
else
  postman_same() { diff -rq "$POSTMAN" "$CI_POSTMAN" > /dev/null 2>&1; }
fi
postman_same || fail "$POSTMAN and $CI_POSTMAN differ. They are the same made-up files: make every change in both."

# Any rewrite of audit_logs_category_check that drops the x_ firm-category arm would break every
# firm update that already has x_* rows in audit_logs. Check the LAST definition in dump.sql
# (mirror blocks at the end of dump.sql override the inline CREATE TABLE constraint).
if ! head_show "$DUMP" | python3 -c '
import re, sys
sql = re.sub(r"--[^\n]*", "", sys.stdin.read())
pat = re.compile(r"\bCONSTRAINT\s+audit_logs_category_check\s+CHECK\s*\(", re.I)
matches = list(pat.finditer(sql))
if not matches:
    sys.exit(1)
i = matches[-1].end()
depth, in_str = 1, False
start = i
while i < len(sql) and depth > 0:
    ch = sql[i]
    if ch == "'"'"'":
        if in_str and i + 1 < len(sql) and sql[i + 1] == "'"'"'":
            i += 2
            continue
        in_str = not in_str
    elif not in_str:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
    i += 1
expr = sql[start:i - 1]
sys.exit(0 if "^x_[a-z0-9_]+$" in expr else 1)
'; then
  fail "$DUMP audit_logs_category_check is missing the ^x_[a-z0-9_]+$ firm-category arm (migration 146). Keep both our full category union and the x_ arm."
fi

# --- 1. migrations already on the base branch are untouched ---------------------------------
for name in $(base_sql); do
  want=$(git rev-parse "$BASE:$MIG/$name")
  got=$(head_blob "$MIG/$name" || head_blob "$MIG/archive/$name" || true)
  if [ -z "$got" ]; then
    fail "$name was deleted or renamed. Servers track migrations by file name, so a renamed file runs again; move it to $MIG/archive/ unchanged, or put it back."
  elif [ "$got" != "$want" ]; then
    fail "$name was edited. Servers that already ran it will never see the change; put it back and write a new migration instead."
  fi
done

NEW=$(comm -13 <(base_sql | sort) <(head_sql | sort) | sort -V)
if [ -z "$NEW" ]; then
  echo "    no new migrations"
else
  echo "    new: $(echo $NEW)"
fi

# Nothing to run or compare when neither the migrations nor dump.sql changed: the result is the
# base's own, which this check already passed when the base got it. Most PRs end here, without
# loading two 42 MB dumps.
if [ -z "$NEW" ] && [ "$(head_blob "$DUMP" || true)" = "$(git rev-parse "$BASE:$DUMP")" ]; then
  [ "$failed" = 0 ] || exit 1
  echo "==> OK: no migration or dump.sql changes to check"
  exit 0
fi

# --- 2. house rules for new files -----------------------------------------------------------
for name in $NEW; do
  code=$(head_show "$MIG/$name" | sed 's/--.*$//')
  # plpgsql's own BEGIN (in DO blocks) never ends in a semicolon; a transaction statement does.
  if echo "$code" | grep -qiE '^\s*(BEGIN(\s+(TRANSACTION|WORK))?|COMMIT(\s+(TRANSACTION|WORK))?|ROLLBACK|START\s+TRANSACTION)\s*;'; then
    fail "$name has its own BEGIN/COMMIT. deploy-migrate.sh already runs each file in one transaction; remove them."
  fi
  if echo "$code" | grep -qiE '\bCONCURRENTLY\b'; then
    fail "$name uses CONCURRENTLY, which Postgres refuses inside deploy-migrate.sh's transaction. Use a plain CREATE INDEX."
  fi
done
# Checks 1 and 2 don't stop the run: one CI pass should list every problem, not the first.

# --- 3 and 4 need a database ----------------------------------------------------------------
NAME="ad-migcheck-${GITHUB_RUN_ID:-local}-$$"
WORK=$(mktemp -d)
# -v as well as -f: the postgres image keeps its data in an anonymous volume, and `docker rm`
# without -v leaves it behind (~250 MB per run here). --rm alone would remove it, but only when
# the container stops by itself, never when it is removed with -f like this.
trap 'docker rm -f -v "$NAME" > /dev/null 2>&1 || true; rm -rf "$WORK"' EXIT
# The label lets CI remove the container even if this script is killed before its trap runs (a
# cancelled run). fsync and friends are off because the database is thrown away seconds later.
docker run -d --rm --name "$NAME" --label "ci.migcheck=${GITHUB_RUN_ID:-local}" \
  -e POSTGRES_USER=test_user -e POSTGRES_PASSWORD=throwaway -e POSTGRES_DB=postgres \
  postgres:16 -c fsync=off -c synchronous_commit=off -c full_page_writes=off > /dev/null
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -U test_user -q 2> /dev/null && break
  sleep 1
done
sleep 2 # the entrypoint restarts the server once after init
psql_in() { local db=$1; shift; docker exec -i "$NAME" psql -U test_user -d "$db" -v ON_ERROR_STOP=1 -q "$@"; }
psql_in postgres -c 'CREATE DATABASE servers' -c 'CREATE DATABASE fixture'

echo "==> loading the base branch's dump.sql (what the servers have)"
git show "$BASE:$DUMP" | psql_in servers > /dev/null

# Same as deploy-migrate.sh: version order, one transaction per file, stop on the first error.
for name in $NEW; do
  echo "==> applying $name"
  if ! err=$(head_show "$MIG/$name" | psql_in servers --single-transaction 2>&1 > /dev/null); then
    echo "$err" | grep -m3 -E 'ERROR|DETAIL|LINE' >&2 || echo "$err" | tail -3 >&2
    fail "$name fails against the schema the servers have. The deploy would stop here."
    exit 1
  fi
  if ! err=$(head_show "$MIG/$name" | psql_in servers --single-transaction 2>&1 > /dev/null); then
    echo "$err" | grep -m3 -E 'ERROR|DETAIL|LINE' >&2 || echo "$err" | tail -3 >&2
    fail "$name works once but fails when run again. Guard it (IF NOT EXISTS, or a DO block that checks first) so the shared dev database can be caught up by hand."
  fi
done

echo "==> loading this change's dump.sql"
head_show "$DUMP" | psql_in fixture > /dev/null

# pg_dump's text, with differences that aren't differences evened out:
#   * comments, SET lines and blank lines;
#   * column order inside CREATE TABLE (ADD COLUMN appends; a hand-mirrored dump.sql may not);
#   * the two ways Postgres prints `col IN ('a', 'b')` / `col NOT IN (...)` on a varchar column.
#     Which one you get depends on how the constraint was created, not what it means, so a CHECK
#     recreated by a migration and the same CHECK loaded from dump.sql never print alike.
schema_of() {
  docker exec "$NAME" pg_dump -U test_user -d "$1" --schema-only --no-owner --no-privileges \
    --exclude-table=public._sqlx_migrations --exclude-table=public.deploy_migrations \
    | python3 -c '
import re, sys
LIT = r"'"'"'(?:[^'"'"']|'"'"''"'"')*'"'"'"
OP = r"(= ANY|<> ALL)"
A = re.compile(OP + r" \(ARRAY\[((?:\(" + LIT + r"::character varying\)::text(?:, )?)+)\]\)")
B = re.compile(OP + r" \(\(ARRAY\[((?:" + LIT + r"::character varying(?:, )?)+)\]\)::text\[\]\)")
ONE = re.compile(r"\)::text = (" + LIT + r")::text")
def in_list(m):
    op = "IN" if m.group(1) == "= ANY" else "NOT IN"
    return op + " (" + ", ".join(re.findall(LIT, m.group(2))) + ")"
out, table = [], None
for line in sys.stdin.read().split("\n"):
    if not line.strip() or line.startswith(("--", "SET ", "SELECT pg_catalog.set_config")) \
            or re.match(r"^\\(un)?restrict ", line):
        continue
    line = ONE.sub(r")::text IN (\1)", B.sub(in_list, A.sub(in_list, line)))
    if table is not None:
        if line.startswith(")"):
            out += sorted(table) + [line]
            table = None
        else:
            table.append(line.rstrip(","))
        continue
    out.append(line)
    if line.startswith("CREATE TABLE ") and line.endswith("("):
        table = []
print("\n".join(out))
'
}
schema_of servers > "$WORK/servers.sql"
schema_of fixture > "$WORK/fixture.sql"
if ! diff -u "$WORK/servers.sql" "$WORK/fixture.sql" > "$WORK/diff.txt"; then
  echo "    - what the migrations produce   + what $DUMP has" >&2
  grep -E '^[-+][^-+]' "$WORK/diff.txt" | sed 's/^/    /' >&2
  fail "$DUMP doesn't match the migrations. Mirror each migration into it exactly, or fix whichever side is wrong."
fi
[ "$failed" = 0 ] || exit 1
echo "==> OK: migrations run cleanly and match $DUMP"
