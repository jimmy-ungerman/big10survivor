#!/bin/bash
# Manual check of docker/entrypoint.sh against real volumes. Needs Docker and the
# ability to bind localhost ports 3921-3925. Build the image first:
#   docker build -t b10survivor-test . && docker/verify-entrypoint.sh
#
# For each case it prints the uid Node runs as, whether reads and writes work,
# and the uid:gid owning the data files.
#
# Every container and volume gets a name unique to this run, and only resources
# this run actually created are removed on exit. A name that is somehow already
# taken is a hard error; the existing resource is never reused or removed.
IMG=${IMG:-b10survivor-test}

WORK=$(mktemp -d) || exit 1
# B10V_RUN_ID exists so the name-clash behaviour can be tested; leave it unset normally.
RUN_ID=${B10V_RUN_ID:-$(basename "$WORK" | tr -dc 'a-z0-9A-Z' | tr 'A-Z' 'a-z')}
CONTAINERS=()
VOLUMES=()

cleanup() {
  local c v
  for c in ${CONTAINERS[@]+"${CONTAINERS[@]}"}; do docker rm -f "$c" >/dev/null 2>&1; done
  for v in ${VOLUMES[@]+"${VOLUMES[@]}"}; do docker volume rm "$v" >/dev/null 2>&1; done
  rm -rf "$WORK"
}
trap cleanup EXIT

# These helpers hand the name back through a variable, not by printing it: they
# must run in this shell (not a $(...) subshell) or the tracking arrays, which
# the exit trap reads, would be silently lost.
#
# new_volume LABEL VAR. Refuses a name that already exists, because
# `docker volume create` quietly succeeds for one, which would reuse (and then
# delete) somebody else's data.
new_volume() {
  local name="b10v-$RUN_ID-$1"
  if docker volume inspect "$name" >/dev/null 2>&1; then
    echo "volume $name already exists; refusing to use or remove it" >&2
    exit 1
  fi
  docker volume create "$name" >/dev/null || exit 1
  VOLUMES+=("$name")
  printf -v "$2" '%s' "$name"
}

# start_container LABEL PORT VAR [docker run args...]. Tracked only if docker run
# succeeded, so a name clash can't lead to removing the other container.
start_container() {
  local name="b10c-$RUN_ID-$1" port=$2 var=$3
  shift 3
  if ! docker run -d --name "$name" -p "127.0.0.1:$port:3002" "$@" >/dev/null; then
    echo "could not start container $name" >&2
    exit 1
  fi
  CONTAINERS+=("$name")
  printf -v "$var" '%s' "$name"
}

JWT=$(openssl rand -hex 16)
ENVS=(-e "JWT_SECRET=$JWT" -e REGISTRATION_CLOSES_AT=2099-01-01T00:00:00Z)

owners() { docker run --rm -v "$1:/d" alpine sh -c 'for f in /d /d/big10survivor.db*; do [ -e "$f" ] && stat -c "    uid:gid %u:%g  %n" "$f"; done'; }
uid_of() { docker exec "$1" sh -c "grep '^Uid' /proc/1/status | cut -f2"; }
req() { curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "{\"username\":\"$2\",\"password\":\"hunter22\",\"fullName\":\"Test $2\"}" "localhost:$1/api/auth/$3"; }
wait_up() {
  local i
  for i in $(seq 1 20); do curl -sf "localhost:$1/api/health" >/dev/null && return 0; sleep 0.5; done
  echo "    !! not healthy"; docker logs "$2" 2>&1 | tail -5; return 1
}

# make_old_volume LABEL PORT USER VAR. Reproduces what the
# previous image left behind: Node ran as root with no entrypoint, so the
# directory, the database and its -wal/-shm are root-owned, and a SIGKILL leaves
# the sidecars behind. USER is registered so it can be checked after an upgrade.
make_old_volume() {
  local vol old
  new_volume "$1" vol
  start_container "$1-old" "$2" old "${ENVS[@]}" -v "$vol:/app/data" --entrypoint node "$IMG" src/index.js
  wait_up "$2" "$old" || exit 1
  echo "    (previous image) register $3: $(req "$2" "$3" register)"
  docker kill -s KILL "$old" >/dev/null
  docker rm "$old" >/dev/null
  printf -v "$4" '%s' "$vol"
}

