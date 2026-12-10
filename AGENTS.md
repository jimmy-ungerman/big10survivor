# Notes for agents

## Production

- **Where:** the pork3s Kubernetes cluster (the default kubeconfig context, `admin@main`). Namespace `default`, StatefulSet `big10survivor`, pod `big10survivor-0`, Service on port 3002. Public at https://survivor.porkboi.io through Cloudflare Tunnel and Envoy Gateway (`envoy-external`).
- **Config:** `kubernetes/apps/default/big10survivor/app/helmrelease.yaml` in the `jimmy-ungerman/pork3s` repo (cloned at `~/code/projects/pork3s`). Flux applies it; secrets come from the ExternalSecret next to it.
- **Data:** SQLite at `/app/data/big10survivor.db`, on the PVC `config-big10survivor-0` (`ceph-block`, ReadWriteOnce).

## Rules for prod

- **Read only.** `kubectl get`, `describe` and `logs` are fine. Use `exec` only for commands that read (`ls`, `cat`), never ones that write.
- **Never change the cluster directly:** no `apply`, `edit`, `patch`, `delete`, `scale` or `rollout restart`, and never write to the prod database. The kubeconfig has admin rights, so nothing but these rules stops you.
- **Deploys** are a PR in pork3s that bumps the image tag (with its digest) in the helmrelease. Leave the merge to Jimmy. On every bump, check `TRUST_PROXY` is still set, and read the downgrade notes at the top of the helmrelease before rolling back.
- **Don't guess about prod.** Read it from the cluster before stating it.

## Reading the prod database

The image has no `sqlite3`. Don't install it in the pod, and don't start a debug pod to mount the PVC: both change prod, and the `ceph-block` volume is already attached to the app's node. Stream the files out instead, then query the copy locally:

```sh
mkdir -p /tmp/prod && kubectl -n default exec big10survivor-0 -- \
  tar cf - -C /app/data big10survivor.db big10survivor.db-wal | tar xf - -C /tmp/prod
sqlite3 /tmp/prod/big10survivor.db 'PRAGMA integrity_check'
```

- **Take the `-wal` file too.** The app runs SQLite in WAL mode, so recent writes may exist only there; the `.db` file alone can be hours behind.
- **The copy isn't atomic.** If `integrity_check` reports anything but `ok`, run it again.
- **Don't write anything in the pod,** not even a backup to `/tmp`.

## Testing against real data

`data/prod-snapshot.db` is a local copy of prod (gitignored). Refresh it with the copy above. The app migrates any database it opens, so copy the snapshot and point `DB_PATH` at the copy rather than at the snapshot itself.

## Working on the code

- **Pool rules:** the rules the code must keep (one use per team, every team used by week 13, picks lock at their own game's kickoff, no bye-week picks) and the invariants behind them are in `.agents/skills/reviewing-pull-requests/SKILL.md`. Read it before changing picks, games, seasons or eliminations.
- **Running it locally:** `cp .env.example .env`, then `npm run dev` starts the API on `PORT` (default 3002) and Vite on `VITE_PORT` (default 5174), which proxies `/api` to the API. Neither falls back to a free port, so a second worktree running at the same time needs its own `PORT` and `VITE_PORT` in its `.env`. Orca sets these for its worktrees; elsewhere, set them yourself.
- **Tests:** `npm test` runs the server tests (node:test), `npm run test:client` the component tests (vitest). Give any test that can hang a timeout, so it fails instead.
- **Deploy smoke tests:** `npm test` imports `src/` directly, so it cannot tell you the image works. `npm run smoke` builds the image, boots it as the cluster does (root entrypoint dropping to `node`) and checks health, the SPA and authenticated routes; `SMOKE_HARDENED=1 npm run smoke` runs it as uid 1000 with a read-only filesystem. CI runs both on every PR (`Smoke test image`). Run `npm run smoke:prod` before merging anything that touches `src/db/`, the Dockerfile, the entrypoint or startup: it streams the live SQLite files out of `big10survivor-0` with a read-only `tar` and boots the new image on that copy, so migrations run on real rows and the migrated copy gets an `integrity_check`. It is local only; production data does not go into CI. Seed copies with `docker cp`, not a bind mount: Docker Desktop on macOS does not share `/var/folders`, so a bind mount there is an empty directory and the app would quietly create a fresh database. The empty-database run inserts its admin directly because sign-ups depend on the season and today's date.
- **Fixes come with tests.** Write the failing test first, then the fix. Then break the fix on purpose and confirm a test fails.
- **Commit before breaking code on purpose.** Restoring with `git checkout -- src shared client` also throws away uncommitted real edits.
- **Commits** use conventional types (`fix`, `feat`, `perf`, `test`, `chore`, `docs`), because semantic-release reads them to pick the version.
- **PRs:** branch from `main` and open a PR. Jimmy merges.
- **Review findings** (from Kritika or anyone else): check each one against real behavior, using the prod database or the live ESPN data where it matters. Fix the valid ones, say plainly which ones you skip and why, and reply on the PR.
