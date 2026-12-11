#!/usr/bin/env bash
# Boot the production image the way the cluster does and check that it comes up healthy.
#
#   scripts/smoke.sh                  build the image, run it on an empty database
#   SMOKE_DB=path/to/big10survivor.db scripts/smoke.sh
#                                     run it on a copy of that database (migrations, real rows)
#   SMOKE_IMAGE=ghcr.io/... scripts/smoke.sh
#                                     test an already-built image instead of building one
#
# The container runs the way the cluster runs it: as the image's own user (no --user, so a
# missing USER in the Dockerfile shows up as the app running as root), with a read-only root
# filesystem, no capabilities, and only /app/data writable.
#
# Unit tests import src/ directly, so they never see a Dockerfile that forgot to COPY a file,
# a user or file permission problem, or a migration that fails on real data. This does.
#
# Needs docker, curl and openssl. SMOKE_DB runs also need the sqlite3 CLI on the host (it is
# preinstalled on macOS and on GitHub's ubuntu runners).
set -euo pipefail

cd "$(dirname "$0")/.."

image="${SMOKE_IMAGE:-big10survivor:smoke}"
name="big10survivor-smoke-$$"
port="${SMOKE_PORT:-3102}"
metrics_port="${SMOKE_METRICS_PORT:-9192}"
secret="$(openssl rand -hex 24)"
vol="$name-data"
base="http://127.0.0.1:${port}"

cleanup() {
  docker rm -f "$name" "$name-seed" >/dev/null 2>&1 || true
  docker volume rm "$vol" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  echo "--- container logs ---" >&2
  docker logs "$name" >&2 2>&1 || true
  exit 1
}

if [[ -z "${SMOKE_IMAGE:-}" ]]; then
  docker build -q -t "$image" . >/dev/null
fi

docker volume create "$vol" >/dev/null

# The app migrates any database it opens, so it only ever sees a copy. The copy goes in with
# `docker cp`, not a bind mount: Docker Desktop on macOS does not share temp dirs like
# /var/folders, and a bind mount of one is an empty directory the app quietly fills with a
# brand-new database, so the run would test nothing.
if [[ -n "${SMOKE_DB:-}" ]]; then
  docker create --name "$name-seed" -v "$vol:/app/data" "$image" >/dev/null
  docker cp "$SMOKE_DB" "$name-seed:/app/data/big10survivor.db"
  [[ -f "${SMOKE_DB}-wal" ]] && docker cp "${SMOKE_DB}-wal" "$name-seed:/app/data/big10survivor.db-wal"
  docker rm "$name-seed" >/dev/null
fi

# Own the data volume like the live PVC: root:1000 with the setgid bit (the pod's fsGroup) and
# files owned by uid 1000. The image runs as uid 1000 and never changes ownership itself.
docker run --rm --user 0 -v "$vol:/app/data" --entrypoint sh "$image" -c \
  'chown 0:1000 /app/data && chmod 2775 /app/data && find /app/data -mindepth 1 -exec chown 1000:1000 {} +'

# NODE_ENV=production and PORT come from the image, so a missing or placeholder JWT_SECRET
# fails the boot here exactly as it would in the cluster. TRUST_PROXY and LOGIN_LIMIT_BY mirror
# the HelmRelease.
docker run -d --name "$name" \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -p "127.0.0.1:${port}:3002" \
  -p "127.0.0.1:${metrics_port}:9090" \
  -v "$vol:/app/data" \
  -e JWT_SECRET="$secret" \
  -e CORS_ORIGIN="$base" \
  -e TRUST_PROXY=10.42.0.0/16 \
  -e LOGIN_LIMIT_BY=username \
  "$image" >/dev/null || fail "docker could not start the container (for example a bad CMD or USER)"

# Same probe the kubelet uses: readiness is the SQLite SELECT 1.
ready=""
for _ in $(seq 1 60); do
  [[ "$(docker inspect -f '{{.State.Running}}' "$name")" == "true" ]] || fail "container exited during boot"
  if curl -fsS "$base/readyz" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ -n "$ready" ]] || fail "/readyz never returned 200"

