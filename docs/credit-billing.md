# AI credits and Flutterwave payments

## What the code does

- The shared Postgres `users` table gets a `credits` balance, with changes recorded in `credit_ledger`.
- Every authenticated AI assistant completion reserves one credit atomically. A failed upstream model call is refunded. Compilation, simulation, and other non-AI requests are not billed.
- The four fixed NGN packs are 100/₦140, 300/₦400, 1,000/₦1,200, and 7,000/₦8,100.
- Flutterwave webhook events are checked against `FLW_SECRET_HASH`. The backend then verifies the transaction with Flutterwave using `FLW_SECRET_KEY`. Only a successful NGN transaction for an exact pack amount is considered. The verified payer email must match an account email to credit automatically.
- Transaction IDs and credit-ledger references are unique, so webhook retries cannot apply a purchase twice. Verified payments with no matching account email are recorded as `unmatched` and shown to admins; they do not receive credits automatically.
- Admins with the existing `role=admin` account can inspect payments and grant credits from the `/admin` user panel. Admin grants are audited in `credit_ledger`.

## Server configuration

Set these as backend deployment environment variables, not in frontend code or committed files:

```text
AUTH_DATABASE_URL=<the rotated shared Postgres URL>
FLW_SECRET_KEY=<Flutterwave secret key>
FLW_SECRET_HASH=<the webhook secret hash configured in Flutterwave>
FLW_PAYMENT_URL=https://flutterwave.com/pay/b85wn6lbkvbh
```

The `credits` column and the two billing tables are created lazily by the backend after account authentication succeeds. The migration is additive; it does not alter or copy the existing `credit_checks`, `unlimited`, or `subscription_until` fields. If the production database already has a `credits` column, the migration leaves its current values intact.

## Flutterwave dashboard

Configure the payment-link webhook URL as:

```text
https://<your-backend-host>/api/payments/flutterwave/webhook
```

Set its secret hash to the same value as `FLW_SECRET_HASH`, enable `charge.completed` events and retries, and ensure successful payers enter the exact email used by their app account. The static payment link does not carry an app user ID or purchase reference, so automatic attribution is by verified payer email plus exact pack amount. The dashboard should keep the supplied link's amounts aligned with the four fixed packs.

After deployment, test with a Flutterwave test transaction and verify that the webhook creates one payment record, adds one pack to the matching account, and does not add credits again when the event is resent. Do not run production tests against live payment methods without an intentional payment test.

## Official Flutterwave references

- [Transaction verification](https://developer.flutterwave.com/docs/transaction-verification) — verify transaction status, reference, currency, and expected payment amount before granting value.
- [Webhooks](https://developer.flutterwave.com/docs/webhooks) — validate the `verif-hash` header, acknowledge accepted events with HTTP 200, and use webhook retries for failures.
- [Hosted checkout](https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard) — Flutterwave-hosted checkout and return/webhook confirmation flow.
