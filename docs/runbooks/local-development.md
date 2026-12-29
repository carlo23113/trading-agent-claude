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
| `pnpm db:migrate:dev`                 | Create a migration after changing `schema.prisma`      |

Integration and browser tests use their own databases, `xauusd_test` and `xauusd_e2e_test`. The
integration tests truncate tables and refuse any database whose name does not end in `_test`.

Sign in with `SEED_OWNER_EMAIL` and `SEED_OWNER_PASSWORD` from `.env`. After pulling a new version,
run `pnpm env:init` and `pnpm db:migrate:deploy` again.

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

If a port is taken, change `POSTGRES_PORT` or `REDIS_PORT` in `.env`, and the matching URL.