check() { # check <description> <expected status> <path> [curl args...]
  local desc="$1" want="$2" path="$3"; shift 3
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' "$@" "$base$path")"
  [[ "$got" == "$want" ]] || fail "$desc: GET $path returned $got, wanted $want"
  echo "ok   $desc"
}

# The image's own USER, not a flag or a platform setting, should have the app running as `node`.
app_uid="$(docker exec "$name" sh -c 'cat /proc/1/status | sed -n "s/^Uid:[[:space:]]*\([0-9]*\).*/\1/p"')"
[[ "$app_uid" == "1000" ]] || fail "the app runs as uid $app_uid, wanted 1000 (node)"
echo "ok   app runs as uid 1000"

check "liveness probe" 200 /healthz
check "readiness probe" 200 /readyz
check "image HEALTHCHECK path" 200 /api/health
check "status" 200 /api/status
check "registration status" 200 /api/auth/registration-status
check "frontend bundle is served" 200 /
check "unknown API path is a 404, not the SPA" 404 /api/nope
check "auth is enforced" 401 /api/leaderboard

# /api/status answers 200 even when degraded (an ESPN blip must not fail the build), so only
# check its shape: the version baked into the image and a database check.
curl -fsS "$base/api/status" | grep -Eq '"version":"[0-9]+\.[0-9]+\.[0-9]+' || fail "/api/status did not report a version"
curl -fsS "$base/api/status" | grep -q '"database":{"ok":true}' || fail "/api/status says the database is not ok"
# Prometheus scrapes its own port; the public port must not serve it.
curl -fsS "http://127.0.0.1:${metrics_port}/metrics" | grep -q '^big10survivor_database_up 1' || fail "the metrics port did not report the database up"
# The SPA fallback answers /metrics with index.html, so check the body rather than the status.
if curl -s "$base/metrics" | grep -q '^big10survivor_database_up'; then fail "/metrics is served on the public port"; fi
echo "ok   metrics are on their own port, not the public one"
curl -fsS "$base/" | grep -q '<div id="root"' || fail "/ did not return the built index.html"

# Authenticated reads, so a broken query or schema surfaces too.
if [[ -n "${SMOKE_DB:-}" ]]; then
  # Real database: its users already exist. First prove the app is on the copy we seeded and
  # not a fresh empty file.
  want_users="$(sqlite3 "$SMOKE_DB" 'SELECT COUNT(*) FROM users')"
  have_users="$(docker exec "$name" node -e \
    "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync(process.env.DB_PATH).prepare('SELECT COUNT(*) c FROM users').get().c)")"
  [[ "$want_users" -gt 0 && "$have_users" == "$want_users" ]] \
    || fail "app sees $have_users users, snapshot has $want_users (a snapshot with no users, or the copy was not seeded)"
  echo "ok   app is running on the seeded database ($have_users users)"
  # Served from the database, so only checked where games already exist. On an empty database
  # this route waits on an ESPN seed, which would make the run depend on ESPN.
  check "public games" 200 /api/games
  # Sign a session for an admin with the app's own signSession (the payload includes the
  # account's token_version, so it is not worth re-implementing here).
  token="$(docker exec "$name" node --input-type=module -e \
    "import {DatabaseSync} from 'node:sqlite'; import {signSession} from '/app/src/services/session.js';
     const u=new DatabaseSync(process.env.DB_PATH).prepare('SELECT * FROM users WHERE is_admin=1 ORDER BY id LIMIT 1').get();
     console.log(signSession(u))")"
