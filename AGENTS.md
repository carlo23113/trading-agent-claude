# Agent guardrails

`README.md` is the specification. These rules are the short version and always apply.

## Never

- Build a path that lets a model submit, modify or close a broker order.
- Enable live mode, add a bypass for it, or connect to, log in to or trade a real account.
- Write an `order_send` integration before Phase 7, and then only for a verified demo account.
- Fake an integration result. Label data `SIMULATED`, `DEMO_BROKER`, `LIVE_BROKER` or `UNAVAILABLE`.
- Commit secrets. `.env` is ignored; `.env.example` holds placeholders only.
- Default, coerce or skip a missing safety setting. Missing means refuse to start.
- Retry an order whose outcome is `UNKNOWN`. Reconcile it.

## Always

- Work one phase at a time. Finish its gate and report before starting the next.
- Use decimal strings for money, price and volume, and UTC instants ending in `Z`.
- Use data only when `availableAt <= asOf`.
- Keep `packages/trading-domain` and `packages/contracts` pure: no framework, storage or network.
- Change a contract in `packages/contracts/schemas`, then run `pnpm contracts:generate`.
- Assert zero broker writes in every test of a refused, stale or paused entry.
- Record a decision that departs from the README in `docs/adr/`.
- Leave the three-day dependency age limit in place and choose an older release instead. The only
  exception is a security fix: exclude that exact version and say why beside it.

## Checks

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm contracts:check`, `pnpm test:integration`,
`pnpm test:e2e`. The last two need `docker compose up -d --wait`.
