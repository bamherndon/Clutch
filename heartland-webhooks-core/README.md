# heartland-webhooks-core

Tenant-agnostic transport for Heartland Retail webhooks: the **receiver**, tenant routing,
the Heartland REST client, and the queue contract the dispatcher reads. **No business logic
lives here** — that is a `TransactionHandler` or `ItemHandler`, and it runs in
[`heartland-webhooks-dispatcher`](../heartland-webhooks-dispatcher), off the queue.

**[Design review: structure, public interface, and flow](design/00-design-review.md)**
— the public interface, class diagram, and receiver sequence diagram that a reviewer can
read instead of the code.

## What the receiver does

A webhook is a **trigger, not data**. The body is unauthenticated, so the receiver reads
only the record id from it, fetches the authoritative record from the Heartland API with
that tenant's credentials, puts that record on a queue, and answers — all inside the
webhook request, with no business logic on the path
([ADR-0006](../design/adr/0006-webhook-is-a-trigger-api-is-truth.md),
[ADR-0007](../design/adr/0007-asynchronous-processing-with-dlqs.md)).

```ts
import {
  createTransactionReceiver,
  fromPathSegment,
} from 'heartland-webhooks-core';

export const handler = createTransactionReceiver({
  tenants: [
    {
      tenantId: 'bamherndon',
      baseUrl: 'https://bamherndon.retail.heartland.us',
      getToken: () => loadHeartlandToken('bamherndon'),
    },
    {
      tenantId: 'otherstore',
      baseUrl: 'https://otherstore.retail.heartland.us',
      getToken: () => loadHeartlandToken('otherstore'),
    },
  ],
  resolveTenant: fromPathSegment(0),
  publisher: new SqsEventPublisher(),  // from the infrastructure package
});
```

**No handler is passed here.** That is the shape of the split, not an omission: the
receiver must be fast and a handler must be allowed to be slow, so they are separate
deployables with a queue between them.

`tenants` is **configuration only** — it carries no business logic. `publisher` is the
injected seam that keeps the AWS SDK out of this package
([ADR-0004](./design/adr/0004-zero-runtime-dependencies.md)); the deployment module
supplies the SQS-backed implementation and tests supply a `RecordingPublisher`.

Register each tenant's webhook in Heartland against its own path
(`https://<fn-url>/bamherndon/transaction`) and `fromPathSegment(0)` routes it.

With exactly one tenant registered, `resolveTenant` may be omitted — core defaults to the
sole tenant. With more than one it is required, and construction throws if it is missing,
so a wiring mistake fails at cold start rather than on a live webhook.

## Writing a handler

Implement `TransactionHandler` or `ItemHandler`. Because a single instance serves every
tenant, a handler must hold **no per-tenant state**: take everything tenant-varying from
the `TenantContext` argument, never from constructor state or `process.env`.

```ts
import {
  TransactionHandler,
  HeartlandRecord,
  TenantContext,
  WebhookOutcome,
} from 'heartland-webhooks-core';

export class InventoryCheckHandler implements TransactionHandler {
  readonly name = 'inventory-checks';

  supports(record: HeartlandRecord): boolean {
    return record.type === 'Ticket' || record.type === 'Return';
  }

  async handleTransaction(
    record: HeartlandRecord,
    { heartland, logger }: TenantContext
  ): Promise<WebhookOutcome> {
    const ticket = record as unknown as Ticket;
    const lines = await heartland.getTicketLines(ticket.id);
    logger.info(`checking ${lines.results.length} lines`);
    // …domain logic, idempotent by construction…
    return { ok: true, details: { checked: lines.results.length } };
  }
}
```

Dependencies that are the same for every tenant (a shared HTTP client, a feature flag) can
go in the constructor. Anything that differs per store comes from the context.

- **The input is the Heartland API record**, `snake_case` and verbatim — not the webhook
  body. Core does not reshape it, because those objects are sent back to Heartland on
  updates; a handler that knows the shape narrows it on the first line.
- **Idempotency is required.** A handler runs off a queue with at-least-once delivery, so
  the same record will reach it twice. Prefer actions that are naturally idempotent.
- `supports` is optional; omitting it means "handles everything". It runs in the dispatcher
  with the full record available, so it can filter on any field — but it gets no context
  and must do no I/O.
- Returning nothing means success. Returning `{ ok: false, details }` reports a business
  failure, and `details` is logged (capped at 8 KB) rather than returned to Heartland.
- **Throwing asks for redelivery.** The handler owns its retries; throwing once they are
  exhausted is how a record reaches the handler dead-letter queue.

