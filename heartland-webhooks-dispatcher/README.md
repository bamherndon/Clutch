# heartland-webhooks-dispatcher

The queue side of the Heartland webhook pipeline. The receiver
([`heartland-webhooks-core`](../heartland-webhooks-core/README.md)) turns a webhook into a
validated record on a queue and answers Heartland in milliseconds; this package reads that
queue and runs the handler that cares.

It is a separate package because it is a separate Lambda, with its own timeout, memory, and
concurrency — the receiver has to be fast, a handler has to be allowed to be slow
([ADR-0007](../design/adr/0007-asynchronous-processing-with-dlqs.md)).

It contains **no business logic** (handlers are injected, exactly as in core) and **no AWS
SDK** (the one thing it writes goes through an injected function).

**[Design review: structure, public interface, and flow](design/00-design-review.md)**
— the public interface, class diagram, and per-message sequence diagram that a reviewer can
read instead of the code.

## Wiring one up

```ts
import { createDispatcherLambda } from 'heartland-webhooks-dispatcher';

export const handler = createDispatcherLambda({
  handlers: {
    sales_transaction_completed: new InventoryCheckHandler({ groupMe }),
  },
  tenants: [
    {
      tenantId: 'bamherndon',
      baseUrl: 'https://bamherndon.retail.heartland.us',
      getToken: () => loadToken('bamherndon'),
    },
    {
      tenantId: 'bamreston',
      baseUrl: 'https://bamreston.retail.heartland.us',
      getToken: () => loadToken('bamreston'),
    },
  ],
  quarantine: sendToDeadLetterQueue,
});
```

`handlers` is keyed by event type, so routing a message is a lookup rather than a branch and
a third event type adds a key instead of an option. There is no `resolveTenant`: the tenant
comes from `tenantId` in the queue message, not from a URL — there is no request here. Both
a missing handler set and an empty tenant list throw at cold start, where a wiring mistake
is cheapest to find.