else
  # Empty database. POST /api/auth/register is not usable here: sign-ups close with the season,
  # and whether that has happened depends on today's date. So create the account the way
  # register does (createUser and addEntry in one transaction, so the player is in the pool
  # and the leaderboard has a row), then sign in over HTTP with its real password, which
  # exercises bcrypt, the login route and the session cookie.
  docker exec "$name" node --input-type=module -e \
    "import bcrypt from 'bcryptjs';
     import {transaction} from '/app/src/db/index.js';
     import {createUser} from '/app/src/services/accounts.js';
     import {addEntry, getSeasonState} from '/app/src/services/season.js';
     const passwordHash = await bcrypt.hash('smoke-test-password-1', 10);
     transaction(() => { const id = createUser({username:'smoke', passwordHash, fullName:'Smoke Test', isAdmin:true}); addEntry(id, getSeasonState().year); });" \
    || fail "could not create the smoke admin account"
  headers="$(curl -fsS -D - -o /dev/null -X POST "$base/api/auth/login" \
    -H 'Content-Type: application/json' \
    -d '{"username":"smoke","password":"smoke-test-password-1"}')" || fail "POST /api/auth/login failed"
  echo "ok   login with a real password"
  token="$(sed -n 's/^[Ss]et-[Cc]ookie: token=\([^;]*\).*/\1/p' <<<"$headers" | tr -d '\r')"
fi
[[ -n "$token" ]] || fail "could not get a session token for an admin"
# Several routes require ?season=. Use the newest season that has picks, else the newest season.
season="$(docker exec "$name" node -e \
  "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync(process.env.DB_PATH).prepare('SELECT COALESCE((SELECT MAX(season) FROM picks),(SELECT MAX(year) FROM seasons)) s').get().s)")"
[[ "$season" =~ ^[0-9]{4}$ ]] || fail "could not work out the current season (got '$season')"
# Sent by hand: the cookie is Secure in production and curl's jar would withhold it over http.
auth=(-H "Cookie: token=$token")
check "authenticated /api/auth/me" 200 /api/auth/me "${auth[@]}"
check "authenticated /api/leaderboard" 200 /api/leaderboard "${auth[@]}"
check "authenticated /api/split" 200 /api/split "${auth[@]}"
check "authenticated /api/plan" 200 "/api/plan?season=$season" "${auth[@]}"
check "authenticated /api/picks/my-season" 200 "/api/picks/my-season?season=$season" "${auth[@]}"
check "authenticated /api/picks/my-teams" 200 "/api/picks/my-teams?season=$season" "${auth[@]}"
# These read tables and columns added by startup migrations (voided_picks, season_entries,
# users.token_version), so a migration that stopped running fails here.
check "authenticated /api/picks (voided picks)" 200 /api/picks "${auth[@]}"
check "admin /api/admin/missing-picks (season entries)" 200 /api/admin/missing-picks "${auth[@]}"
check "admin /api/admin/not-joined" 200 /api/admin/not-joined "${auth[@]}"

# Still serving after all of that, and nothing crashed on the way.
[[ "$(docker inspect -f '{{.State.Running}}' "$name")" == "true" ]] || fail "container died during the checks"
if docker logs "$name" 2>&1 | grep -Eq 'Server failed to start|Uncaught exception|EROFS|EACCES'; then
  fail "container logged a fatal error"
fi

if [[ -n "${SMOKE_DB:-}" ]]; then
  # Stop first so the WAL is checkpointed, then pull the migrated copy back out and check it.
  out="$(mktemp -d)"
  docker stop "$name" >/dev/null
  docker cp "$name:/app/data/big10survivor.db" "$out/big10survivor.db"
  # Migrations may still sit in the WAL; without it the check would read the pre-migration file.
  docker cp "$name:/app/data/big10survivor.db-wal" "$out/big10survivor.db-wal" 2>/dev/null || true
  # Replay the WAL into the main file first so the check judges the committed state.
  # It prints busy|log|checkpointed and exits 0 even when a reader blocked it, so read the busy flag.
  cp_row="$(sqlite3 "$out/big10survivor.db" 'PRAGMA wal_checkpoint(TRUNCATE)')" \
    || { rm -rf "$out"; fail "could not checkpoint the WAL into the copied database"; }
  [[ "${cp_row%%|*}" == "0" ]] || { rm -rf "$out"; fail "the WAL checkpoint was blocked ($cp_row), so the copy was not checked"; }
  [[ "$(sqlite3 "$out/big10survivor.db" 'PRAGMA integrity_check')" == "ok" ]] \
    || { rm -rf "$out"; fail "database copy failed integrity_check after migration"; }
  rm -rf "$out"
  echo "ok   migrated database passes integrity_check"
fi

echo "smoke test passed ($image)"