Handlers run in the dispatcher package, not in this one — see
[`heartland-webhooks-dispatcher`](../heartland-webhooks-dispatcher/README.md) for how they
are wired to a queue, and
[design/05 — Extending core](design/05-extending.md#1-write-a-handler) for the full rules.

## What core guarantees

**Webhooks always answer HTTP 200.** Heartland retries and eventually disables endpoints
that return errors, so every failure — unknown tenant, unparseable trigger, a Heartland
outage — is reported in the response body's `status` field and in CloudWatch, never by
status code. Assert on `status`, not `statusCode`.

Response body:

```jsonc
{
  "status": "accepted" | "ignored" | "rejected" | "error",
  "eventType": "sales_transaction_completed",
  "tenantId": "bamherndon",
  "recordId": 77,
  "reason": "…",     // when ignored, rejected, or error
  "parked": true     // on error: is the trigger replayable from the core DLQ?
}
```

| `status` | Means | Where the work is |
|---|---|---|
| `accepted` | record fetched and enqueued | on the queue |
| `ignored` | nothing to do — no body | nowhere, correctly |
| `rejected` | the id does not resolve; a forged or stale trigger | nowhere, correctly |
| `error` | *we* failed — fetch, publish, or tenant setup | the core DLQ, if `parked` |

`rejected` is deliberately distinct from `error`: it is the expected answer to a bogus
trigger, and merging the two would bury the signal that separates "someone is poking at
the endpoint" from "Heartland is down".

**`accepted` does not mean the work happened** — only that it is safely queued. Queue depth
and both DLQ depths are the health signals that matter once this is deployed.

There is no `ok` status and no `details`: by the time this response is written no handler
has run. A handler's outcome is logged in the dispatcher instead.

**Tenant credentials load lazily and cache per process.** `getToken` is called on a
tenant's first request and memoized for the Lambda's lifetime, so a deployment serving many
tenants only pays for the ones receiving traffic. A failed load is *not* cached — a
transient Secrets Manager error retries on the next invocation instead of poisoning the
tenant until the next cold start.

### What the token is for

Handlers never see the token. It exists solely so core can build the authenticated
`HeartlandApiClient` it exposes as `context.heartland`, which is how a handler calls
Heartland back (`getTicketLines`, `updateInventoryItem`, …). Core owns that construction so
each handler does not reimplement auth and token caching.

`getToken` is therefore **optional**. Omit it for a tenant whose handler only reads the
webhook payload and never calls Heartland back, and no secret is ever fetched for that
tenant. Should something call `context.heartland` anyway, every method rejects with a
message naming the tenant and the method, so the misconfiguration is obvious from one log
line instead of surfacing later as a confusing auth error.

## API

### Receiver factories
- `createTransactionReceiver(options)` — `sales_transaction_completed` entrypoint
- `createItemReceiver(options)` — `item_created` entrypoint
- `ReceiverOptions` — `tenants`, `publisher`, `resolveTenant`, `logger`, `clientFactory`,
  `fetchPolicy`, `headerValueAllowlist`

Both are three lines over one shared flow, and `createReceiver` stays internal: a consumer
adding an event type adds a factory beside these rather than assembling the flow from
outside ([ADR-0001](./design/adr/0001-pipeline-over-per-event-lambdas.md)).

### Fetching — the read that validates a trigger
- `RecordFetcher`, `FetchOutcome` — `found` / `not_found` / `failed`
- `createTransactionFetcher(policy?)`, `createItemFetcher(policy?)`,
  `createRecordFetchers(policy?)`
- `FetchPolicy` — attempts, backoff, wall-clock budget, passed in rather than imported so
  the receiver gets a short budget on the synchronous path

`not_found` and `failed` stay distinct because the remedies differ: the first answers
`rejected` and drops the trigger, the second parks it in the core DLQ.

### Envelope logging
- `describeEnvelope(event, options?)`, `DEFAULT_HEADER_VALUE_ALLOWLIST`

Every header *name* is logged and only allowlisted *values* are
([ADR-0009](./design/adr/0009-log-header-names-allowlist-values.md)). The body and the
query string are never described.

### Handler contract
- `TransactionHandler`, `ItemHandler`, `WebhookOutcome`, `HeartlandRecord`

### Publishing — the receiver → dispatcher contract
- `QueueMessage`, `ParkedTrigger`, `QUEUE_SCHEMA_VERSION`, `QueueEventType`
- `EventPublisher` — `publish(message)` / `park(trigger)`, injected by the caller
- `buildQueueMessage(input)`, `buildParkedTrigger(input)`, `idempotencyKeyFor(…)`
- `parseQueueMessage(value)` — `ParseResult<QueueMessage>`, rejecting unknown schema
  versions
- `RecordingPublisher` — in-memory test double, with `publishError` / `parkError` to
  exercise the failure paths

These types are the contract between the two deployables the async rework introduces: a
receiver that validates a trigger and enqueues the authoritative record, and a dispatcher
that consumes the queue and runs the handler
([ADR-0007](../design/adr/0007-asynchronous-processing-with-dlqs.md)). The receiver in this
package produces these messages; the dispatcher consumes them.

Publishing is an interface rather than an SQS call for the same reason `getToken` is a
function: the deployment module supplies the AWS-backed implementation, which keeps the
SDK out of this package's dependencies and its cold start
([ADR-0004](./design/adr/0004-zero-runtime-dependencies.md)). Tests supply a
`RecordingPublisher`.

`idempotencyKey` is `${tenantId}:${eventType}:${recordId}`, which is correct only because
a completed transaction and a created item are each one-time events. A future
`item_updated` would change the same record repeatedly and this key would collapse
distinct updates — that event needs a new key, not this one.

### Fetching — the authoritative record
- `RecordFetcher` / `FetchOutcome` — `found` / `not_found` / `failed`
- `createTransactionFetcher(policy?)`, `createItemFetcher(policy?)`,
  `createRecordFetchers(policy?)` — one fetcher per event type, the last keyed by event type
- `FetchPolicy` — attempts, backoff, and a wall-clock budget, passed in rather than
  imported so the receiver can use a short budget on the synchronous path and another
  caller a patient one
- `httpStatusOf(error)` — best-effort HTTP status of a rejected request

The fetch *is* the validation: a trigger whose id does not resolve names nothing real
([ADR-0006](../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)). `not_found` and
`failed` stay distinct because the remedies differ — the first is the expected answer to a
forged or stale trigger and is dropped, the second parks the trigger in the core DLQ. Like
the publishing types above, **the pipeline in this version does not use these yet.**

A transaction record is the ticket alone; its lines are left to the handler, which has its
own patient budget and the same client.

### Tenancy
- `TenantConfig` (what a deployment declares), `TenantContext` (what a handler receives),
  `TenantId`, `UnknownTenantError`
- `TenantRegistry` — holds tenants, builds and memoizes their contexts.
  `invalidate(tenantId)` drops a memoized context so the next request re-calls `getToken`.
  The client in a context is wrapped: a 401 or 403 from Heartland invalidates, rebuilds,
  and retries that one call once with a freshly loaded token, so a rotated token costs one
  failed call per warm process instead of going unnoticed until the next cold start
  ([ADR-0008](./design/adr/0008-reload-context-on-401.md)). A credential refused *after*
  the reload raises `CredentialRefusedError` — the secret is wrong, not stale. Nothing
  else may invalidate a context; a handler never sees the credential.
- Resolvers: `fromPathSegment`, `fromPathParameter`, `fromHeader`, `fromQueryString`,
  `fixedTenant`, `firstOf`

`fromPathParameter` only works behind an API Gateway route; Lambda Function URLs have no
route templates and never populate `pathParameters`. Use `fromPathSegment` there.

### Parsing
- `parseTrigger` — reads the record id out of a webhook body and nothing else. The body is
  an untrusted trigger; the record is then read from the API
  ([ADR-0006](../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)).
- `isRecord`, `getString`, `getNumberOrNull`, … — typed readers for untrusted JSON. The
  `OrNull` variants preserve an explicit JSON `null`, which Heartland distinguishes from an
  absent field on several item fields.

The payload parsers are gone. `parseTransactionBody` and `parseItemCreatedBody` normalized
a webhook body into camelCase for handlers that now consume the API record instead, so
their forty-field mapping fed nothing; they were deleted with the synchronous entrypoints
that called them.

### Models
- `HeartlandItemCustomFields` — the **one definition** of the BAM-mandated custom fields
  ([ADR-0005](../design/adr/0005-assume-bam-item-schema.md)), in the API's own
  `snake_case`. Add a field here rather than reaching into `custom` with a string literal
  downstream.

The camelCase payload models are gone with their parsers. Nothing in this package
translates field names any more: what Heartland sends is what a handler sees.

### Clients
- `HeartlandApiClient` / `DefaultHeartlandApiClient` — bound to one tenant's base URL and
  token. Methods: `getTicket`, `getTicketLines`, `getInventoryValues`, `getInventoryItem`,
  `updateInventoryItem`, `updateInventoryItemImage`, `runReport`, `listPurchaseOrders`,
  `getPurchaseOrderLines`, `createReceipt`, `getReceiptByOrderId`, `addReceiptLine`,
  `createReceiptFromPurchaseOrder`, `completeReceipt`
- `requestJson`, `buildUrl`, `buildQueryString` — the shared HTTPS/JSON helper, exported so
  tenant packages can build their own clients (BrickLink, GroupMe) on the same base.
  `requestJson` takes either `token` (Bearer) or a pre-built `authorization` header for
  schemes like OAuth 1.0a.
- `HttpError` / `HttpTimeoutError` — a non-2xx carries its `status` as a field (plus
  `body`, `api`, and a normalized `retryAfterMs`), because both the retry loop and
  token reload need to branch on it; a timeout is its own type naming the API, the budget,
  and the endpoint. `isUnauthorized(err)` is the 401/403 test both use.
- `RetryPolicy` with `RECEIVER_RETRY_POLICY` (fail fast; the default), `HANDLER_RETRY_POLICY`
  (patient), and `NO_RETRY`. Retries apply to `GET` only — a Heartland write has no dedupe
  key, so retrying one that was applied would double a receipt line. 401/403 are not retried
  here either; that recovery is `TenantRegistry`'s (ADR-0008). A policy's `totalBudgetMs`
  bounds the whole call and clamps each attempt's `timeoutMs` (10s by default).

The error types and retry policies are **not re-exported from `src/index.ts` yet** — the
receiver composition (#30) owns the public surface. Inside this package, import them from
`./clients/http`.

### Logging
- `Logger`, `ConsoleLogger`, `NoopLogger`. Core tags lines with the event type and tenant
  id. `ConsoleLogger` suppresses `debug` unless constructed with `debugEnabled`, which
  keeps verbose per-line tracing in the code without flooding CloudWatch. Use `NoopLogger`
  in tests.
- `describeEnvelope(event, options?)` — the fields worth logging about an inbound request.
  Every header *name*, but values only for `options.headerValueAllowlist` (default:
  `content-type`, `content-length`, `user-agent`, `x-amzn-trace-id`). Whatever
  authentication scheme Heartland eventually offers will arrive as a header value, and an
  allowlist does not have to be tightened when it does
  ([ADR-0009](./design/adr/0009-log-header-names-allowlist-values.md)). The allowlist is a
  parameter so a non-production deployment can widen it for the probe without production
  inheriting that. Neither the body nor the query string is described.

## Testing

Both receiver factories take a `clientFactory` and an `EventPublisher`, so a test needs
neither the network nor AWS:

```ts
const publisher = new RecordingPublisher();
const lambda = createTransactionReceiver({
  tenants: [myTenant],
  publisher,
  logger: new NoopLogger(),
  clientFactory: () => fakeHeartlandClient,
  // One attempt, no real backoff — the failure paths stay fast.
  fetchPolicy: { attempts: 1, sleep: async () => undefined },
});

await lambda(makeEvent({ rawPath: '/bamherndon', body: '{"id":77}' }));
expect(publisher.onlyPublished.record).toEqual(theTicket);
```

`RecordingPublisher` takes `publishError` / `parkError`, which is how the park-for-replay
paths get tested without an SQS outage. Assert on the response's `status`, never on
`statusCode` — it is always 200.

```bash
npm test             # jest with coverage
npm run build        # lint + test + tsc
```

### Testing this package

Prefer the queued form over a bare `npm test`:

```bash
npm run test:queued -w heartland-webhooks-core    # from the repo root
# or, from this directory:
npm run test:queued
```

It submits `npm test` to `scripts/test-runner.sh`, which takes an exclusive, repo-wide lock
before running it — so it queues behind another agent's build instead of running
concurrently and competing for memory, which has previously taken this machine down (see
[ADR-0010](../design/adr/0010-serialized-test-runs.md)). Every package in this repo exposes
`test:queued` under the same name for the same reason.

## Design

[`design/`](./design) is this package's design record — the webhook lifecycle, the tenancy
model, the Heartland client, the conventions to follow when adding code, and the ADRs
behind each of them. It also lists the gaps this package knows it has.

For what Clutch is as a whole — the systems it joins together, the module boundaries, and
the invariants every module inherits — see the [top-level design record](../design).
