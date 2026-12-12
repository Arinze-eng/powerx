# Recoverable browser completions

The authenticated `/api/assistant/browser-completions` interface is separate
from the existing `/api/assistant/complete` endpoint. The direct endpoint's
request and response API and existing rate limits are unchanged; the new
cluster/per-user browser-completion admission cap is **not** imposed on it.

Each accepted request ID is a permanent owner-scoped tombstone. The browser
completion worker has one dedicated PostgreSQL session connection, separate
from the small auth/billing pool, holding an advisory session lock keyed to
the owner and request ID until its final status write. Admission and expiry
use bounded database waits; expiry uses nonblocking transaction locks on the
same keys and cannot release capacity while that worker session is active. A
late-scheduled worker must acquire the key and atomically claim an unexpired
pending row before it may charge or call the provider. Lock hash collisions
can conservatively delay expiry but cannot admit an extra worker. Deployment
must connect to PostgreSQL directly or through a **session-pooling** proxy;
transaction/statement pooling does not preserve session advisory locks.

The worker cancels local work if the dedicated session is lost. Execution-mode
lookup and cancellation cleanup are time-bounded; work that ignores cancellation
may outlive the lock, with its outcome unknown. PostgreSQL
session locks cannot retract a model request already sent to an external
provider, and cannot fence a process disconnected from PostgreSQL during a
network partition until the application observes that disconnect. Monitoring
and prompt cancellation reduce this exposure but cannot provide exactly-once
remote execution or strictly bound external calls under all partitions.

After a known charge, provider errors and cancellation start the same bounded
wait for an independently tracked refund task. If the caller is cancelled or
the wait expires, reconciliation continues in memory. Failed attempts are
retried up to three times, using the billing ledger's transactional,
user-row-locked idempotency check. A stuck database operation can remain pending.
A process crash or shutdown, exhausted retries, database loss, or cancellation
while charging can leave a charge or refund uncertain; there is no durable
refund recovery queue. Operators may need to reconcile the credit ledger
manually; pending and exhausted refunds are logged with user and charge IDs. Unknown/crashed/expired outcomes are terminal tombstones and
are **never** automatically redispatched; a user-initiated new request ID is a
new chargeable call. Known, explicitly allowlisted safe failures (including
no credits) remain visible without exposing arbitrary upstream error text.
