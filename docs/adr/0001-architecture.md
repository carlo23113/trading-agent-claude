# 0001: Architecture and Phase 0 decisions

Status: accepted for Phase 0, 30 December 2026. The operator has not yet reviewed the deviations.

## Structure

The monorepo follows README section 15. NestJS owns durable state and, later, risk. The Python
analysis service is read-only and has no broker, database or queue settings. The MT5 bridge is the
only component that will ever hold a terminal connection.

## Decisions

**Live trading is absent, not switched off.** Several independent layers refuse it:

| Layer          | Refusal                                                                        |
| -------------- | ------------------------------------------------------------------------------ |
| Build          | `LIVE_EXECUTION_COMPILED` is a constant `false`; the env variable can't set it |
| API and worker | Exit at startup if any live setting is present                                 |
| Analysis       | Exits at startup if any live setting is present                                |
| Contracts      | `mode` has no `LIVE` value in either language                                  |
| Domain         | Real or inconsistent account identities are refused for every operation        |
| PostgreSQL     | The enums have no `LIVE` or `REAL` value                                       |
| Bridge         | Accepts only the configured demo identity; has no write endpoint               |

**Effective mode is derived.** `TRADING_MODE=DEMO` with the simulator resolves to `PAPER`, and
everything the operator sees uses the effective mode.

**Restarting always pauses.** On startup the API moves every `RUNNING` account to `PAUSED` and
increments its stop epoch, so earlier approvals become stale. `HALTED` stays halted.

**JSON Schema is the contract source.** TypeScript types and Pydantic models are generated from it
and CI fails on drift. Rules across fields, such as bid below ask or stop geometry, exist only in
TypeScript for now. Python needs its own before it produces candidates in Phase 2.

**The shared types are an interpretation.** The README lists fields, not exact shapes. Enum values,
nullability and the snapshot's feature layout are choices made here.

## Deviations from the README

| README                       | Here                    | Reason                                                          |
| ---------------------------- | ----------------------- | --------------------------------------------------------------- |
| Nuxt 3                       | Nuxt 4                  | Nuxt 3 reached end of life on 31 July 2026: no security patches |
| Ports 5432 and 6379          | 5442 and 6389           | Avoids clashing with other local databases                      |
| No API port given            | API on 4000             | One had to be chosen                                            |
| `cp .env.example .env`       | `pnpm env:init`         | Also generates the session secret and local owner password      |
| `numeric(24,10)` amounts     | None yet                | No Phase 0 table stores money                                   |
| All tables in section 11     | Five                    | Each table arrives with the phase that uses it                  |
| Idempotency key on mutations | Not on login and logout | Required from the first trading mutation onward                 |

TypeScript 6 and Prisma 7 are used instead of 7 and 8 because `typescript-eslint` does not support
TypeScript 7 and `@prisma/client` has no 8.x release.

## Consequences

- Docker images for the applications are not built yet. Compose runs PostgreSQL and Redis only.
- The API pauses accounts on every start, so running two API replicas would pause each other's
  accounts. Phase 5 must move this to the runner lease.
