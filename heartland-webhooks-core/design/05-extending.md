# 05 — Extending core

Three kinds of change, in increasing order of how much they touch core.

## 1. Write a handler

The common case. A handler implements one interface, lives outside core, and
serves every tenant — tenancy arrives as the `TenantContext` argument. It runs
in the **dispatcher's** Lambda, off the queue, not inside the webhook request
([02 — Webhook pipeline](02-webhook-pipeline.md#dispatcher)).

```ts
import {
  TransactionHandler, HeartlandRecord, TenantContext, WebhookOutcome,
} from 'heartland-webhooks-core';

export class BamTransactionHandler implements TransactionHandler {
  readonly name = 'bam-herndon-sales';

  constructor(private readonly groupMe: GroupMeClient) {}

  // Optional, evaluated by the dispatcher against the full record.
  supports(record: HeartlandRecord): boolean {
    return record.type === 'Ticket';
  }

  async handleTransaction(
    record: HeartlandRecord,
    { heartland, logger }: TenantContext,
  ): Promise<WebhookOutcome> {
    const ticket = record as unknown as Ticket;   // the author's assertion
    const lines = await heartland.getTicketLines(ticket.id);
    logger.info(`Checking ${lines.results.length} lines`);
    // …business logic, idempotent by construction…
    return { ok: true, details: { linesChecked: lines.results.length } };
  }
}
```

The record is the **Heartland API's own representation** of the transaction —
`snake_case`, verbatim, exactly as the receiver read it back
([ADR-0006](../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)). It is
not the webhook body: the body is an untrusted notification that nothing past
the receiver ever sees. Core does not reshape the record, because these objects
are *sent back* to Heartland on updates and translating names in both
directions invites field-name drift
([04 — Conventions](04-conventions.md#naming-across-the-boundary)). A handler
that knows the shape narrows it on the first line, which is the honest place
for an assertion core cannot check.

Then register it once, alongside the tenants it serves:

```ts
export const handler = createDispatcherLambda({
  handlers: {
    // one instance, every tenant
    sales_transaction_completed: new BamTransactionHandler(groupMe),
  },
  tenants: [
    { tenantId: 'bamherndon', baseUrl: herndonUrl,
      getToken: () => loadToken('bamherndon') },
    { tenantId: 'bamreston', baseUrl: restonUrl,
      getToken: () => loadToken('bamreston') },
  ],
});
```

`createDispatcherLambda` comes from
[`heartland-webhooks-dispatcher`](../../heartland-webhooks-dispatcher/README.md),
not from this package — the handler contract lives here, the queue consumer that
honors it is its own deployable.

`tenants` is configuration only. `getToken` may be omitted for a tenant whose
handler never calls Heartland back — see
[01 — Multi-tenancy](01-multi-tenancy.md#tenants-without-credentials). There is
no `resolveTenant` here: the dispatcher reads `tenantId` from the queue message
rather than from a URL.

### Rules for handler authors

- **Be idempotent. This is a requirement, not a preference.** Queue delivery is
  at-least-once, a redelivered message re-runs the handler from the start, and a
  replayed trigger can fetch a real record again. Nothing in core or the
  dispatcher deduplicates — by decision, not by omission
  ([ADR-0008](../../design/adr/0008-handlers-own-state-idempotency-recovery.md)).
  Prefer naturally idempotent actions: *set* the channel quantity to what
  Heartland says, never *adjust* it by a delta. Where that is impossible, the
  guard is the handler's own, and `QueueMessage.idempotencyKey` is the key to
  guard on.
- **Never read tenant configuration from `process.env`.** Take the base URL, the
  client, and the logger from `TenantContext`. Non-tenant-varying config
  (feature flags, a shared API key for an outbound service) may come from the
  environment or the constructor.
- **Use `context.heartland`, never construct a client.** The context's client is
  the only one guaranteed to be pointed at the right store.
- **Log through `context.logger`.** It is already tagged with the tenant.
- **Return `details` for anything an operator would want to see.** It reaches
  the dispatcher's log line, capped at 8 KB
  ([ADR-0010](adr/0010-bound-outcome-details.md)); anything larger is replaced
  by a truncation marker. Summary goes in `details`, volume goes to
  `context.logger`.
- **Own your retries, and throw to give up.** The handler has its own Lambda and
  its own timeout, so patient retries belong here rather than on the webhook's
  synchronous path. Throwing after exhausting them is the *correct* way to reach
  the handler dead-letter queue: the dispatcher fails the message and SQS
  redelivers it until `maxReceiveCount`. Return `{ ok: false, details }` instead
  when retrying cannot help and a human reading the record again would not help
  either.
- **Hold no per-tenant state.** One instance serves every tenant. Constructor
  dependencies are for things identical across stores; anything that varies
  comes from `TenantContext`. Any state a handler does keep must be partitioned
  by tenant.
- **Make `supports()` cheap and pure.** It runs in the dispatcher against the
  full record, so it can filter on any field — but it has no context, and it
  must do no I/O.
- **Work may outlive the invocation only if the next delivery can finish it.**
  The old "finish within the invocation" rule is relaxed, because the invocation
  is now the handler's own Lambda rather than a webhook request: a handler may
  take as long as its timeout allows, and may deliberately throw to be
  redelivered. What is still true is that nothing resumes mid-way — a
  redelivery starts the handler from the top, which is the idempotency rule
  again from the other side.

### Testing a handler

Construct a `TenantContext` directly with a stub client and a `NoopLogger`, then
call the handler method with a plain `snake_case` object. No Lambda, no network,
no queue. For end-to-end coverage, build the dispatcher with
`clientFactory: () => myFakeClient` and drive it with an SQS event carrying a
`buildQueueMessage(...)` body.

Test the redelivery path explicitly: call the handler twice with the same
record and assert the second call changed nothing. That test is the idempotency
requirement made executable, and it is the one a DLQ replay will exercise.

## 2. Add a webhook event type

For a third Heartland event (`item_updated`, `purchase_order_received`, …) the
lifecycle already exists; only the event-specific triple is new.

1. **Fetcher** — add one to `src/fetching/record-fetcher.ts` beside
   `createItemFetcher`, reading that event's record through
   `HeartlandApiClient`. No model and no parser: `parseTrigger` already serves
   every event type, because the only field read from a body is the id, and the
   record is whatever the API returned.
2. **Receiver factory** — `src/lambda/create-<event>-receiver.ts`: three lines
   over `createReceiver`, passing the event type and the new fetcher. Add the
   event type to `QueueEventType` so the dispatcher can route it.
3. **Handler interface** — add to `src/handlers/handler.ts` following
   `ItemHandler`: a `name`, an optional `supports(record: HeartlandRecord)`, one
   `handleX(record: HeartlandRecord, context)` method returning
   `Promise<WebhookOutcome | void>`. The record stays unmodelled here even if
   the client types that endpoint; the handler narrows it.
4. **Register the handler** in the dispatcher's `DispatcherHandlerSet`, keyed by
   the event type. The set takes one instance per event type, never a per-tenant
   map.
5. **Export** everything public from `src/index.ts`.
6. **Tests** — `tests/fetching/record-fetcher.test.ts` for the new fetcher and
   `tests/lambda/receiver.test.ts` for the factory. The receiver's own flow is
   already covered, so a new event type mostly needs to prove it reads the right
   record and stamps the right `eventType`.

Do **not** add branches to `receiver.ts`. If the new event genuinely cannot fit
the existing lifecycle, that is a design change worth an ADR, not an `if`.

Pick `describe()` fields an operator would want in a log line without opening
the payload: the id, whatever identifies the record in the store's own terms,
and any field that decides routing.

## 3. Add a Heartland endpoint

1. Add the response type to `src/clients/heartland-types.ts` — `snake_case`,
   only the fields you read, `PaginatedResponse<T>` for list endpoints.
2. Add the method to the `HeartlandApiClient` **interface** as well as
   `DefaultHeartlandApiClient`. Omitting the interface silently breaks every
   test fake.
3. Implement via the private `get`/`send` helpers so auth and error labelling
   stay uniform. `encodeURIComponent` every interpolated path value.
4. Export the new types from `src/index.ts`.
5. Test by stubbing `https.request` the way `tests/clients/*.test.ts` does.

Keep business sequencing out of the client. `createReceiptFromPurchaseOrder` is
multi-step only because Heartland's API forces the order; a sequence driven by a
store's policy belongs in that store's handler.

## Not in scope here

Adding a **module** — a connector for another system in the BAM ecosystem, a
scheduled-job runner, the deployment app — is a system-level change. See the
top-level [design record](../../design/) and specifically
[02 — Modules and boundaries](../../design/02-modules.md).
