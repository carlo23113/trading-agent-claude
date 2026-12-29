# Threat model

Through Phase 4 there is no broker connection, no paid or external model and no trading endpoint. This lists what is
mitigated now and what each later phase must add.

| Threat                       | In place now                                                                                              | Still open                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Real-money execution         | Refused by build, startup, contracts, domain, database and bridge                                         | Repeat the negative tests when Phase 7 adds writes             |
| Accidental account switch    | Every bridge read first checks trade mode, login and server; unknown means refuse                         | Never run against a real terminal                              |
| Stolen web session           | HttpOnly, SameSite=Strict cookie; hashed at rest; expiry and revocation                                   | MFA and re-authentication before control endpoints             |
| Cross-site request forgery   | Exact `Origin` match on every mutation                                                                    | None known                                                     |
| Password guessing            | Argon2id, generic errors, rate limit per client address                                                   | Behind the web proxy all clients share one address             |
| Reading another's account    | Ownership is part of the query; foreign accounts return 404                                               | Repeat for each new resource                                   |
| Duplicate or replayed orders | Fake broker proves idempotency and stale-epoch refusal                                                    | Durable journal, nonce and signature in Phases 5 and 7         |
| Stale or forged market data  | Inverted, future, forming, unlisted or wrong-origin data is refused; staleness is judged on every request | A plausible but wrong price; that needs a second source        |
| Wrong or missing news data   | Two sources must be recent, reach a day ahead and agree; any doubt blocks entries in four layers          | Real providers; news nobody scheduled is not detected          |
| Unreviewed strategy change   | Versions are pinned in configuration; changed code under an old version is refused; switches are audited  | Approval by a second person                                    |
| Prompt injection             | Outside text is removed before the model sees it; six fixed tools, none able to act; any misstep is WAIT  | Test with a real model; short codes from a provider still pass |
| Service impersonation        | Services bind to loopback; bridge reads need a token                                                      | mTLS or VPN before any remote bridge                           |
| Dependency compromise        | Lockfiles, three-day age limit, install scripts denied by default, CI audits                              | SBOM                                                           |
| Secrets in logs              | Configuration errors name the variable, never its value                                                   | Log redaction review when credentials exist                    |
| Audit tampering              | A trigger refuses updates and deletes                                                                     | The database owner can bypass it; use a restricted role        |

The local database password in `compose.yaml` is public. Configuration refuses it when `APP_ENV` is
`staging` or `production`.
