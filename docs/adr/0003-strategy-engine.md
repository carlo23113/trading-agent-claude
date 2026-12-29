# 0003: Strategy engine

Status: accepted for Phase 2, 30 December 2026.

## Decisions

**The analysis service only calculates.** `POST /internal/v1/analyze` receives the bars, quote and
instrument and returns features and proposals. It has no database, clock or network access, so the
same request always gives the same answer. The worker stores the result.

**Look-ahead is an error.** A bar or quote that was not available at `asOf` makes the request fail. It
is not silently dropped, because its presence means the caller has a bug. The shared contract checks
the same rule again on features and evidence.

**A swing is known three bars late.** It needs three lower (or higher) bars on each side, and carries
the time its last confirming bar closed. Of equal extremes, the first counts.

**One strategy, written once for both sides.** `trend_pullback_v1` handles selling by mirroring prices.
A test checks that a mirrored market gives the mirrored proposal.

**A version names one behaviour.** The first registration stores a hash of the engine, feature and
strategy code. If the code changes under the same version, the analysis refuses to propose. Enabling a
strategy means listing `id@version` in `ENABLED_STRATEGIES`, so a new version never starts by itself.

**Disabled is enforced three times:** the engine skips it, the worker refuses an answer that ignores
the switch, and a database trigger rejects the row.

**Every check is recorded**, with a reason when nothing is proposed. The README has no table for this,
so `strategy_evaluations` was added.

**Replay is exact.** `pnpm replay:verify` rebuilds past inputs from stored bars, using only revisions
that existed then, and compares features and proposals exactly. Features use only `+ - * /` on doubles,
which give the same bits on every platform. Prices are rounded to the tick as decimals: stops away from
the entry, targets towards it.

**A failed analysis does not stop market data.** It is retried for 30 seconds. After that the snapshot is
stored without features and nothing is proposed for that bar.

**Snapshots stay `INCOMPLETE`** (superseded by [ADR 0004](0004-economic-calendar.md)) because macro data is missing until Phase 3. Proposals are still recorded
for research, but no later phase may act on one whose snapshot is not `FRESH`.

## Deviations from the README

| README                                    | Here                             | Reason                                        |
| ----------------------------------------- | -------------------------------- | --------------------------------------------- |
| `strategy_candidates.status`              | Left out; expiry gives the state | Rows are immutable; decisions arrive later    |
| pandas and NumPy                          | Plain Python                     | Small windows; easier to keep replay exact    |
| Liquidity, range and cross-asset features | Not built                        | Nothing uses them; add them with their users  |
| Five strategies                           | One; the other four do not exist | The README asks for one simple baseline first |
| `invalidationCode` acted on               | Recorded only                    | There are no positions to manage yet          |

## Not known

Whether the strategy makes money. Its thresholds are guesses, and simulated prices are random. Phase 6
must test it on real history with costs before it is trusted.
