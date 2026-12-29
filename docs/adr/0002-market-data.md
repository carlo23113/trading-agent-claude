# 0002: Market data

Status: accepted for Phase 1, 30 December 2026.

## Decisions

**Simulated feed only.** `MARKET_DATA_ADAPTER=MT5` is still refused. The bridge can read a demo
terminal, but nothing in the worker calls it yet.

**Simulated prices are noise.** They are a pure function of seed and time, so any range replays
exactly. They are useless for judging a strategy.

**One place judges data.** `assessMarket` in the domain package decides whether data is fresh. The
worker uses it for snapshots and the API uses it on every request, so a dead worker shows as out of
date instead of as its last good state.

**Missing means expected but absent.** A market calendar for spot gold, aware of New York daylight
saving, separates closed hours from lost data. A higher-timeframe bar with a missing part is left
out, not approximated.

**Stored data is immutable.** A broker correction becomes a new revision. Triggers refuse changes to
bars, instrument versions and snapshots. Quotes that no snapshot uses are deleted after 72 hours.

**Snapshots reference windows.** The first contract listed every bar, which would have stored about
1,200 references every five minutes. It now records each window's range, count and content hash.
`recorded_at` and `revision` allow the exact bars to be found again.

**No snapshot can be `FRESH` yet.** Features and macro data do not exist, so every snapshot lists
them as missing. This blocks any later code from acting on an incomplete input.

**Prisma moved to `packages/db`**, because the API and the worker both need it.

**The bridge treats MT5 times as broker server time.** MetaQuotes documents UTC, but users widely
[report server time](https://www.mql5.com/en/forum/369602). The zone is a required setting, and a
tick that lands in the future is refused. A zone set too far _ahead_ makes ticks look old instead,
which shows as out of date.

## Deviations from the README

| README                               | Here                         | Reason                                       |
| ------------------------------------ | ---------------------------- | -------------------------------------------- |
| BullMQ polling schedule              | A loop in the worker         | One idempotent poller has nothing to queue   |
| WebSocket updates                    | Polling every two seconds    | Enough for one operator; kept in Phase 4     |
| Specs and snapshots keyed by account | Keyed by feed                | Simulated prices belong to no broker account |
| Forming bar shown and labelled       | Closed bars and the bid only | The forming bar is never stored              |

## Limits to resolve before MT5 is enabled

- H4 and D1 bars are assumed to align to UTC. Many brokers align them to server time, which would
  show here as missing bars.
- Holidays are not in the calendar. A holiday shows as missing bars and blocks entries.
- The bridge has only a token on loopback. A remote bridge needs mTLS or a VPN.
- Constants and field names from the MetaTrader5 package have not been checked on a real terminal.
