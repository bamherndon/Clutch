# heartland-webhooks-dispatcher — design record

What this module owns, and what it deliberately does not. The pipeline it sits
in is documented once, in core:
[02 — Webhook pipeline](../../heartland-webhooks-core/design/02-webhook-pipeline.md#dispatcher).

## What it owns

- **Reading the queue.** The SQS entrypoint, batching, and the decision of what
  SQS is told about each message.
- **Envelope validation as a trust boundary.** The message came from our own
  receiver, but a dispatcher can be handed a message from a *newer* receiver
  across an independent deploy, which is what `schemaVersion` is for.
- **The poison-message rule.** Deciding that something will never parse, and
  therefore must not be retried, is this package's judgment.
- **Tenant attribution from the envelope.** Which tenant a message belongs to,
  read from `tenantId` rather than from a URL.
- **Running `supports()`** against the authoritative record, and treating a
  refusal as an ack rather than a failure.
- **Turning a handler's behaviour into an SQS outcome.** A throw becomes a
  failed message; a returned `ok: false` does not.
- **The log line about a handled record**, including the 8 KB bound on
  `details` ([ADR-0010](../../heartland-webhooks-core/design/adr/0010-bound-outcome-details.md),
  as amended — the cap applies to logs now, because there is no response).

## What it deliberately does not own

- **Business logic.** Handlers are injected. This package never grows a
  `switch` on a store, a department, or a sku.
- **Tenancy, the Heartland client, logging, parsing, and the queue contract.**
  All of that is core's, imported through its published entrypoint. A second
  copy of the envelope validator here would drift from the one that produces
  the messages.
- **The queue, the DLQs, the visibility timeout, `maxReceiveCount`, batch size,
  and concurrency.** Infrastructure, and the two SQS footguns worth getting
  right — visibility timeout above the handler's timeout, and batch size one
  until partial batch responses are enabled — live with the deployment.
- **Writing to AWS.** No SDK, by the same decision core made
  ([ADR-0004](../../heartland-webhooks-core/design/adr/0004-zero-runtime-dependencies.md)):
  the one thing this package needs to write — a quarantined poison message —
  arrives as an injected function.
- **Idempotency and deduplication.** The handler's, by decision rather than
  omission ([ADR-0008](../../design/adr/0008-handlers-own-state-idempotency-recovery.md)).
  A dispatcher that remembered `idempotencyKey`s would be the shared datastore
  that ADR rejected.
- **Retries.** Also the handler's. This package converts exhaustion into a
  failed message; it does not decide how patient a handler should be.

## Decisions worth knowing about

**Failure is a failed message, except when it is poison.** Everything the
dispatcher cannot fix — an unknown tenant, a token that will not load, a
handler that threw — is expressed by failing the message, so SQS redelivery and
`maxReceiveCount` carry it to the handler DLQ. The exception is a message that
will never parse: redelivering that only delays the diagnosis, so it is acked
and quarantined on the first attempt. Which means the dispatcher needs somewhere
to put it, and the only alternatives to an injected sink are losing it quietly
or retrying something that cannot succeed.

**`reportBatchItemFailures` defaults to off.** Returning per-message failures is
strictly better, but only when the event source mapping asks for them; when it
does not, a normal return deletes the failures too. Defaulting to a throw means
the unsafe combination cannot happen silently, at the cost of redelivering
successes in a mixed batch — which is safe precisely because handlers must be
idempotent.

**Handlers are keyed by event type.** `handlers.sales_transaction_completed`
rather than `transactionHandler`, so routing is a lookup and a third event type
adds a key rather than an option and a condition.

**ADR-0009 is not implemented here yet.** Handlers still receive core's
`TenantContext`, which is the Heartland context. When a handler declares the
connectors it needs and the dispatcher composes exactly that, this is the
package that will do the composing.
