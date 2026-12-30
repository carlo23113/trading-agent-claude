# 0007: Historical replay

Status: accepted for Phase 6, 30 December 2026.

## Decisions

**One set of rules.** Replay calls the same analysis service, decision checks, risk check, ledger and
paper broker as paper trading. A test runs the live worker and the replay over the same hour and
requires identical questions to the strategies.

**The future cannot leak.** Every bar, quote and calendar version carries the time it became known. A test
alters all later prices and requires every earlier decision, trade and balance to stay the same.

**Look once, trade many times.** One slow pass asks the strategies and the model about every bar. Each
cost scenario then trades on those answers.

**Datasets are rebuilt, not stored.** Simulated history is a function of its seed. The manifest describes
it and a checksum of the data proves a rebuild is the same.

**Reports repeat exactly.** Equal configurations give equal report hashes. The configuration holds every
setting that matters. A slow or failing model can still change a report, because its silence is a WAIT.

**Doubt costs money.** If a bar reaches both stop and target, the stop counts. In the bar of the entry, only
the stop counts. Price gaps fill beyond the stop.

**Three segments in time order,** half, a quarter and a quarter, a day apart, each from a fresh account.
Nothing is tuned. The page says when a test period has been used before.

**A failure ends the run.** If the analysis stops answering, no partial report is written.

**Backtests are kept apart.** They have their own tables, no link to an account, and cannot be changed or
deleted once finished.

## Deviations from the README

| README                          | Here                                      | Reason                                                  |
| ------------------------------- | ----------------------------------------- | ------------------------------------------------------- |
| Simulator in Python             | TypeScript                                | The authoritative risk check and paper broker are there |
| Broker ticks                    | M5 bars and three quotes after each close | No real ticks exist here                                |
| Import of broker history        | Not built                                 | No source or licence chosen                             |
| Cached model answers            | Not built                                 | Needed only for a model that costs money or varies      |
| Financing                       | Not charged; nights held are reported     | No broker terms exist to copy                           |
| Partial fills in replay         | Not modelled                              | Covered by the paper broker's own tests                 |
| Walk-forward folds              | Three segments and a monthly split        | Nothing is fitted, so there is nothing to refit         |
| Latency and slippage statistics | Fixed assumptions and doubled-cost runs   | Real ones need a broker                                 |
| Job queue in BullMQ             | A database row, one run per owner         | Survives restarts without a second store                |

## Known limits

- Stressed spreads apply when trading, not to what the strategy sees. Most of their effect is refused
  trades, so compare the number of trades as well as the result.
- Equity is marked at bar closes. A drawdown inside a bar is not seen unless the position closes.
- The 95% range resamples the trades that happened. It does not cover a changed market.
