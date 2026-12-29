# Local development

Needs Node 24.15 or later, Corepack, Docker and [uv](https://docs.astral.sh/uv/). uv installs
Python 3.12 itself.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm env:init                    # writes .env with random local secrets; never overwrites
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

If a port is taken, change `POSTGRES_PORT` or `REDIS_PORT` in `.env`, and the matching URL.
