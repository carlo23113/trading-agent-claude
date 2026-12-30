# 0008: Two-step sign-in and the stalled-account warning

Status: accepted before Phase 7, 30 December 2026.

## Decisions

**Authenticator-app codes** (RFC 6238), computed with Node's own crypto. Any common app works, nothing is
sent to a third party, and it runs offline. The QR code is drawn in the browser from the same answer.

**Asked for where risk can grow:** signing in, starting entries, reviewing a halt, changing limits and
turning this off. Pausing, halting and closing never need a code.

**A code works once.** The time step of the last accepted code is stored, and that step and older ones are
refused. Attempts for one user take turns, so simultaneous guesses are all counted.

**Five wrong codes lock codes for 15 minutes.** Someone needs the password to get that far. Open sessions
keep working, so the operator can still halt.

**Ten recovery codes,** each used once. They sign in, also during a lock, and turn this off. They do not
start entries. Without phone and codes, `pnpm mfa:reset` on the machine itself turns it off.

**The secret is encrypted** (AES-256-GCM) with a key derived from `SESSION_SECRET` and tied to the user. A
copy of the database alone does not reveal it. Changing `SESSION_SECRET` makes it unreadable; sign-in then
fails, and never skips the code.

**Optional while everything is simulated.** Phase 7 must refuse to start a demo account without it.

**A stall is reported, not changed.** Near a loss limit, the room left can be too little for the smallest
lot. Trading then stops with no halt. The API reports the room, the limit behind it and the refusals since
the last approved proposal, and the dashboard warns. No risk rule changed: halting there, or measuring
drawdown anew, stays the operator's decision.

## Not chosen

- **Passkeys** resist phishing, which codes do not. They need a fixed https address, which does not exist
  yet. Reconsider before any remote access.
- **Text messages or email** need an outside provider and are weaker.
- **A separate encryption key** adds a secret to keep in the same file as the first.