Handlers are written against core's `TransactionHandler` / `ItemHandler` and are documented
there — see
[core's design/05 — Extending](../heartland-webhooks-core/design/05-extending.md#1-write-a-handler).
Two of its rules are load-bearing here: a handler must be **idempotent**, and it **owns its
retries**.

## What happens to a message

```
validate envelope → build tenant context → supports() → invoke handler
```

| Outcome | What SQS is told | Why |
| --- | --- | --- |
| Handler ran | delete | done, whether it reported `ok: true` or `ok: false` |
| `supports()` said no | delete | not a failure; nothing wanted it |
| No handler for the event type | delete, with a warning | a deployment problem redelivery cannot fix |
| Envelope will never parse | delete, after quarantining | poison: it reads the same on the tenth attempt |
| Tenant context failed | **fail** | unknown tenant, or a token that would not load |
| Handler threw | **fail** | its retries are exhausted; let it reach the DLQ |

**Failure is expressed by failing the message.** The handler retries its own work; when it
gives up it throws, and the message is left to SQS redelivery until `maxReceiveCount` moves
it to the handler DLQ by redrive policy. Note the asymmetry with the receiver, which writes
to the core DLQ *explicitly* because it is not consuming a queue and has no redrive policy
to lean on.

**A poison message is the exception.** A body that is not JSON, an unknown `schemaVersion`,
a missing field, a `record` that is not an object — none of those will parse on a later
delivery, so retrying them only burns invocations and delays the diagnosis. They are acked
and handed to the `quarantine` sink on the first attempt. The sink is optional, and without
one a poison message is logged at `error` and deleted; that is data loss, which is why a
deployment that cares supplies a sink. If the sink itself throws, the message is failed
instead — a pointless redelivery beats a silent drop.

### Batch failures

`reportBatchItemFailures` defaults to **false**, in which case any failure throws and the
whole batch is redelivered. Set it to `true` only when the event source mapping sets
`functionResponseTypes: ['ReportBatchItemFailures']`; without that, SQS reads a normal
return as "the whole batch succeeded" and would delete the failures too. At the batch size
of one this design assumes, the two behave identically.

Records in a batch are processed **sequentially**, so one invocation does not multiply its
own call rate against Heartland.

## Logging

Tags accumulate: the deployable first, then the tenant.

```
[clutch][dispatcher]              envelope validation, poison messages
[clutch][dispatcher][bamherndon]  handling, outcomes, handler errors
```

Every line about a message carries `eventType`, `tenantId`, `recordId`, `idempotencyKey`,
`attempt`, `receivedAt`, `fetchedAt`, and `staleMs` — the gap between the fetch and now, or
how out of date the record may be by the time the handler acts. `idempotencyKey` plus
`attempt` is the pair that makes a duplicate legible: the same key at `attempt: 2` is a
redelivery, not a second event.

`WebhookOutcome.details` is logged with the handled line, capped at 8 KB
([ADR-0010](../heartland-webhooks-core/design/adr/0010-bound-outcome-details.md)). Anything
larger is replaced by `{ truncated: true, bytes }` and the full value is logged once at
`debug` — replacement rather than clipping, because truncated JSON is invalid JSON. Summary
goes in `details`; volume goes to `context.logger`.

## What the deployment owns, not this package

- **Visibility timeout must exceed the handler Lambda's timeout.** If it does not, a
  message is redelivered while the first attempt is still running, and a handler that is
  not idempotent does its work twice.
- **Batch size.** Start at one. See `reportBatchItemFailures` above before raising it.
- **`maxReceiveCount`** on the redrive policy, which is what actually moves a failed
  message to the handler DLQ.
- **The queues themselves**, the IAM to read them, and the real `getToken`.

## API

- `createDispatcherLambda(options)` — the SQS entrypoint
- `DispatcherOptions`, `DispatcherHandlerSet`
- `PoisonMessage`, `QuarantineSink` — the poison-message seam
- `createMessageDispatcher`, `MessageResult`, `MessageDisposition` — the per-message flow,
  exported so the interesting decisions can be tested without an SQS event wrapper
- `boundDetails`, `BoundedDetails`, `MAX_DETAILS_BYTES` — the `details` bound
- `bindHandlers`, `BoundHandler`, `BoundHandlers` — the adapter from core's
  event-specific interfaces to the uniform pair the dispatcher calls

## Development

```bash
npm install            # at the repo root; workspaces hoist
npm run build          # lint + test + tsc, every package — builds core first
npm test -w heartland-webhooks-dispatcher    # needs core's dist/ to exist
```

### Testing this package

Prefer the queued form over a bare `npm test`:

```bash
npm run test:queued -w heartland-webhooks-dispatcher    # from the repo root
# or, from this directory:
npm run test:queued
```

It submits `npm test` to `scripts/test-runner.sh`, which takes an exclusive, repo-wide lock
first — so it queues behind another agent's build instead of competing with it for memory
(see [ADR-0010](../design/adr/0010-serialized-test-runs.md)). Every package in this repo
exposes `test:queued` under the same name for the same reason.

This package resolves `heartland-webhooks-core` exactly the way a published consumer does:
through the workspace symlink, to core's `dist/`. So **core must be built first**, which
the root `build` does by workspace order. Running this package's tests alone in a checkout
that has never been built needs `npm run build -w heartland-webhooks-core` (or just
`npx tsc -p heartland-webhooks-core`) first.

There was a `moduleNameMapper` here pointing jest at core's source, so tests could run
without that step. It is gone deliberately: it made the runtime read core's source while
`tsc` read core's `dist/*.d.ts`, and when `dist/` was missing, type resolution walked up
past the workspace symlink and silently found a *different checkout's* stale declarations.
A missing build should be a loud error, not a quiet wrong answer.

No test makes a network call or touches AWS: handlers are fakes, the Heartland client is
injected through `clientFactory`, and the queue is an `SQSEvent` literal.
