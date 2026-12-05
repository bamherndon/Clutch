# 00 — Design review: structure, public interface, and flow

## a) Introduction

`heartland-webhooks-dispatcher` is the queue side of the Heartland webhook
pipeline. The receiver (`heartland-webhooks-core`) turns a webhook into a
validated `QueueMessage` and answers Heartland inside the request itself;
this package reads that message off SQS, attributes it to a tenant, and
hands the record to whichever business-logic handler owns that event type.

It is a separate deployable, not just a separate module, because it needs
its own timeout, memory, and concurrency — a receiver has to answer in
milliseconds, a handler is allowed to be slow. It holds no business logic of
its own: a `TransactionHandler` or `ItemHandler` is written and injected by a
tenant package, exactly as it is in core. It imports no AWS SDK; the one
thing it ever writes — a quarantined poison message — is handed to an
injected function, `QuarantineSink`, the same way core writes to its queue
through an injected `EventPublisher`.

Each invocation processes a batch of `SQSRecord`s, sequentially, through one
per-message flow: parse and validate the envelope, resolve the tenant from
the envelope's `tenantId` rather than from a URL — there is no request here
— look up the handler configured for that `eventType`, run `supports()`
against the full authoritative record, and invoke the handler. What SQS is
told about each message — delete it, or fail it so redelivery can carry it
toward the handler dead-letter queue — comes out of that flow as a
`MessageDisposition`.

The flow distinguishes two kinds of failure that look similar on the page
but are handled oppositely. A message that will never parse — malformed
JSON, an unrecognized schema version or event type, a `record` that is not a
JSON object — is poison: redelivering it would answer the same way on the
tenth attempt, so it is acknowledged and handed to the `QuarantineSink` on
the very first attempt, never retried. A handler that throws, or a tenant
context that fails to build (an unknown tenant, a token that will not load),
is a handler failure: the message is failed so SQS redelivery and the
queue's `maxReceiveCount` eventually carry it to the handler dead-letter
queue by redrive policy — by which point the handler's own retries have
already been exhausted.

## b) Public interfaces

<!-- interfaces:start -->

Everything exported from `src/index.ts`, with real signatures, split by the
role each export plays: data this package produces or consumes as it moves
a message through the flow (**models**), the behaviour it exposes for a
caller to call (**contract of the component**), and the one interface a
caller must implement and inject (**incoming interfaces**).

### b.a) Models

What the flow builds as it classifies and acts on a message — the outcome
reported for a message, the record of a message that could not be read, the
bound placed on what a handler's outcome logs, and the uniform shape every
configured handler is adapted into before the flow calls it:

```ts
type MessageDisposition = 'handled' | 'ignored' | 'poison' | 'failed';

interface MessageResult {
  messageId: string;
  disposition: MessageDisposition;
  reason?: string;
}

interface PoisonMessage {
  messageId: string;
  attempt: number;
  reason: string;
  body: string;
  detectedAt: string;
}

const MAX_DETAILS_BYTES: number; // 8 * 1024

interface BoundedDetails {
  loggable: Record<string, unknown> | undefined;
  overflow?: Record<string, unknown>;
}

interface BoundHandler {
  readonly name: string;
  supports(record: HeartlandRecord): boolean;
  handle(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome | void>;
}
type BoundHandlers = Partial<Record<QueueEventType, BoundHandler>>;
```

### b.b) Contract of the component

The handler adapter, the per-message flow it is built into, and the Lambda
entrypoint that runs that flow over a batch:

