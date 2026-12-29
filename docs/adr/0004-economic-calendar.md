# 0004: Economic calendar and news blackout

Status: accepted for Phase 3, 30 December 2026.

## Decisions

**Simulated calendars only.** Dates follow simple rules (employment on the first Friday, and so on) and
are not the real schedule. All figures are random. `CALENDAR_PROVIDER` accepts nothing but `FIXTURE`.

**Every doubt blocks.** `assessMacro` in the domain package is a pure function, used by the worker for
each snapshot and by the API on each request. It blocks new entries when:

- a high-impact US release is within 30 minutes before or after;
- such a release is five minutes overdue, until 30 minutes after it arrives;
- one was announced less than a day ahead;
- either source is older than 15 minutes or covers less than the next day;
- the sources differ about a high-impact release within a day of now;
- the market is unsettled in the two hours after a blackout.

**Two sources must agree.** They are compared on time, units, forecast, previous, actual, cancellation and
whether the release exists. A disputed value is shown as missing. Nothing picks a winner.

**Versions are never overwritten.** Every change is a new row with the time it was first seen. An
assessment uses only versions seen by its own `asOf`, so it can be repeated later. A release that a
source stops listing is recorded as `UNKNOWN`, not deleted.

**A surprise compares the first published figure with the last forecast seen before it.** Forecasts
edited afterwards and later revisions do not change it. It is given in standard deviations only after
eight earlier releases. It carries no direction for gold.

**Local times are converted with the provider's date and zone.** A time that the clocks skip or repeat is
refused.

**The block is enforced four times:** the engine proposes nothing, the worker refuses an answer that does,
a database trigger rejects the row, and Phase 5 must check it again before any order.

**Snapshots can now be `FRESH`** when prices, features and the calendar are all healthy. A blackout does
not make one incomplete, because it is known. Later phases must therefore check `entryBlocks` as well as
the status. This replaces the last decision in ADR 0003.

**`trend_pullback_v1` became 1.0.1** because the engine changed. Its rules did not.

## Deviations from the README

| README                                   | Here                             | Reason                                        |
| ---------------------------------------- | -------------------------------- | --------------------------------------------- |
| Macro code in the Python service         | In the TypeScript domain package | The API and the later risk engine need it too |
| `CalendarProvider` and `ReleaseProvider` | One interface returns both       | The simulated source publishes them together  |
| `MarketContextProvider` (dollar, yields) | Not built; listed as unknown     | No licensed source has been chosen            |
| Alert the operator                       | Audit event and dashboard        | Notifications are Phase 8                     |

## Limits to resolve before a real calendar

- Providers, their licences and their delays have not been chosen or checked.
- Requiring forecasts to match may block too often, since real sources quote different consensus figures.
  A tolerance would need evidence.
- All limits are the README's examples or guesses. None has been tested on real releases.
- News that nobody scheduled is not detected.
