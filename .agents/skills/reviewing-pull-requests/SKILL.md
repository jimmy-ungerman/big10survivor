---
name: reviewing-pull-requests
description: How to review pull requests on big10survivor, a Big Ten survivor pool app (Node ESM, Express 5, node:sqlite, React 19, Vite, Tailwind v4). Covers the pool rules a change must not break, the invariants the code relies on, what tests a change needs, and what to ignore.
---

# Reviewing pull requests on big10survivor

Report only problems that would break real behavior for the pool's players or the admin. Skip style, naming and formatting. Every finding should name the file and line, the input or state that triggers it, and the wrong result.

## The pool rules (a change must not weaken these)

- 18 Big Ten teams, 13 regular-season weeks. A player picks 1 or 2 teams a week.
- A team can be used once a season. Every team must be used by the end of week 13, so at most 5 double-pick weeks.
- Only teams playing that week can be picked. No bye-week teams.
- A pick locks at its own game's kickoff, not at a weekly cutoff.
- A double-pick week needs both picks to win. Any loss eliminates the player. Ties count as losses.
- A win means an outright win. There are no spreads.
- Registration is open and the first user becomes admin.

## Invariants to check against

1. **One rules path for picks.** `submitPick` in `src/services/pickSubmission.js` serves both the manual endpoint (`routes/picks.js`) and the auto-picker (`jobs/autoPicker.js`). A rule added to only one of them is a bug. Flag any new code that writes to `picks` without going through `submitPick`.
2. **Pick rules are checked server-side.** The client may mirror a rule for display, but the server must enforce it: kickoff lock, used team, weekly cap, double-pick cap, elimination, active week, dead games (cancelled or postponed).
3. **Check-then-write must be atomic.** A rule check followed by an `INSERT` outside one transaction can be raced by two requests. Flag it if a new path does this. Use `transaction()` from `src/db/index.js`. Its callback must be synchronous: an `await` inside would hold the transaction open while other requests run, and the helper throws on it.
4. **ESPN is not trusted.** `src/services/espn.js` maps ESPN status to `scheduled | in_progress | complete | postponed | cancelled`. Look for assumptions that a field exists, that a game ends in `complete`, or that ESPN is reachable. A failed fetch must not wipe or corrupt rows already in `games`.
5. **Polling only runs around games.** Server polling and client polling (`client/src/lib/usePolling.js`) are limited to game windows and are off in hidden tabs. A change that polls always, or polls postponed games on a different schedule than other games, undoes recent work.
6. **Schedule comes from the DB.** `GET /games` and `/games/schedule` read the seeded `games` table. A new ESPN call in a request path is a regression.
7. **Sessions.** `src/middleware/auth.js` checks the token against the live account, including `token_version`. A password change must bump `token_version`. Do not cache the user in the JWT in a way that skips this check.
8. **Rate limits and proxy.** `middleware/rateLimit.js` keys on client IP, so it depends on `TRUST_PROXY`. A change to proxy handling can turn every user into one IP or let a client spoof one. `LOGIN_LIMIT_BY=username` is the supported alternative.
9. **Schema changes.** `src/db/schema.sql` plus the `ALTER TABLE` migrations in `src/db/index.js` run on an existing production database at boot. A migration must be safe to run twice, must keep existing rows valid, and must not fail startup silently. New `NOT NULL` columns need a default.
10. **Seasons.** Data is keyed by `season`. A query that drops the season filter mixes years. Check leaderboard and plan queries especially.
11. **Visibility.** Other players' current-week picks stay hidden until their games start (`services/pickVisibility.js`). Flag any endpoint or response field that exposes them earlier.
12. **Money and admin.** `/admin` routes need the admin guard. Entry fee and paid status must not be settable by a normal user.

## Tests

- A bug fix needs a test that fails without the fix. Ask whether the test would still pass if the fix were reverted. A test that passes either way is a finding.
- Server tests live in `tests/*.test.js` (`node:test`, run with `npm test`). Each file imports `tests/helpers.js` first, which gives it a throwaway SQLite file. Component tests are in `client/` and run with `npm run test:client` (vitest).
- Tests that can hang need a timeout. The runner sets `--test-timeout=30000`.
- Tests should not call the real ESPN API or depend on the current date. `YEAR` in the helpers is next year on purpose, so the season is never over.

## Commits and release

- Releases run through semantic-release from commit messages. A `fix:` or `perf:` commit releases a patch, `feat:` a minor, and `chore(deps):` a patch. Flag a PR whose type does not match what it changes, for example a bug fix titled `chore:` that would ship no release.
- Only changes under `src/**`, `client/**`, `shared/**`, `package.json`, `package-lock.json`, `Dockerfile` and `docker/**` trigger a real release (the `paths` filter on release.yaml, mirrored by the preview job in ci.yaml).
- Changes to `.releaserc.json` and to the release or CI workflows need extra care: a mistake can stop releases without any error. Do not "tidy" the `chore` release rule or the release-notes type list.

## Dependency PRs (Renovate)

- Read the diff against the PR body. A grouped PR that lists npm updates but only changes a workflow file means the lockfile update failed.
- A bump that changes a major version needs evidence the code was checked against the breaking changes. Express 5 and Vite are the usual trouble spots, and the production-only static and catch-all route code is where Express broke before.
- `@vitejs/plugin-react` and `vite` are peer-linked. They must move together.
- Lockfile-only churn in the top-level `version` field is not a finding.

## Do not flag

- Formatting, comment wording, or the choice between equivalent patterns.
- Missing JSDoc or TypeScript types. The project is plain JavaScript.
- Hand-written SQL with `$1` placeholders. That is the project's pattern and it is parameterized.
- Pre-existing problems in code the PR does not touch, unless the PR makes them worse.