```ts
interface DispatcherHandlerSet {
  sales_transaction_completed?: TransactionHandler;
  item_created?: ItemHandler;
}
function bindHandlers(handlers: DispatcherHandlerSet): BoundHandlers;

interface MessageDispatcherOptions {
  registry: TenantRegistry;
  handlers: BoundHandlers;
  logger: Logger;              // already tagged [clutch][dispatcher]
  quarantine?: QuarantineSink;
  now: () => Date;
}
function createMessageDispatcher(
  options: MessageDispatcherOptions
): (record: SQSRecord) => Promise<MessageResult>;

interface DispatcherOptions {
  handlers: DispatcherHandlerSet;
  tenants: TenantConfig[];
  logger?: Logger;
  clientFactory?: HeartlandClientFactory;
  quarantine?: QuarantineSink;
  reportBatchItemFailures?: boolean;
  now?: () => Date;
}
function createDispatcherLambda(
  options: DispatcherOptions
): (event: SQSEvent) => Promise<SQSBatchResponse>;

function boundDetails(
  details: Record<string, unknown> | undefined
): BoundedDetails;
```

### b.c) Incoming interfaces

The one thing a caller must implement and inject. Everything else this
package needs — `TenantConfig`, `Logger`, `HeartlandClientFactory`,
`TransactionHandler`, `ItemHandler` — is a seam core already defines and
documents in its own record; this package only consumes them, through
`DispatcherOptions` and `DispatcherHandlerSet`, and adds exactly one seam of
its own:

```ts
type QuarantineSink = (message: PoisonMessage) => Promise<void>;
```

<!-- interfaces:end -->

## c) Class diagram

```mermaid
classDiagram
    class QuarantineSink {
        <<interface>>
        +quarantine(message PoisonMessage) Promise~void~
    }
    class BoundHandler {
        <<interface>>
        +name string
        +supports(record) bool
        +handle(record, context) Promise~WebhookOutcome~
    }
    class DispatcherHandlerSet {
        +sales_transaction_completed? TransactionHandler
        +item_created? ItemHandler
    }
    class DispatcherLambda {
        +handler(event SQSEvent) Promise~SQSBatchResponse~
    }
    class MessageDispatcher {
        +dispatch(record SQSRecord) Promise~MessageResult~
    }
    class TenantRegistry {
        +context(tenantId) Promise~TenantContext~
    }
    class TenantContext {
        +tenantId
        +baseUrl
        +heartland HeartlandApiClient
        +logger Logger
    }
    class QueueMessage
    class PoisonMessage
    class MessageResult
    class BoundedDetails

    DispatcherLambda ..> DispatcherHandlerSet : bindHandlers(options.handlers), at cold start
    DispatcherHandlerSet ..> BoundHandler : adapted, one per configured event type
    DispatcherLambda --> TenantRegistry : constructs from options.tenants
    DispatcherLambda --> MessageDispatcher : dispatch(record) per SQSRecord, sequentially
    MessageDispatcher ..> QueueMessage : parseQueueMessage(JSON.parse(record.body))
    MessageDispatcher --> TenantRegistry : context(message.tenantId)
    TenantRegistry --> TenantContext : builds and memoizes per tenant
    MessageDispatcher --> BoundHandler : supports(record) then handle(record, context)
    BoundHandler ..> TenantContext : handle(record, context)
    MessageDispatcher --> QuarantineSink : quarantine(message), on a poison message only
    MessageDispatcher ..> PoisonMessage : built when a message will never parse
    MessageDispatcher ..> BoundedDetails : boundDetails(outcome.details), before logging
    MessageDispatcher ..> MessageResult : returns one per record
```

## d) Class diagram description

As with core, the type a reader most needs here is not any individual box —
it's which types are the **caller-supplied seam** versus which this package
**owns outright** versus which are **plain data** moving through the flow.

**The interface the caller implements and injects:**

- **`QuarantineSink`** — the only seam this package defines itself. It is
  optional; `createMessageDispatcher`'s default behaviour when none is
  configured is to log the `PoisonMessage` at `error` and delete it, which
  is data loss. A deployment that cares about retaining poison messages
  supplies one.

**Caller-supplied data, held rather than implemented:**

- **`DispatcherHandlerSet`** holds the actual business logic — core's
  `TransactionHandler` and `ItemHandler` instances — keyed by the event type
  each one owns. Every key is optional, since a deployment typically runs
  one dispatcher Lambda per handler so each gets its own timeout, memory,
  and concurrency.

