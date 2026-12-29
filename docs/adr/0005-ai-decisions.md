# 0005: AI decisions

Status: accepted for Phase 4, 30 December 2026.

## Decisions

**Only a fake model.** `MockModel` is a fixed rule: take the first proposal unless something argues
against it. `LLM_PROVIDER` accepts nothing else, and no code contacts a provider. It proves the process,
not the quality of any choice.

**The model can read one frozen request and hand in one decision.** It has six tools. None is given a
database, a network, a file or a broker, so there is nothing to misuse. An unknown tool ends the run.

**Rules come first.** The worker asks no model when data is incomplete, news blocks entries or no valid
proposal exists. It records WAIT with the reason.

**Every failure is WAIT.** That covers timeouts, refusals, invalid output, unknown proposals or evidence,
excess tool calls or tokens, and an unreachable service. Nothing is repaired or retried.

**One run per snapshot.** The worker claims the snapshot before asking. After a crash the run is closed as
`INTERRUPTED`, because asking again could cost money twice and give a different answer.

**Time is limited by the proposal.** The model gets the configured limit or the time the proposal remains
valid, whichever is shorter. An answer that arrives after expiry is discarded.

**Text from outside does not reach the model.** Any value that is not a plain code, number or time is
replaced with `[text removed]`. This is stricter than asking the model to ignore instructions.

**A selection is checked three times:** in the analysis service, in the worker and by a database trigger,
which requires a successful run, complete data, no blackout and an unexpired proposal. Phase 5 must
check again before any order.

**The journal keeps hashes of tool traffic, not contents,** and no prompts or reasoning. The inputs can be
rebuilt from the snapshot. Finished runs, tool calls and decisions cannot be changed.

## Deviations from the README

| README                              | Here                                 | Reason                                                |
| ----------------------------------- | ------------------------------------ | ----------------------------------------------------- |
| `cost_estimate`                     | Not stored; token counts are         | No priced provider exists                             |
| `validation_status`                 | `status` and `error_code` on the run | The same fact in one place                            |
| `safe_metadata_json` for tool calls | Whether the call was accepted        | Nothing else is needed yet                            |
| Exposure and strategy statistics    | Tools answer `UNAVAILABLE`           | The ledger is Phase 5, evaluation is Phase 6          |
| Optional paid API                   | Settings reserved, refused if chosen | Needs the operator's approval, a key and a cost limit |

## Before using a real model

- Choose a provider and model; check its price, data terms and structured output support.
- Add a daily spending limit. Token limits are per run and are checked only after each reply.
- Run the hostile cases in `test_decision.py` against it. A fake model cannot show how a real one behaves.
- Compare its choices with this fixed rule in Phase 6. If it is not better, it is not needed.