echo "=== A. fresh volume, default launch (root -> drops to node)"
new_volume a VA
start_container a 3921 CA "${ENVS[@]}" -v "$VA:/app/data" "$IMG"
wait_up 3921 "$CA"
echo "    node uid (PID 1): $(uid_of "$CA")"
echo "    register: $(req 3921 alice register)  login: $(req 3921 alice login)"
owners "$VA"
s=$(date +%s); docker stop "$CA" >/dev/null; echo "    docker stop: $(( $(date +%s)-s ))s, exit $(docker inspect -f '{{.State.ExitCode}}' "$CA")"

echo "=== B. root-owned volume from the previous image, DB_PATH=./data/big10survivor.db (relative)"
make_old_volume b 3922 olduser VB
echo "    before upgrade:"; owners "$VB"
start_container b 3923 CB "${ENVS[@]}" -e DB_PATH=./data/big10survivor.db -v "$VB:/app/data" "$IMG"
wait_up 3923 "$CB"
echo "    after upgrade:"; owners "$VB"
echo "    node uid (PID 1): $(uid_of "$CB")"
echo "    old user can still log in: $(req 3923 olduser login)   new write (register): $(req 3923 newuser register)"
docker stop "$CB" >/dev/null

echo "=== B2. root-owned volume, upgraded with DB_PATH set but blank (the app's own default applies)"
make_old_volume b2 3925 olduser VB2
start_container b2 3926 CB2 "${ENVS[@]}" -e DB_PATH= -v "$VB2:/app/data" "$IMG"
wait_up 3926 "$CB2"
echo "    after upgrade:"; owners "$VB2"
echo "    node uid (PID 1): $(uid_of "$CB2")"
echo "    old user can still log in: $(req 3926 olduser login)   new write (register): $(req 3926 newuser register)"
docker stop "$CB2" >/dev/null

echo "=== C. explicit non-root user (--user 65532): used as is, nothing migrated"
new_volume c VC
docker run --rm -v "$VC:/d" alpine chown 65532:65532 /d
start_container c 3924 CC "${ENVS[@]}" --user 65532:65532 -v "$VC:/app/data" "$IMG"
wait_up 3924 "$CC"
echo "    node uid (PID 1): $(uid_of "$CC")"
echo "    register: $(req 3924 carol register)  login: $(req 3924 carol login)"
owners "$VC"
docker stop "$CC" >/dev/null

echo "=== D. nothing outside the data files is ever chowned"
new_volume d VD
docker run --rm -v "$VD:/d" alpine sh -c 'ln -s /etc/passwd /d/big10survivor.db; ln -s /etc/hostname /d/big10survivor.db-wal'
echo "    symlinked DB + WAL inside the volume -> /etc/passwd owner after the entrypoint ran: $(docker run --rm -v "$VD:/app/data" "$IMG" sh -c 'stat -c %U /etc/passwd')  (want root)"
echo "    symlinked WAL target /etc/hostname owner:                                        $(docker run --rm -v "$VD:/app/data" "$IMG" sh -c 'stat -c %U /etc/hostname')  (want root)"
out=$(docker run --rm -e DB_PATH=/etc/hosts "$IMG" sh -c 'stat -c %U /etc/hosts' 2>&1)
echo "    DB_PATH=/etc/hosts (outside /app/data) ->"; echo "$out" | sed 's/^/      /'
out=$(docker run --rm -e DB_PATH=./data/../../etc/hosts "$IMG" sh -c 'stat -c %U /etc/hosts' 2>&1)
echo "    DB_PATH=./data/../../etc/hosts (climbs out through the data dir) ->"; echo "$out" | sed 's/^/      /'
echo "    still unprivileged when started with no runtime user: uid $(docker run --rm "$IMG" id -u)"

echo "=== E. cleanup bookkeeping: only this run's resources are removed"
echo "    run id: $RUN_ID; tracking ${#CONTAINERS[@]} containers and ${#VOLUMES[@]} volumes"
