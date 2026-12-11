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
- **Container user:** the image runs as uid/gid 1000 (`USER 1000:1000`) with no entrypoint, and `/app/data` is created owned by 1000. That matches the cluster standard (pod `runAsUser`/`fsGroup` 1000). An existing volume keeps its ownership and must be writable by uid 1000; in the cluster the pod's `fsGroup` does that, and running the image by hand on an old root-owned volume needs a one-time `chown -R 1000:1000` on it (the directory and the database files inside it, not just the directory).
- **Deploy smoke tests:** `npm test` imports `src/` directly, so it cannot tell you the image works. `npm run smoke` builds the image and boots it the way the cluster runs it (the image's own user, read-only root filesystem, no capabilities, only `/app/data` writable), then checks health, the SPA, a real login and authenticated routes. CI runs it on every PR (`Smoke test image`). Run `npm run smoke:prod` before merging anything that touches `src/db/`, the Dockerfile or startup: it streams the live SQLite files out of `big10survivor-0` with a read-only `tar` and boots the new image on that copy, so migrations run on real rows and the migrated copy gets an `integrity_check`. It is local only; production data does not go into CI. Seed copies with `docker cp`, not a bind mount: Docker Desktop on macOS does not share `/var/folders`, so a bind mount there is an empty directory and the app would quietly create a fresh database. The empty-database run creates its admin directly because sign-ups depend on the season and today's date.
- **Fixes come with tests.** Write the failing test first, then the fix. Then break the fix on purpose and confirm a test fails.
- **Commit before breaking code on purpose.** Restoring with `git checkout -- src shared client` also throws away uncommitted real edits.
- **Commits** use conventional types (`fix`, `feat`, `perf`, `test`, `chore`, `docs`), because semantic-release reads them to pick the version.
- **Release identity:** the Release workflow pushes the `chore(release)` commit and tag with a GitHub App installation token, minted by `actions/create-github-app-token` from credentials loaded out of 1Password with the `OP_SERVICE_ACCOUNT_TOKEN` repository secret (`op://kube-secrets/github-bot`), the same app and pattern pork3s's Tag workflow uses. `main` is protected by a ruleset that `github-actions[bot]` cannot bypass on a user-owned repo, so releases need all of: the app installed on this repo with Contents, Issues and Pull requests write; the secret; and the app listed as a bypass actor on `main`'s ruleset. If one is missing, the Release run fails at Load Secrets, Generate Token or the semantic-release push check. Run `gh workflow run Release --repo jimmy-ungerman/big10survivor` to test it: with nothing to release it still checks the push. The release commit ends in `[skip ci]`, so it does not start another run.

- **PRs:** branch from `main` and open a PR. Jimmy merges.
- **Review findings** (from Kritika or anyone else): check each one against real behavior, using the prod database or the live ESPN data where it matters. Fix the valid ones, say plainly which ones you skip and why, and reply on the PR.
