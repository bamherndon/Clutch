# 07 — Structure, public interface, and the receiver flow

Three artifacts, per the design-docs-as-review-surface standard
([top-level issue #56](https://github.com/bamherndon/Clutch/issues/56)): a
class diagram of the package's shape, the public interface verified against
`src/index.ts`, and a sequence diagram of the receiver's main flow including
its failure paths. The goal stated there is worth repeating here because it
changes what "correct" means for this document: **a reviewer reads this
instead of the code**, so every box and arrow below is checked against `src/`
rather than drawn from memory or from the prose in
[01](01-multi-tenancy.md)–[06](06-open-questions.md).

This document does not replace those six — it sits one level more structural
than any of them: (a) is the one diagram that shows the **injection
boundary**, which is this package's whole design and is invisible in a
flowchart; (b) is the mechanically-checked contract; (c) is the receiver's
decision tree with the real collaborating types standing in for the boxes in
[02 — Webhook pipeline](02-webhook-pipeline.md#receiver)'s flowchart. That
flowchart is not superseded — it spans both deployables (receiver *and*
dispatcher, queue, both DLQs) and stays the right picture for that larger
scope. The sequence diagram below is receiver-only and goes one level deeper:
real type names instead of generic boxes, and the exact fetch/publish/park
outcomes. Where the two would say the same thing twice, this document links
back rather than restating.

## a) Class diagram

The type a reader most needs here is not any individual class — it's which
types are **caller-supplied seams** versus which ones **core owns outright**
versus which ones are **plain data that leaves the package**. Core has almost
no logic of its own; its design *is* this boundary. Grouped below in that
order, and marked again with `<<interface>>` where the type really is a
TypeScript `interface` rather than a concrete class:

- **Interfaces the caller implements and injects:** `Logger`,
  `EventPublisher`, `HeartlandApiClient`, and `TenantConfig` (whose `getToken`
  field is the credential-loading seam — the object itself is plain
  configuration, not behaviour, but it's the shape a caller fills in).
- **Concrete types core owns:** `TenantRegistry`, `TenantContext` (data built
  *by* the registry, not supplied by a caller), `Receiver` (the closure built
  by `createReceiver`/`createTransactionReceiver`/`createItemReceiver` — there
  is no literal `Receiver` class, see the note on the diagram),
  `DefaultHeartlandApiClient`, `RecordingPublisher`, `ConsoleLogger`,
  `NoopLogger`. `RecordFetcher` is technically an interface too, but nothing
  outside core implements one today — `createTransactionFetcher` and
  `createItemFetcher` are the only producers — so it sits with the owned types
  rather than the injected ones.
- **Types that cross the package boundary as plain data:** `QueueMessage` and
  `ParkedTrigger` (read by the dispatcher and by whatever reads the core DLQ,
  respectively — see [publishing's versioning rule](02-webhook-pipeline.md#queue-message))
  and `HeartlandRecord` (handed to a `TransactionHandler`/`ItemHandler`, which
  live outside this package entirely).

```mermaid
classDiagram
    class Logger {
        <<interface>>
        +debug(message, detail?)
        +info(message, detail?)
        +warn(message, detail?)
        +error(message, detail?)
        +child(tag) Logger
    }
    class EventPublisher {
        <<interface>>
        +publish(message: QueueMessage) Promise~void~
        +park(trigger: ParkedTrigger) Promise~void~
    }
    class HeartlandApiClient {
        <<interface>>
        +getTicket(id) Promise~Ticket~
        +getInventoryItem(id) Promise~InventoryItem~
        +⋯ 12 more methods
    }
    class TenantConfig {
        <<interface>>
        +tenantId
        +baseUrl
        +getToken()? Promise~string~
    }

    class TenantRegistry {
        +context(tenantId) Promise~TenantContext~
        +invalidate(tenantId) void
        +has(tenantId) bool
        +soleTenantId TenantId
    }
    class TenantContext {
        +tenantId
        +baseUrl
        +heartland HeartlandApiClient
        +logger Logger
    }
    class RecordFetcher {
        <<interface>>
        +fetch(client, recordId) Promise~FetchOutcome~
    }
    class Receiver {
        +handler(event) Promise~response~
    }
    class DefaultHeartlandApiClient
    class RecordingPublisher
    class ConsoleLogger
    class NoopLogger

    class QueueMessage
    class ParkedTrigger
    class HeartlandRecord

    Receiver ..> RecordFetcher : fetch(client, recordId)
    Receiver --> TenantRegistry : context(tenantId)
    Receiver --> EventPublisher : publish() / park()
    TenantRegistry o-- TenantConfig : registered at construction
    TenantRegistry --> TenantContext : builds and memoizes
    TenantContext --> HeartlandApiClient : heartland
    TenantContext --> Logger : logger
    RecordFetcher --> HeartlandApiClient : the context's client, passed in per call
    EventPublisher ..> QueueMessage : publish(message)
    EventPublisher ..> ParkedTrigger : park(trigger)
    QueueMessage ..> HeartlandRecord : its record field, once a handler narrows it
    DefaultHeartlandApiClient ..|> HeartlandApiClient : implements
    RecordingPublisher ..|> EventPublisher : implements
    ConsoleLogger ..|> Logger : implements
    NoopLogger ..|> Logger : implements

    note for Logger "Implemented by the caller. core supplies ConsoleLogger/NoopLogger as its own two implementations and tests use NoopLogger."
    note for EventPublisher "Implemented by the caller — core imports no AWS SDK (ADR-0004). RecordingPublisher stands in for it in every test."
    note for HeartlandApiClient "Implemented by the caller in production terms: DefaultHeartlandApiClient is core's own HTTP implementation, and tests substitute a fake via TenantRegistry's clientFactory."
    note for TenantConfig "Caller-supplied, data only. getToken is the one injected behaviour on it; omit it and context.heartland becomes a stand-in that rejects every call."
    note for Receiver "Not a literal class — the closure createReceiver returns, specialized by createTransactionReceiver / createItemReceiver into one Lambda entrypoint per event type."
    note for RecordFetcher "An interface, but only createTransactionFetcher / createItemFetcher (both core) produce one today — not an injection seam like EventPublisher."
    note for QueueMessage "Crosses into heartland-webhooks-dispatcher over the queue. Versioned (schemaVersion) because the two packages deploy independently."
    note for ParkedTrigger "Crosses into whatever reads the core DLQ. Omits the raw webhook body on purpose — see ADR-0006."
    note for HeartlandRecord "= Record<string, unknown>. Crosses into a TransactionHandler / ItemHandler, which live outside this package."
```

Left out for readability, per the "not every type" rule this doc opened with:
`TenantResolver` and its five implementations (`fromPathSegment`, …),
`FetchPolicy`/`RetryPolicy` (tuning parameters, not collaborators),
`ParseResult`/`Trigger` (the webhook body's id, consumed entirely inside
`Receiver` before any of the boxes above are reached), and every
`clients/heartland-types.ts` response shape besides the one (`HeartlandRecord`)
that actually leaves the package. All of them are real exports and are listed
with full signatures in (b) below.

## b) Public interface

<!-- interfaces:start -->

Everything `src/index.ts` exports, grouped exactly as that file groups them,
with real signatures. This section is the part [issue #57](https://github.com/bamherndon/Clutch/issues/57)
(not yet merged at the time of writing — see the note at the end of this
section) intends to check mechanically against `src/index.ts` in both
directions, so an entry here that is not an export is as much a bug as an
export with no entry here.

### Models

```ts
interface HeartlandItemCustomFields {
  upc?: string;
  tags?: string;
  theme?: string;
  series?: string;
  retired?: string;
  category?: string;
  department?: string;
  launch_date?: string;
  bam_category?: string;
  bricklink_id?: string;
  tax_category?: string;
  sub_department?: string;
  retirement_date?: string;
  [key: string]: unknown;
}
```

### Parsing

```ts
type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };
function parseOk<T>(value: T): ParseResult<T>;
function parseError<T>(error: string): ParseResult<T>;

interface Trigger { recordId: number }
function parseTrigger(body: string): ParseResult<Trigger>;

type UnknownRecord = Record<string, unknown>;
function isRecord(value: unknown): value is UnknownRecord;
function getString(source: UnknownRecord, key: string): string | undefined;
function getStringOrNull(source: UnknownRecord, key: string): string | null | undefined;
function getNumber(source: UnknownRecord, key: string): number | undefined;
function getNumberOrNull(source: UnknownRecord, key: string): number | null | undefined;
function getBoolean(source: UnknownRecord, key: string): boolean | undefined;
function getBooleanOrNull(source: UnknownRecord, key: string): boolean | null | undefined;
function getRecordOrNull(source: UnknownRecord, key: string): UnknownRecord | null | undefined;
```

### Handler contract — implemented by business logic, invoked by the dispatcher

```ts
type HeartlandRecord = Record<string, unknown>;

interface WebhookOutcome {
  ok: boolean;
  details?: Record<string, unknown>;
}
function toOutcome(value: WebhookOutcome | void): WebhookOutcome;

interface TransactionHandler {
  readonly name: string;
  supports?(record: HeartlandRecord): boolean;
  handleTransaction(record: HeartlandRecord, context: TenantContext): Promise<WebhookOutcome | void>;
}

interface ItemHandler {
  readonly name: string;
  supports?(record: HeartlandRecord): boolean;
  handleItemCreated(record: HeartlandRecord, context: TenantContext): Promise<WebhookOutcome | void>;
}
```

### Publishing — the receiver/dispatcher contract and its injected seam

```ts
const QUEUE_SCHEMA_VERSION = 1;
type QueueEventType = 'sales_transaction_completed' | 'item_created';

interface QueueMessage {
  schemaVersion: typeof QUEUE_SCHEMA_VERSION;
  eventType: QueueEventType;
  tenantId: string;
  recordId: number;
  record: unknown;        // the API's representation, snake_case, verbatim
  receivedAt: string;     // ISO 8601
  fetchedAt: string;      // ISO 8601
  idempotencyKey: string; // `${tenantId}:${eventType}:${recordId}`
}

interface ParkedTrigger {
  schemaVersion: typeof QUEUE_SCHEMA_VERSION;
  eventType: string;       // not narrowed — may be parked before the type is known to be ours
  tenantId: string;
  recordId?: number;       // absent when the body couldn't be parsed far enough to find one
  reason: string;
  receivedAt: string;
}

interface EventPublisher {
  publish(message: QueueMessage): Promise<void>;
  park(trigger: ParkedTrigger): Promise<void>;
}

interface QueueMessageInput {
  eventType: QueueEventType;
  tenantId: string;
  recordId: number;
  record: unknown;
  receivedAt: Date | string;
  fetchedAt: Date | string;
}
interface ParkedTriggerInput {
  eventType: string;
  tenantId: string;
  recordId?: number;
  reason: string;
  receivedAt: Date | string;
}
function buildQueueMessage(input: QueueMessageInput): QueueMessage;   // throws on an input that could not have come from a successful fetch
function buildParkedTrigger(input: ParkedTriggerInput): ParkedTrigger;
function idempotencyKeyFor(tenantId: string, eventType: string, recordId: number): string;
function parseQueueMessage(value: unknown): ParseResult<QueueMessage>; // rejects an unknown schemaVersion rather than reading what it recognizes

interface RecordingPublisherOptions {
  publishError?: unknown;
  parkError?: unknown;
}
class RecordingPublisher implements EventPublisher {
  readonly published: QueueMessage[];
  readonly parked: ParkedTrigger[];
  constructor(options?: RecordingPublisherOptions);
  publish(message: QueueMessage): Promise<void>;
  park(trigger: ParkedTrigger): Promise<void>;
  get onlyPublished(): QueueMessage;  // throws unless exactly one was published
  get onlyParked(): ParkedTrigger;    // throws unless exactly one was parked
  reset(): void;
}
```

### Tenancy

```ts
type TenantId = string;

interface TenantConfig {
  tenantId: TenantId;
  baseUrl: string;
  getToken?(): Promise<string>;
}

interface TenantContext {
  tenantId: TenantId;
  baseUrl: string;
  heartland: HeartlandApiClient;
  logger: Logger;
}

class UnknownTenantError extends Error {
  readonly attemptedTenantId: string | undefined;
  readonly knownTenantIds: TenantId[];
}

type HeartlandClientFactory = (baseUrl: string, token: string, logger: Logger) => HeartlandApiClient;

interface TenantRegistryOptions {
  logger?: Logger;
  clientFactory?: HeartlandClientFactory;
}
class TenantRegistry {
  constructor(tenants: TenantConfig[], options?: TenantRegistryOptions);
  get tenantIds(): TenantId[];
  get size(): number;
  has(tenantId: TenantId): boolean;
  get soleTenantId(): TenantId | undefined;
  context(tenantId: TenantId | undefined): Promise<TenantContext>;  // throws UnknownTenantError
  invalidate(tenantId: TenantId): void;
}

class CredentialRefusedError extends Error {
  readonly tenantId: TenantId;
  readonly method: string;
  readonly refusedWith: unknown;
}

type TenantResolver = (event: APIGatewayProxyEventV2) => TenantId | undefined;
function fromPathSegment(index?: number): TenantResolver;        // default 0
function fromPathParameter(name?: string): TenantResolver;       // default 'tenantId'
function fromHeader(name?: string): TenantResolver;               // default 'x-clutch-tenant'
function fromQueryString(name?: string): TenantResolver;          // default 'tenant'
function fixedTenant(tenantId: TenantId): TenantResolver;
function firstOf(...resolvers: TenantResolver[]): TenantResolver;
```

### Receiver entrypoint factories

```ts
interface ReceiverOptions extends DescribeEnvelopeOptions {
  tenants: TenantConfig[];
  publisher: EventPublisher;
  resolveTenant?: TenantResolver;   // required when more than one tenant is registered
  logger?: Logger;
  clientFactory?: HeartlandClientFactory;
  fetchPolicy?: FetchPolicy;
  now?: () => Date;
}

type TransactionReceiverOptions = ReceiverOptions;
function createTransactionReceiver(
  options: TransactionReceiverOptions
): (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

type ItemReceiverOptions = ReceiverOptions;
function createItemReceiver(
  options: ItemReceiverOptions
): (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

type WebhookStatus = 'accepted' | 'ignored' | 'rejected' | 'error';
interface WebhookResponseBody {
  status: WebhookStatus;
  eventType: string;
  tenantId?: string;
  recordId?: number;
  reason?: string;
  parked?: boolean;
  [key: string]: unknown;
}
function webhookResponse(body: WebhookResponseBody): APIGatewayProxyStructuredResultV2;  // always statusCode 200
```

### Fetching — the authoritative read that validates a trigger

```ts
type FetchOutcome =
  | { status: 'found'; record: unknown }
  | { status: 'not_found' }
  | { status: 'failed'; error: unknown };

interface FetchPolicy {
  attempts?: number;     // default 2
  backoffMs?: number;    // default 100, doubling
  budgetMs?: number;     // default 2000
  sleep?(ms: number): Promise<void>;
  isNotFound?(error: unknown): boolean;    // default: HTTP 404
  isRetryable?(error: unknown): boolean;   // default: connection error, timeout, 429, 5xx — never 401
}

interface RecordFetcher {
  fetch(client: HeartlandApiClient, recordId: number): Promise<FetchOutcome>;
}
function createItemFetcher(policy?: FetchPolicy): RecordFetcher;               // getInventoryItem
function createTransactionFetcher(policy?: FetchPolicy): RecordFetcher;        // getTicket, no lines
function createRecordFetchers(policy?: FetchPolicy): Record<QueueEventType, RecordFetcher>;
```

Not exported: `httpStatusOf`, the duck-typed status helper this module keeps
as a stopgap until the typed `HttpError` below fully replaces reading a status
back out of an error message. It is deliberately internal — see its own
doc comment in `src/fetching/record-fetcher.ts`.

### Envelope logging

```ts
const DEFAULT_HEADER_VALUE_ALLOWLIST: readonly string[]; // content-type, content-length, user-agent, x-amzn-trace-id

interface DescribeEnvelopeOptions {
  headerValueAllowlist?: readonly string[];
}
function describeEnvelope(
  event: APIGatewayProxyEventV2,
  options?: DescribeEnvelopeOptions
): Record<string, unknown>;
```

### Clients

```ts
interface HeartlandApiClient {
  getTicket(ticketId: number): Promise<Ticket>;
  getTicketLines(ticketId: number): Promise<TicketLinesResponse>;
  getInventoryValues(itemId: number): Promise<InventoryValuesResponse>;
  getInventoryItem(itemId: number): Promise<InventoryItem>;
  updateInventoryItem(itemId: number, updates: Partial<InventoryItem>): Promise<InventoryItem>;
  updateInventoryItemImage(itemId: number, imageUrl: string): Promise<unknown>;
  runReport<T = unknown>(reportType: string, query?: HeartlandReportQuery): Promise<T>;
  listPurchaseOrders(status: PurchaseOrderStatus, page?: number): Promise<PurchaseOrdersResponse>;
  getPurchaseOrderLines(purchaseOrderId: number): Promise<PurchaseOrderLinesResponse>;
  createReceipt(purchaseOrderId: number, locationId: number): Promise<void>;
  getReceiptByOrderId(orderId: number): Promise<Receipt>;
  addReceiptLine(receiptId: number, line: ReceiptLine): Promise<unknown>;
  createReceiptFromPurchaseOrder(purchaseOrderId: number, locationId: number): Promise<Receipt>;
  completeReceipt(receiptId: number): Promise<Receipt>;
}
class DefaultHeartlandApiClient implements HeartlandApiClient {
  constructor(baseUrl: string, token: string, logger?: Logger);
  // ... one method per line above
}
```

`getTicket`'s return type, `Ticket`, is defined in `src/clients/heartland-types.ts`
and used internally, but **is not itself exported from `src/index.ts`** —
see the note at the end of this section.

```ts
interface PaginatedResponse<T> { total: number; pages: number; results: T[] }

interface TicketLine {
  id: number;
  type: string;           // ItemLine, TaxLine, …
  item_id?: number;
  item_description?: string;
  description?: string;
  [key: string]: unknown;
}
type TicketLinesResponse = PaginatedResponse<TicketLine>;

interface InventoryValueRow {
  item_id: number;
  location_id?: number;
  qty?: number;
  qty_on_hand?: number;
  qty_committed?: number;
  qty_on_po?: number;
  qty_in_transit?: number;
  qty_available?: number;
  unit_cost?: number;
  [key: string]: unknown;
}
type InventoryValuesResponse = PaginatedResponse<InventoryValueRow>;

interface InventoryItem {
  id: number;
  description?: string;
  long_description?: string;
  cost?: number | null;
  price?: number | null;
  public_id?: string;
  default_lookup_id?: number | null;
  custom?: HeartlandItemCustomFields | null;
  [key: string]: unknown;
}

type PurchaseOrderStatus = 'pending' | 'open' | 'closed' | 'canceled';
interface PurchaseOrder {
  id: number;
  status?: string;
  receive_at_location_id?: number | null;
  created_at?: string;
  updated_at?: string;
  created_by_user_id?: number | null;
  updated_by_user_id?: number | null;
  [key: string]: unknown;
}
type PurchaseOrdersResponse = PaginatedResponse<PurchaseOrder>;

interface PurchaseOrderLine {
  id: number;
  purchase_order_id?: number;
  item_id?: number;
  qty?: number;
  unit_cost?: number | null;
  [key: string]: unknown;
}
type PurchaseOrderLinesResponse = PaginatedResponse<PurchaseOrderLine>;

interface Receipt {
  id: number;
  purchase_order_id?: number | null;
  location_id?: number | null;
  [key: string]: unknown;
}
interface ReceiptLine {
  item_id: number;
  qty: number;
  receipt_id?: number;
  unit_cost?: number | null;
}

type HeartlandReportQuery = QueryParams;
```

```ts
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

class HttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly api: string;
  readonly retryAfterMs?: number;
}
class HttpTimeoutError extends Error {
  readonly api: string;
  readonly timeoutMs: number;
  readonly method: HttpMethod;
  readonly url: string;
}

interface RetryPolicy {
  retries: number;
  baseDelayMs?: number;     // default 200
  maxDelayMs?: number;      // default 2000
  totalBudgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}
const RECEIVER_RETRY_POLICY: RetryPolicy;  // { retries: 1, baseDelayMs: 100, maxDelayMs: 400, totalBudgetMs: 3000 }
const HANDLER_RETRY_POLICY: RetryPolicy;   // { retries: 2, baseDelayMs: 500, maxDelayMs: 4000 }
const NO_RETRY: RetryPolicy;               // { retries: 0 }
const DEFAULT_TIMEOUT_MS: number;          // 10_000

interface JsonRequestOptions {
  method?: HttpMethod;
  token?: string;
  authorization?: string;
  headers?: Record<string, string>;
  body?: unknown;
  api?: string;
  timeoutMs?: number;
  retry?: RetryPolicy;       // defaults to RECEIVER_RETRY_POLICY; ignored for anything but GET
  logger?: Logger;
}
function requestJson<T>(url: string, options?: JsonRequestOptions): Promise<T>;

function isUnauthorized(err: unknown): boolean;  // HttpError with status 401 or 403
function buildUrl(baseUrl: string, pathWithQuery: string): string;

type QueryParams = Record<string, string | number | boolean | (string | number | boolean)[] | undefined>;
function buildQueryString(query: QueryParams): string;
```

### Logging

```ts
interface Logger {
  debug(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
  child(tag: string): Logger;
}
class ConsoleLogger implements Logger {
  constructor(tags?: string[], debugEnabled?: boolean);
}
class NoopLogger implements Logger {}
function safeStringify(value: unknown): string;
```

<!-- interfaces:end -->

**One gap found while verifying this section against `src/index.ts`.**
`Ticket` (`src/clients/heartland-types.ts`) is the return type of
`HeartlandApiClient.getTicket` and is the type
[05 — Extending core](05-extending.md#1-write-a-handler)'s own worked example
casts a record to (`record as unknown as Ticket`) — but it is not exported
from `src/index.ts`, so that example doesn't actually compile against the
published package: there is no `Ticket` to import. Every sibling response type
reached the same way (`TicketLine`, `InventoryItem`, `PurchaseOrder`, …) *is*
exported. [05 — Extending core](05-extending.md#3-add-a-heartland-endpoint)'s
own step 4 for adding an endpoint says to export the new type, and the PR that
added `getTicket` ([#35](https://github.com/bamherndon/Clutch/pull/35)) said
as much in its own description — it just didn't land in the `index.ts` change
that followed. I did not add the export: this task documents the surface that
exists, and an interface change needs its own task per
[CLAUDE.md](../../CLAUDE.md)'s scope rule. Flagging it here, and in the PR,
for whoever picks it up.

**On the marker.** [Issue #57](https://github.com/bamherndon/Clutch/issues/57)
owns deciding how CI finds this section and had not merged as of this writing.
I used the `<!-- interfaces:start -->` / `<!-- interfaces:end -->` comment
fence recommended to that issue. If #57 lands with a different marker, this
section needs reconciling to match — said again in the PR description so it
isn't missed.

## c) Sequence diagram — the receiver's main flow

Participants are the real collaborating types from (a), standing in for the
generic boxes in [02 — Webhook pipeline](02-webhook-pipeline.md#receiver)'s
flowchart. `Queue` and `Core DLQ` represent whatever `EventPublisher.publish`
and `.park` write to — core knows them only through that interface
([ADR-0004](adr/0004-zero-runtime-dependencies.md)).

```mermaid
sequenceDiagram
    actor HL as Heartland
    participant R as Receiver
    participant REG as TenantRegistry
    participant RF as RecordFetcher
    participant HC as HeartlandApiClient
    participant EP as EventPublisher
    participant Q as Queue
    participant DLQ as Core DLQ

    HL->>R: POST trigger (tenant path segment, body)
    R->>R: log envelope (unconditional — header names + allowlisted values)

    alt no body
        R-->>HL: 200 { status: "ignored" }
    else tenant unresolved or unknown
        note right of R: an unroutable request is a deployment<br/>mistake and is reported as itself
        R-->>HL: 200 { status: "error", reason: "unroutable" }
    else tenant known
        R->>R: parseTrigger(body) — the record id only
        alt id missing or not a usable integer
            note right of R: NOT parked — with no id there is<br/>nothing to re-fetch; the envelope log<br/>above is the forensic record
            R-->>HL: 200 { status: "error", reason: "unparseable" }
        else id parsed
            R->>REG: context(tenantId)
            alt context build fails (e.g. getToken rejects)
                note right of R: PARKED — a real trigger we could not<br/>process; dropping it would lose every<br/>event for this tenant until fixed
                R->>EP: park(trigger)
                EP->>DLQ: write
                R-->>HL: 200 { status: "error", parked: true }
            else context built
                REG-->>R: TenantContext { heartland, logger }
                R->>RF: fetch(context.heartland, recordId)
                RF->>HC: getTicket(id) / getInventoryItem(id)
                alt record does not exist (404)
                    HC-->>RF: not found
                    RF-->>R: { status: "not_found" }
                    note right of R: NOT parked, deliberately — a forged<br/>or stale trigger must not fill the DLQ
                    R-->>HL: 200 { status: "rejected" }
                else read failed after retries
                    HC-->>RF: error (5xx / timeout / connection error)
                    RF-->>R: { status: "failed", error }
                    note right of R: PARKED — the fetch is the validation;<br/>a failure here is ours, not the trigger's
                    R->>EP: park(trigger)
                    EP->>DLQ: write
                    R-->>HL: 200 { status: "error", parked: true }
                else found
                    HC-->>RF: record
                    RF-->>R: { status: "found", record }
                    R->>R: buildQueueMessage(...)
                    R->>EP: publish(message)
                    alt publish fails
                        EP--xR: throws
                        note right of R: PARKED — fetched successfully but<br/>could not hand off; same remedy as a<br/>failed fetch
                        R->>EP: park(trigger)
                        EP->>DLQ: write
                        R-->>HL: 200 { status: "error", parked: true }
                    else published
                        EP->>Q: write
                        R-->>HL: 200 { status: "accepted" }
                    end
                end
            end
        end
    end
```

Two things the diagram leaves out, by design, rather than by oversight:

- **`park()` can itself fail.** All three `parked: true` branches above call
  the same helper, and if the write to the core DLQ fails too, the receiver
  still answers 200 — now with `parked: false` — and logs a line prefixed
  `LOST EVENT`. That is the one path where an event is genuinely lost, and
  tripling the diagram to show it after every parking branch would bury it
  rather than highlight it. See `park()` in `src/lambda/receiver.ts`.
- **The dispatcher side.** This diagram stops where the receiver's
  responsibility stops — the queue and the core DLQ. What happens after a
  message is read off the queue is the dispatcher's flow, shown in
  [02 — Webhook pipeline](02-webhook-pipeline.md#dispatcher)'s flowchart;
  that package owns its own sequence diagram when it gets one
  ([issue #56](https://github.com/bamherndon/Clutch/issues/56)'s per-package
  children).

## Status

Every element above describes code that exists in `src/` today, except where
marked. Two caveats that are not per-element — they're about the whole
picture this document and the rest of the package's `design/` describe, and
belong here rather than scattered across individual claims:

- **Nothing in this repo has ever run against a real Heartland instance.**
  `cdk synth` plus `aws-cdk-lib/assertions` is the whole verification story for
  the infrastructure that would run it, and neither Lambda entry point is
  wired to a real function yet. Every sequence and class above is checked
  against `src/` and its tests, not against production traffic.
- **`GET /api/sales/tickets/{id}`'s response shape — what `Ticket` models and
  what `createTransactionFetcher` depends on — was inferred**, not observed.
  The endpoint's existence is documented at
  [dev.retail.heartland.us](https://dev.retail.heartland.us/); its response
  body is not, so `Ticket`'s fields come from the search-results shape and
  from a third party's mapping documentation
  ([PR #35](https://github.com/bamherndon/Clutch/pull/35)). The first real
  `getTicket` response is worth checking against the type by hand.
