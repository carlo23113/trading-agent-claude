# 0006: Risk and paper trading

Status: accepted for Phase 5, 30 December 2026.

## Decisions

**Orders exist only inside a simulator.** The database refuses an order on any account that is not an
enabled, simulated paper account. No code can send one to a broker, and no endpoint accepts one.

**The risk check is plain code with the last word.** It uses current prices, news state, account and
limits, not those the model saw. It sizes the trade so that a stop at the planned price plus assumed
costs stays within the budget, and rounds against us. A gap past the stop can still lose more.

**An approval is checked twice.** It reserves the risk and stores the order in one transaction. Just before
sending, run state, epoch, limits, expiry and market conditions are read again under lock.

**Every stop raises an epoch.** An approval made under an older epoch cannot be sent, even if entries have
been started again since.

**An order is sent once.** It is marked as sent before the broker is called. If no clear answer comes, it is
`UNKNOWN`: entries pause and the worker looks it up. It is never sent again.

**One worker trades, by lease.** The lease lasts 15 seconds. A new holder pauses the account first.

**Protection outlives permission.** Pausing or halting stops entries only. Stops, targets, repairs and
closing continue.

**The simulator is pessimistic.** Stops fill at the worse of stop and market, targets never fill better, and
a bar that reaches both counts as a stop. Quote sizes and queueing are not modelled.

**Limits have fixed ceilings** that no stored policy can exceed. The seeded values are the README's
examples, not advice.

## Deviations from the README

| README                               | Here                                         | Reason                                          |
| ------------------------------------ | -------------------------------------------- | ----------------------------------------------- |
| Separate outbox table                | The order row is the outbox                  | One row cannot disagree with itself             |
| `execution_attempts`                 | `intent_events`                              | Each order has one attempt                      |
| `trade_journal`                      | The position row, with links to its decision | Notes and reviews come with later phases        |
| Account snapshots                    | Stored with each risk check                  | They matter where they were used                |
| Several positions                    | One                                          | The README's own starting limit                 |
| Idempotency keys on controls         | None                                         | Each control sets a state; repeating it is safe |
| MFA or signing in again for controls | Password again                               | Simulated money only. MFA: ADR 0008             |
| BullMQ and WebSockets                | A polling worker and dashboard               | One worker and one user do not need them yet    |
| Breakeven and trailing stops         | Not built                                    | Phase 8                                         |
| Overnight financing                  | Not modelled                                 | No broker terms exist to copy                   |

## Known limits

- If the worker was down, it replays the missed bars. The partial bars at each end of the gap are not
  checked for a stop or target.
- The strategy, prices and costs are all assumptions, so paper results are not evidence of an edge.
- The seeded minimum reward to risk of 2.0 is measured after costs. The strategy aims for 2.0
  to 2.5 before costs, so proposals near the low end will be refused.
