# Threat model

Through Phase 6 there is no broker connection and no paid or external model. Orders exist only inside a
simulator, and no endpoint accepts one. This lists what is mitigated now and what each later phase must
add.

| Threat                       | In place now                                                                                                                                                       | Still open                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Real-money execution         | Refused by build, startup, contracts, domain, database and bridge                                                                                                  | Repeat the negative tests when Phase 7 adds writes             |
| Accidental account switch    | Every bridge read first checks trade mode, login and server; unknown means refuse                                                                                  | Never run against a real terminal                              |
| Stolen web session           | HttpOnly, SameSite=Strict cookie; hashed at rest; starting, reviewing and changing limits need the password again, and a single-use code if two-step sign-in is on | Phase 7 must require two-step sign-in; codes can be phished    |
| Guessed or stolen codes      | Single use; five wrong codes lock for 15 minutes; secrets encrypted and recovery codes hashed at rest                                                              | Someone holding both `.env` and the database                   |
| Cross-site request forgery   | Exact `Origin` match on every mutation                                                                                                                             | None known                                                     |
| Password guessing            | Argon2id, generic errors, rate limit per client address                                                                                                            | Behind the web proxy all clients share one address             |
| Reading another's account    | Ownership is part of the query; foreign accounts return 404                                                                                                        | Repeat for each new resource                                   |
| Duplicate or replayed orders | Orders are stored before sending and sent once; unclear results are looked up; the database allows one open position                                               | Nonce and signature on bridge writes in Phase 7                |
| Stale or forged market data  | Inverted, future, forming, unlisted or wrong-origin data is refused; staleness is judged on every request                                                          | A plausible but wrong price; that needs a second source        |
| Wrong or missing news data   | Two sources must be recent, reach a day ahead and agree; any doubt blocks entries in four layers                                                                   | Real providers; news nobody scheduled is not detected          |
| Trading after a stop         | Each stop changes a counter that every entry must match, checked under lock by the worker and the database                                                         | A real broker may fill an order already sent                   |
| Excess risk                  | Limits have fixed ceilings; size is computed by code, never by a model; loss limits stop entries                                                                   | A price gap can lose more than planned                         |
| Misleading backtest          | Same code as paper trading; later data cannot change earlier trades; finished runs cannot be altered                                                               | Real price history; the number of ideas tried is not tracked   |
| Unreviewed strategy change   | Versions are pinned in configuration; changed code under an old version is refused; switches are audited                                                           | Approval by a second person                                    |
| Prompt injection             | Outside text is removed before the model sees it; six fixed tools, none able to act; any misstep is WAIT                                                           | Test with a real model; short codes from a provider still pass |
| Service impersonation        | Services bind to loopback; bridge reads need a token                                                                                                               | mTLS or VPN before any remote bridge                           |
| Dependency compromise        | Lockfiles, three-day age limit, install scripts denied by default, CI audits                                                                                       | SBOM                                                           |
| Secrets in logs              | Configuration errors name the variable, never its value                                                                                                            | Log redaction review when credentials exist                    |
| Audit tampering              | A trigger refuses updates and deletes                                                                                                                              | The database owner can bypass it; use a restricted role        |

The local database password in `compose.yaml` is public. Configuration refuses it when `APP_ENV` is
`staging` or `production`.