**Concrete types this package owns:**

- **`DispatcherLambda`** is not a literal class — there is no `DispatcherLambda`
  export — it's the closure `createDispatcherLambda` returns. At cold start
  it calls `bindHandlers` once, builds one `TenantRegistry` from
  `options.tenants`, and builds one `MessageDispatcher` closure over both.
  Per invocation it runs every `SQSRecord` in the batch through that
  `MessageDispatcher` sequentially — deliberately, so one invocation cannot
  multiply its own call rate against Heartland — collects every `failed`
  disposition, and decides how to report them: an empty batch response if
  none failed, `{ batchItemFailures }` if `reportBatchItemFailures` is set,
  otherwise a thrown error that fails the whole batch.
- **`MessageDispatcher`** is likewise the closure `createMessageDispatcher`
  returns — the per-message flow, separated from the Lambda entrypoint so
  the interesting decisions (poison versus retry, ignored versus failed)
  are testable without an `SQSEvent` wrapper. It parses the body, validates
  the envelope through core's `parseQueueMessage`, looks up the configured
  `BoundHandler` for the message's `eventType`, builds the tenant context,
  runs `supports()`, invokes the handler, and turns the result into a
  `MessageResult`.
- **`BoundHandler`** is the uniform shape `bindHandlers` adapts every
  configured `TransactionHandler` / `ItemHandler` into: a `name`, a
  `supports` that always returns a boolean (a missing `supports()` on the
  original handler is treated as "handles everything"), and a `handle` that
  hides the two differently-named handler methods
  (`handleTransaction`, `handleItemCreated`) behind one signature so
  `MessageDispatcher` never branches on which kind of handler it has.
- **`TenantRegistry`** and **`TenantContext`** are core's, reused here
  exactly as the receiver uses them — the same lazy, memoized context per
  tenant, except built from the envelope's `tenantId` rather than resolved
  from a URL, because there is no inbound request on this side of the
  queue.

**Types that cross the package boundary as plain data:**

- **`QueueMessage`** is core's — the same type the receiver published, read
  back out by `parseQueueMessage` before anything else happens to it.
- **`PoisonMessage`** is what `MessageDispatcher` hands to `QuarantineSink`:
  the record of a message that will never parse, carrying the raw body
  verbatim because the body is itself the evidence.
- **`MessageResult`** is what `MessageDispatcher` returns for every record —
  the disposition `DispatcherLambda` collects into its batch response.
- **`BoundedDetails`** is what `boundDetails` produces from a handler's
  `WebhookOutcome.details` before it is logged — either the value verbatim
  or a `{ truncated: true, bytes }` marker, with the full value held back
  for a one-time `debug` line, at the 8 KB bound named by `MAX_DETAILS_BYTES`.

**Left out of the diagram for readability**, though each is a real export
with its full signature in (b): `MessageDisposition` is a property of
`MessageResult` rather than a collaborator; `DispatcherOptions` and
`MessageDispatcherOptions` are the parameter objects the two closures above
are constructed from, not types with behaviour of their own; and `BoundHandlers`
is simply the map type `DispatcherHandlerSet` is adapted into, keyed by
event type, shown in the diagram through the arrow into `BoundHandler`
rather than as a box of its own.

## e) Sequence diagram — the dispatcher's main flow

Participants are the real collaborating types from (c). `SQS` stands for
the event source invoking the Lambda with a batch, and `Handler DLQ`
represents wherever the deployment's redrive policy or `QuarantineSink`
ultimately sends a message core itself never writes to directly — this
package knows neither through anything but the interfaces shown.

