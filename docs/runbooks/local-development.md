# Local development

Needs Node 24.15 or later, Corepack, Docker and [uv](https://docs.astral.sh/uv/). uv installs
Python 3.12 itself.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm env:init                    # creates .env, or adds settings it lacks
docker compose up -d --wait
pnpm db:migrate:deploy
pnpm db:seed:fixtures            # local owner and a paused simulated account
pnpm dev                         # dashboard on http://localhost:3000
```

| Command                               | Purpose                                                |
| ------------------------------------- | ------------------------------------------------------ |
| `pnpm lint`, `typecheck`, `test`      | Fast checks; no services needed                        |
| `pnpm build && pnpm test:integration` | API against PostgreSQL and Redis                       |
| `pnpm test:e2e`                       | Browser tests; first run `playwright install chromium` |
| `pnpm contracts:generate`             | After changing a JSON schema or an API route           |
| `pnpm replay:verify`                  | Repeats stored analyses and compares them exactly      |
| `pnpm db:migrate:dev`                 | Create a migration after changing `schema.prisma`      |

Integration and browser tests use their own databases, `xauusd_test`,
`xauusd_worker_test` and `xauusd_e2e_test`. All of them are emptied, and any database whose name does
not end in `_test` is refused.

Sign in with `SEED_OWNER_EMAIL` and `SEED_OWNER_PASSWORD` from `.env`. After pulling a new version,
run `pnpm env:init` and `pnpm db:migrate:deploy` again.

## Two-step sign-in

Turn it on under **Account** in the dashboard with any authenticator app. It is optional while everything
is simulated, and will be required for a demo account.

- **When a code is asked for:** signing in, starting entries, reviewing a halt, changing limits. Never for
  pausing or halting.
- **"That code was already used":** wait up to 30 seconds for the next one.
- **Codes are always wrong:** the clock of the phone or this machine is off. Set both to automatic.
- **Lost phone:** sign in with a recovery code, then turn it off and on again with the new phone.
- **Lost phone and codes, or `SESSION_SECRET` changed:** run `pnpm mfa:reset <email>` on this machine. It
  turns two-step sign-in off and ends all sessions.

## Market data

The worker stores a synthetic feed: a quote every second, and bars and one snapshot after every M5
close. The first start loads 75 days of history. `SIMULATOR_SEED` picks the price series; another
seed is stored as a separate feed.

| Dashboard status | Meaning                                                          |
| ---------------- | ---------------------------------------------------------------- |
| Up to date       | Recent quote, no bars missing                                    |
| Market closed    | Weekend or the daily break at 17:00 New York time                |
| Out of date      | Quote too old, feed failing or newest bar late. Check the worker |
| Bars missing     | A gap in history. Restarting the worker re-reads all of it       |
| No data          | Nothing stored yet                                               |
| Unknown          | The API is not answering                                         |

## Strategies

After every M5 close the worker asks the analysis service for features and proposals, and stores the
answer with the snapshot. **Proposals** in the dashboard lists them.

- **Turn a strategy on or off:** edit `ENABLED_STRATEGIES` in `.env` and restart. Entries are
  `id@version`; blank turns everything off. Each change is written to the audit log.
- **Change a strategy or feature:** raise its version (and `FEATURE_VERSION` if values change), then
  update `ENABLED_STRATEGIES`. Editing code under a registered version stops it from proposing, with
  the reason `CODE_CHANGED`.
- **Check past results:** `pnpm replay:verify` repeats the newest 100 analyses from stored bars and
  fails if any differ. It needs the analysis service running and writes nothing.

## Decisions

Every snapshot gets one decision: pick one proposal, or wait. **Decisions** in the dashboard lists them
with the reason. The model is a fixed rule standing in for a real one. It is free, works offline and has
no judgement. A selection becomes a simulated order only if entries are running and the risk check
passes.

- **No model is asked** when there is no valid proposal, data is incomplete or news blocks entries.
- **Any failure becomes a wait.** The reason is shown in red. A failed run is never repeated.
- **Limits** are `LLM_TIMEOUT_MS`, `LLM_MAX_TOOL_CALLS` and `LLM_MAX_TOKENS` in `.env`.
- `LLM_PROVIDER` accepts only `MOCK`. `LLM_MODEL` and `OPENAI_API_KEY` are placeholders and unused.

## Paper trading

The worker trades pretend money against simulated prices. Entries are paused after every start, and
nothing resumes by itself. Use **Trading** in the dashboard.

| Control             | Effect                                                                    |
| ------------------- | ------------------------------------------------------------------------- |
| Start entries       | Needs your password and no blockers                                       |
| Pause entries       | No new entries. Open positions keep their stop and target                 |
| Halt                | As pause, but needs a review with a password and a note before restarting |
| Close all positions | Pauses, then closes at the market price once a fresh price exists         |

- **Entries stop by themselves** when a loss limit is reached, an order's result is unclear, a position
  lacks its stop or target, the broker's records differ from ours, or the worker or API restarts.
- **"Losses leave too little room to trade":** no limit is reached, but even the smallest size would risk more
  than is left. After a drawdown this does not end by itself. Stop here, or halt and review.
- **Limits** are stored as versions. A new version is added through `POST /accounts/:id/risk-policies`
  while entries are stopped. There is no form for it yet.
- **Costs** are the `SIMULATOR_*` settings in `.env`. They are assumptions, not a broker's terms. The
  starting balance is used only when the account is first created.
- **Order "Unclear, being checked":** leave it. The worker looks the order up and never sends it twice.

## Backtests

**Backtests** in the dashboard replays a past period with your current strategies, costs and limits. It
never touches an account. Each M5 bar takes about 10 to 20 ms, so a month takes a few minutes and a year
about half an hour. The worker runs it in a separate process, and restarting the worker ends it.

`pnpm backtest --from 2026-06-01 --to 2026-12-01 --out folder` does the same without the database, using
the example limits. `--to` is not included in the period. The analysis service must be running.

- **Reading a result:** look at TEST, and at the number of trades first. Below 30 it says very little.
- **Same settings, same report.** The report hash must match when a run is repeated.
- **Write the plan first.** Put the question and pass criteria in `docs/research/` before running.
- **A failed run is kept** with its reason and is never restarted by itself.

## Economic calendar

The worker reads two simulated calendars every minute. Their dates and figures are invented. New
entries are blocked around high-impact US releases and whenever the calendar cannot be trusted.
**Calendar** in the dashboard shows the releases, their history and the current state.

| Reason                                       | What to do                                                      |
| -------------------------------------------- | --------------------------------------------------------------- |
| A high-impact US release is close            | Wait; the end time is shown                                     |
| A high-impact release has not arrived        | Wait for it. The block ends by itself three days after the date |
| The market has not settled after a release   | Wait; at most two hours after the blackout                      |
| Calendar sources disagree                    | Open **Calendar** and look for "Sources differ"                 |
| Announced at short notice                    | Wait until the event has passed                                 |
| Calendar not read, not updated, or too short | Check the worker's log for `Economic calendar failed`           |

The limits are the `CALENDAR_*` and `NEWS_*` settings in `.env`. There is no override switch.

If a port is taken, change `POSTGRES_PORT` or `REDIS_PORT` in `.env`, and the matching URL.
