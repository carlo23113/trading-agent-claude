# 0001: trend_pullback_v1 on simulated prices

Written on 30 December 2026, before the registered run. The engine was developed on seed 7. Seed 1 had
not been replayed when this was written.

## Question

Does the replay process work from start to finish, and what does it say about `trend_pullback_v1@1.0.1`?

The prices are random noise shaped like a price, so there is nothing to find. **A pass would be a warning
sign**: luck, or a mistake that lets the replay see the future. A failure is the expected answer.

## Setup

| Item     | Value                                                                      |
| -------- | -------------------------------------------------------------------------- |
| Data     | Simulated, seed 1, 1 December 2025 to 1 December 2026                      |
| Segments | Half TRAIN, a quarter VALIDATION, a quarter TEST, one day left out between |
| Strategy | `trend_pullback_v1@1.0.1`, unchanged since Phase 2. Nothing is tuned       |
| Limits   | The seeded risk policy, version 1                                          |
| Costs    | $3.50 per lot per side, 5 points slippage, the simulated spread            |
| Compared | Not trading, the fixed rule, and the stand-in model                        |

## Pass criteria, on TEST only

1. At least 30 trades.
2. The 95% range of the average result per trade, in units of risk, is entirely above zero.
3. The average is still above zero with every cost doubled and fills 10 seconds later.
4. The drawdown limit never halts the account.

All four are needed. The model is useful only if it meets them and has a higher average than the rule.
Its stand-in uses nearly the same rule, so no difference is expected.

## Rules

- One run counts. Later runs over this TEST period are not independent evidence.
- No limit, parameter or criterion changes after seeing the result. A changed strategy needs a new
  version, a new plan and data nobody has looked at.

## Result, 30 December 2026

**Failed, as expected.** Criterion 2 is not met. `trend_pullback_v1` stays a demonstration strategy.

| TEST criterion                          | Result                                                 | Met |
| --------------------------------------- | ------------------------------------------------------ | --- |
| At least 30 trades                      | 30                                                     | Yes |
| 95% range of the average above zero     | -0.516 to 0.617, average -0.062                        | No  |
| Average above zero with all costs worse | 0.136, but from 6 trades, far too few to mean anything | Yes |
| No drawdown halt                        | None                                                   | Yes |

The stand-in model made the same 30 trades in TEST, so it is not better than the rule.

### Out of sample

| Segment    | Trades | Won | Net result | Average R | 95% range       | Largest drawdown |
| ---------- | ------ | --- | ---------- | --------- | --------------- | ---------------- |
| TRAIN      | 22     | 3   | -$236.80   | -0.538    | -0.885 to 0.060 | 3.00%            |
| VALIDATION | 26     | 4   | -$257.21   | -0.450    | -0.846 to 0.078 | 2.67%            |
| TEST       | 30     | 7   | -$54.26    | -0.062    | -0.516 to 0.617 | 1.90%            |

### Worse costs, on TEST

| Costs             | Trades | Net result | Average R |
| ----------------- | ------ | ---------- | --------- |
| As assumed        | 30     | -$54.26    | -0.062    |
| Double spread     | 9      | $24.38     | 0.157     |
| Double slippage   | 28     | -$22.87    | -0.019    |
| Double commission | 29     | -$48.12    | -0.049    |
| 10 seconds slower | 28     | -$11.41    | -0.009    |
| All of these      | 6      | $8.80      | 0.136     |

Worse costs did not improve the strategy. They made the risk check refuse most trades, and the few left
happened to do better. In a later plan, criterion 3 should also need a minimum number of trades.

### What the run revealed

In TRAIN, losses of almost 3% left less room under the drawdown limit than the smallest lot puts at risk.
221 proposals were refused as `BELOW_MIN_LOT` and trading mostly stopped in January, with no halt. So
TRAIN describes about two months, not six. Paper trading uses the same rules and would do the same. The
report did not say so. A warning was added afterwards.

### Repeat

The same period was run again on the final code, to test that it repeats. It is not new evidence. Between
the runs, the report gained the warning and a version number, its hash stopped depending on key order, and
a first failed call to the analysis service is retried. All trades and figures were identical.

### Record

| Item             | Value                                                              |
| ---------------- | ------------------------------------------------------------------ |
| Data checksum    | `91a46190628c7aa2d81a77fd7c7f66fc2c57e76bd09304e6b7b578840ebf87ca` |
| Trades, SHA-256  | `361b37f1d5bda0fa67eb67b9c32e1e66ff4e3958313b1e1b237c5abd8b9ea8ad` |
| Report, repeated | `4d597ddb4f303010d94b1043c3036a0daf10a3beb97c4a40a8dcdc1c19d73b29` |