```mermaid
sequenceDiagram
    actor SQS as SQS event source
    participant DL as DispatcherLambda
    participant MD as MessageDispatcher
    participant REG as TenantRegistry
    participant BH as BoundHandler
    participant QS as QuarantineSink
    participant DLQ as Handler DLQ

    SQS->>DL: invoke(event with one or more SQSRecord)

    loop each record, sequentially
        DL->>MD: dispatch(record)
        MD->>MD: JSON.parse(record.body)

        alt body is not JSON, or parseQueueMessage rejects it, or record is not an object
            note right of MD: unknown schemaVersion, unknown eventType,<br/>a missing field, or a non-object record -<br/>none of these will parse any differently on retry
            MD->>MD: build PoisonMessage, log at error
            alt quarantine sink configured
                MD->>QS: quarantine(message)
                alt sink accepts it
                    QS-->>MD: resolved
                    MD-->>DL: MessageResult { disposition: "poison" }
                else sink throws
                    QS--xMD: rejects
                    note right of MD: a pointless redelivery beats a silent drop
                    MD-->>DL: MessageResult { disposition: "failed" }
                end
            else no sink configured
                note right of MD: the default - logged at error and deleted,<br/>which is data loss
                MD-->>DL: MessageResult { disposition: "poison" }
            end
        else message parses and record is an object
            MD->>MD: look up BoundHandler for message.eventType
            alt no handler configured for that eventType
                note right of MD: a deployment problem, not a message<br/>problem - redelivery cannot fix it
                MD-->>DL: MessageResult { disposition: "ignored" }
            else handler configured
                MD->>REG: context(message.tenantId)
                alt unknown tenant, or getToken fails
                    REG--xMD: rejects
                    note right of MD: worth a retry - unknown tenant is a<br/>deployment problem, a token failure is often transient
                    MD-->>DL: MessageResult { disposition: "failed" }
                else context built
                    REG-->>MD: TenantContext
                    MD->>BH: supports(message.record)
                    alt supports() returns false
                        BH-->>MD: false
                        MD-->>DL: MessageResult { disposition: "ignored" }
                    else supports() returns true
                        BH-->>MD: true
                        MD->>BH: handle(message.record, context)
                        alt handler throws
                            BH--xMD: rejects
                            note right of MD: the handler owns its retries -<br/>a throw means they are exhausted
                            MD-->>DL: MessageResult { disposition: "failed" }
                        else handler resolves
                            BH-->>MD: WebhookOutcome or void
                            MD->>MD: toOutcome(...), then boundDetails(outcome.details)
                            note right of MD: ok:false is logged and acked too -<br/>a controlled failure the handler chose not to retry
                            MD-->>DL: MessageResult { disposition: "handled" }
                        end
                    end
                end
            end
        end
    end

    DL->>DL: collect every "failed" disposition's messageId

    alt nothing failed
        DL-->>SQS: { batchItemFailures: [] }
    else something failed and reportBatchItemFailures is true
        DL-->>SQS: { batchItemFailures: [...] }
        note right of DL: only safe when the event source sets<br/>functionResponseTypes: ReportBatchItemFailures -<br/>otherwise SQS deletes the failures too
    else something failed and reportBatchItemFailures is false (the default)
        DL--xSQS: throws
        note right of DL: fails the whole batch, including records<br/>that succeeded - safe only because handlers<br/>are required to be idempotent
    end

    opt a message was quarantined, or a batch failed
        QS->>DLQ: write, wherever the deployment points the sink
        DLQ->>DLQ: or: SQS redrive moves a repeatedly-failed<br/>message here by maxReceiveCount
    end
```

Two things the diagram leaves out, by design, rather than by oversight:

- **The receiver's half of the pipeline.** This diagram starts at the queue.
  What put a `QueueMessage` there — the webhook, the trigger, the
  authoritative fetch — is core's own flow, documented in its design record.
- **A handler's own retry behaviour.** `handle(record, context)` is shown as
  a single call with a single outcome because, from this package's view, it
  is one: a handler is required to own its retries and exhaust them before
  it throws. What happens inside that call belongs to the handler, not to
  the dispatcher.
