#!/bin/bash
# Manual check of docker/entrypoint.sh against real volumes. Needs Docker and the
# ability to reach localhost ports 3921-3924. Build the image first:
#   docker build -t b10survivor-test . && docker/verify-entrypoint.sh
# Prints, for each case, the uid Node runs as, whether writes work, and who owns
# the data files. See the expectations in the section headings.
IMG=${IMG:-b10survivor-test}
JWT=$(openssl rand -hex 16)
ENVS="-e JWT_SECRET=$JWT -e REGISTRATION_CLOSES_AT=2099-01-01T00:00:00Z"
cleanup() { for c in b10a b10b b10old b10c; do docker rm -f $c >/dev/null 2>&1; done; for v in b10-a b10-b b10-c b10-d; do docker volume rm $v >/dev/null 2>&1; done; }
trap cleanup EXIT; cleanup
owners() { docker run --rm -v $1:/d alpine sh -c 'for f in /d /d/big10survivor.db* ; do [ -e "$f" ] && stat -c "    uid:gid %u:%g  %n" "$f"; done'; }
uid_of() { docker exec $1 sh -c "grep '^Uid' /proc/1/status | cut -f2"; }
req() { curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "{\"username\":\"$2\",\"password\":\"hunter22\",\"fullName\":\"Test $2\"}" localhost:$1/api/auth/$3; }
wait_up() { for i in $(seq 1 20); do curl -sf localhost:$1/api/health >/dev/null && return 0; sleep 0.5; done; echo "    !! not healthy"; docker logs $2 2>&1 | tail -5; return 1; }

echo "=== A. fresh volume, default launch (root -> drops to node)"
docker volume create b10-a >/dev/null
docker run -d --name b10a -p 3921:3002 $ENVS -v b10-a:/app/data $IMG >/dev/null; wait_up 3921 b10a
echo "    node uid (PID 1): $(uid_of b10a)"
echo "    register: $(req 3921 alice register)  login: $(req 3921 alice login)"
owners b10-a
s=$(date +%s); docker stop b10a >/dev/null; echo "    docker stop: $(( $(date +%s)-s ))s, exit $(docker inspect -f '{{.State.ExitCode}}' b10a)"

echo "=== B. root-owned volume from the previous image (old data + leftover WAL/SHM)"
docker volume create b10-b >/dev/null
# the previous image ran node as root with no entrypoint: reproduce that, then SIGKILL it so the -wal/-shm sidecars stay behind
docker run -d --name b10old -p 3922:3002 $ENVS -v b10-b:/app/data --entrypoint node $IMG src/index.js >/dev/null; wait_up 3922 b10old
echo "    (old image) register olduser: $(req 3922 olduser register)"
docker kill -s KILL b10old >/dev/null; docker rm b10old >/dev/null
echo "    before upgrade:"; owners b10-b
docker run -d --name b10b -p 3923:3002 $ENVS -v b10-b:/app/data $IMG >/dev/null; wait_up 3923 b10b
echo "    after upgrade:"; owners b10-b
echo "    node uid (PID 1): $(uid_of b10b)"
echo "    old user can still log in: $(req 3923 olduser login)   new write (register): $(req 3923 newuser register)"
docker stop b10b >/dev/null

echo "=== C. explicit non-root user (--user 65532): used as is, nothing migrated"
docker volume create b10-c >/dev/null
docker run --rm -v b10-c:/d alpine chown 65532:65532 /d
docker run -d --name b10c -p 3924:3002 $ENVS --user 65532:65532 -v b10-c:/app/data $IMG >/dev/null; wait_up 3924 b10c
echo "    node uid (PID 1): $(uid_of b10c)"
echo "    register: $(req 3924 carol register)  login: $(req 3924 carol login)"
owners b10-c
docker stop b10c >/dev/null

echo "=== D. nothing outside the data files is ever chowned"
docker volume create b10-d >/dev/null
docker run --rm -v b10-d:/d alpine sh -c 'ln -s /etc/passwd /d/big10survivor.db; ln -s /etc/hostname /d/big10survivor.db-wal'
echo "    symlinked DB + WAL inside the volume -> /etc/passwd owner after the entrypoint ran: $(docker run --rm -v b10-d:/app/data $IMG sh -c 'stat -c %U /etc/passwd')  (want root)"
echo "    symlinked WAL target /etc/hostname owner:                                        $(docker run --rm -v b10-d:/app/data $IMG sh -c 'stat -c %U /etc/hostname')  (want root)"
out=$(docker run --rm -e DB_PATH=/etc/hosts $IMG sh -c 'stat -c %U /etc/hosts' 2>&1)
echo "    DB_PATH=/etc/hosts (outside /app/data) ->"; echo "$out" | sed 's/^/      /'
echo "    still unprivileged when started with no runtime user: uid $(docker run --rm $IMG id -u)"
