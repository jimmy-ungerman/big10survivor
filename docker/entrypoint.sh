#!/bin/sh
# Container entrypoint: run the app as an unprivileged user.
#
#  - Started as root (the default): fix ownership of the data directory and the
#    SQLite database files so the unprivileged user can write them, then drop
#    privileges and exec the command. This is what lets volumes created by
#    earlier, root-running images keep working.
#  - Started as a specific non-root user (`docker run --user`, a Kubernetes
#    runAsUser): that choice is respected. Nothing is changed and the command
#    runs as that user, so the data volume must already be writable by it.
#
# Ownership is only ever changed for /app/data itself and for the database file
# and its SQLite sidecars when they are plain files directly inside it. Nothing
# is chowned recursively, nothing is followed through a symlink, and a DB_PATH
# pointing anywhere else is left alone.
set -e

DATA_DIR=/app/data
RUN_AS=node

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  if [ ! -L "$DATA_DIR" ]; then
    chown "$RUN_AS:$RUN_AS" "$DATA_DIR"
  fi

  DB="${DB_PATH:-$DATA_DIR/big10survivor.db}"
  if [ "$(dirname "$DB")" = "$DATA_DIR" ]; then
    # The database, its write-ahead log and shared memory, a rollback journal,
    # and the backup the app takes before its first migration.
    for f in "$DB" "$DB-wal" "$DB-shm" "$DB-journal" "$DB.pre-seasons.bak"; do
      if [ -f "$f" ] && [ ! -L "$f" ]; then
        chown "$RUN_AS:$RUN_AS" "$f"
      fi
    done
  else
    echo "DB_PATH ($DB) is not directly inside $DATA_DIR, so its ownership is left as is." >&2
    echo "It must be writable by the '$RUN_AS' user (uid $(id -u "$RUN_AS"))." >&2
  fi

  exec su-exec "$RUN_AS" "$@"
fi

exec "$@"
