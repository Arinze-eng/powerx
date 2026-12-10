# ESP32 compile access

The server requires an authenticated, unblocked account with effective ESP32
access for ESP32 FQBNs (`esp32:*` and `arduino:esp32:*`). The MCP transport
has no trusted account identity today, so its ESP32 compiler tools fail closed.
Other board families retain their existing behavior.

## Bulk controls

* **Suspend all** denies ESP32 compilation to all existing accounts, including
  paid users and purchases made while suspended. Future signups are unaffected.
  Suspension remains until a later bulk allow or an individual administrator
  action. Repeating it is a no-op.
* **Allow all (30 days)** lifts bulk suspension and supplies a 30-day allowance
  to existing accounts. A longer active entitlement remains usable through its
  original expiry. Repeating an unexpired bulk allow does not extend it.
* A specific user's grant or revoke clears that user's bulk override and then
  applies the pre-existing individual action. Granting an already-active paid
  entitlement restores its remaining time, which can be less than 30 days; it
  does not extend it. A revoke may still revoke an underlying paid row, as it
  did before. Bulk actions never modify those rows.

Both bulk actions apply to the existing accounts visible when their database
statement runs, not accounts created afterward (including a concurrent signup
that commits after the statement snapshot). A persistent default for new users
would require a separate policy and per-user exception model; these controls do
not create one. Admin ESP32 bulk and individual actions are serialized in the
database so their ordering is consistent across application workers.

Paid time continues to run during a suspension; it is not paused or extended.
The override table is initialized by the billing schema initializer and is
separate from `powerx_entitlements`; database credentials need table-creation
permission on first deployment. Bulk changes and their per-user audit records
are committed together. Data already altered by an earlier destructive bulk
operation cannot be reconstructed reliably from the current row alone; review
payment and audit records if such an operation was used before upgrading.

## Browser and running jobs

The downloadable browser compiler bundle remains unavailable: once downloaded,
its tools cannot be revoked. This cannot invalidate copies already downloaded or
signed URLs issued previously. The admin **GitHub Actions** option uses the
separately authorized private builder when configured. For compatibility it is
stored as `browser`; it never enables bundle downloads. Configuration failures
are explicit rather than silently falling back to the local compiler.

Queued jobs check the account and entitlement again before dispatch. ESP32 job
status and artifacts require the submitting account and fresh authorization on
every poll; synchronous results are checked again just before delivery. Running
build processes are not forcibly cancelled on revocation, and a remote job
already dispatched cannot necessarily be recalled. Async jobs check account
blocking and entitlement before execution, but do not retain bearer tokens to
revalidate session expiry while waiting; polling reauthenticates the session.

## JWT configuration and recovery

Set `JWT_SECRET` to a private, high-entropy, unique value before enabling
account-backed ESP32 compilation and administrator controls. If it is unset,
empty, whitespace-only, or exactly `dev-only-insecure-secret`, ESP32 compile
requests, ESP32 grant/revoke controls (including generic entitlement routes),
and local announcement post/retract return HTTP 503 instead of trusting the
public development signing key. ESP32 payment requery is also blocked before
applying a verified plan transaction. Provider-signed payment webhooks remain
independent. Non-ESP32 compilation, the public announcement feed, and unrelated
entitlements are unchanged.

A separately registered non-JWT compile identity hook can still authorize
opaque credentials in this state; JWT-shaped bearer and cookie credentials
cannot use that exemption. A trusted overlay must itself authenticate its own
opaque credentials. Internal compile calls without an overlay identity fail
closed. Configure a private secret to restore account-backed behavior; changing
it invalidates existing JWT sessions. This is a targeted guard, not a global
replacement of the legacy development fallback for other account features.
