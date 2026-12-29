# Threat model

Phase 0 has no broker connection, no model calls and no trading endpoint. This lists what is
mitigated now and what each later phase must add.

| Threat                       | In place now                                                                 | Still open                                              |
| ---------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------- |
| Real-money execution         | Refused by build, startup, contracts, domain, database and bridge            | Repeat the negative tests when Phase 7 adds writes      |
| Accidental account switch    | Bridge guard checks trade mode, login and server; unknown means refuse       | Not yet called against a real terminal                  |
| Stolen web session           | HttpOnly, SameSite=Strict cookie; hashed at rest; expiry and revocation      | MFA and re-authentication before control endpoints      |
| Cross-site request forgery   | Exact `Origin` match on every mutation                                       | None known                                              |
| Password guessing            | Argon2id, generic errors, rate limit per client address                      | Behind the web proxy all clients share one address      |
| Reading another's account    | Ownership is part of the query; foreign accounts return 404                  | Repeat for each new resource                            |
| Duplicate or replayed orders | Fake broker proves idempotency and stale-epoch refusal                       | Durable journal, nonce and signature in Phases 5 and 7  |
| Stale or forged market data  | Contracts reject inverted quotes and look-ahead references                   | Freshness limits in Phase 1                             |
| Prompt injection             | No model is connected                                                        | Phase 4                                                 |
| Service impersonation        | Services bind to loopback                                                    | mTLS or VPN before any remote bridge                    |
| Dependency compromise        | Lockfiles, three-day age limit, install scripts denied by default, CI audits | SBOM                                                    |
| Secrets in logs              | Configuration errors name the variable, never its value                      | Log redaction review when credentials exist             |
| Audit tampering              | A trigger refuses updates and deletes                                        | The database owner can bypass it; use a restricted role |

The local database password in `compose.yaml` is public. Configuration refuses it when `APP_ENV` is
`staging` or `production`.
