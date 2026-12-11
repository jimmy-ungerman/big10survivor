# Big Ten Survivor

A survivor pool for the Big Ten football season. Players pick 1 or 2 Big Ten teams each week; a pick locks at its own game's kickoff, a loss eliminates the player, and the last one standing wins. Games and scores come from ESPN and are served from SQLite, so no ESPN call ever sits in a request path.

## Development

```bash
npm install
cp .env.example .env   # then set JWT_SECRET
npm run dev            # API on :3002, Vite on :5174
```

`npm test` runs the server tests (node:test), `npm run test:client` the component tests (vitest), and `npm run smoke` boots the built image the way the cluster runs it. See `AGENTS.md` for the full contributor notes.

### Prometheus metrics

`GET /metrics` on its own port (`METRICS_PORT`, default 9090), separate from the Express port so the public route never exposes it. Unauthenticated, in-cluster only. A scrape never calls ESPN: the pool gauges are cheap `COUNT(*)` reads of SQLite at scrape time, and a failed read leaves its gauge absent instead of failing the scrape (`big10survivor_database_up` reports that). Exception text is not exposed.

| Metric | Meaning |
| --- | --- |
| `big10survivor_database_up` | `1` when SQLite answers `SELECT 1`, `0` when it does not. |
| `big10survivor_job_last_{success,error}_timestamp_seconds{task}` | Per-pod background job timestamps for `scores`, `picks` and `seeding`. The label is `task`, not `job`, because Prometheus renames an app-emitted `job` to `exported_job`. |
| `big10survivor_job_last_run_ok{task}` | `1` when the most recent run of a job succeeded, `0` when it failed. Absent until the job has run once. |
| `big10survivor_users_registered` | Registered users. |
| `big10survivor_players_alive`, `big10survivor_players_eliminated` | Players still in / out of the current season (`season_entries`). |
| `big10survivor_current_season` | Season of the newest row in the `seasons` table. Absent before a season row exists. |
| `big10survivor_current_week` | Current week from the `games` table: the earliest week with an open game, falling back to the newest week on record. A week that stops advancing in season means seeding is stuck. Absent until the season has games. |
| `big10survivor_picks_current_week` | Picks made for the current week. Absent until the season has games. |
| `big10survivor_picks_missing_before_lock` | Alive players with no pick yet for the current week. Picks lock at each game's own kickoff, so the gauge is present while any game of the week has not kicked off and absent after — from then on the app's own job eliminates players with no picks. Players with a voided pick (a cancelled game) are not counted: the app never eliminates them for missing the week. |
| `big10survivor_http_requests_total{method,route,status}` | Requests on the main app. `route` is the matched pattern (never the raw URL); requests with no route fold into `spa`, `static` or `unmatched`. `method` is allow-listed to the standard verbs, anything else folding into `OTHER`, so both dimensions stay bounded. Health probes are not counted. |
| `big10survivor_http_request_duration_seconds{method,route}` | Request latency histogram. |
| `big10survivor_espn_requests_total{target,outcome}` | Outbound ESPN calls (`scoreboard`) by `ok` or `error`, counted where the call is made — one per attempt, retries included. A `200` that is not a usable scoreboard counts as `error`. The label is `target`, not `endpoint`, for the same reason `job` became `task`: the scrape stamps its own `endpoint`. |
| `big10survivor_espn_request_duration_seconds{target}` | ESPN call latency histogram (the request alone; retry backoff is not included). |

Default process and Node.js metrics (`big10survivor_process_*`, `big10survivor_nodejs_*`) are collected too.

Alerts built on these metrics live in the pork3s repo at `kubernetes/apps/default/big10survivor/app/prometheusrule.yaml`.
