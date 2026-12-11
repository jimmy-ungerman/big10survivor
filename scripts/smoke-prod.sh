#!/usr/bin/env bash
# Run the smoke test against a copy of the production database.
#
# Streams the live SQLite files out of the pod with a read-only `tar` (nothing is written in
# the cluster), then boots the image you are about to ship on that copy. Local only: production
# data never goes into CI.
set -euo pipefail

cd "$(dirname "$0")/.."

snap="$(mktemp -d)"
trap 'rm -rf "$snap"' EXIT

# The -wal file holds recent writes that the .db file does not have yet.
pull() {
  kubectl -n default exec big10survivor-0 -- \
    tar cf - -C /app/data big10survivor.db big10survivor.db-wal | tar xf - -C "$snap"
}
# The copy is not atomic; a torn read shows up here, so retry once before blaming the image.
# Checkpointing replays the WAL into the main file, so a .db and -wal that do not belong
# together fail here, and the copy that gets seeded into the container is self-contained.
# intact() leaves the reason for a failure in $why, because a torn pull, a blocked checkpoint
# and a corrupt database are different problems and the operator should be told which one.
why=""
intact() {
  local row check
  # It prints busy|log|checkpointed and exits 0 even when blocked, so read the busy flag.
  row="$(sqlite3 "$snap/big10survivor.db" 'PRAGMA wal_checkpoint(TRUNCATE)' 2>&1)" \
    || { why="the WAL checkpoint could not run: ${row:-sqlite3 failed} (a torn or truncated pull)"; return 1; }
  [[ "${row%%|*}" == "0" ]] \
    || { why="the WAL checkpoint was blocked ($row), so the copy is not self-contained (a torn pull)"; return 1; }
  check="$(sqlite3 "$snap/big10survivor.db" 'PRAGMA integrity_check' 2>&1)" || true
  [[ "$check" == "ok" ]] \
    || { why="integrity_check did not report ok: $(head -n 1 <<<"$check")"; return 1; }
}

pull
intact || { sleep 2; pull; intact; } || { echo "snapshot is not usable after two pulls: $why" >&2; exit 1; }

SMOKE_DB="$snap/big10survivor.db" exec scripts/smoke.sh
