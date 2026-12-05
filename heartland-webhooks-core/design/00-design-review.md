# 00 — Design review: structure, public interface, and flow

## a) Introduction

`heartland-webhooks-core` is the tenant-agnostic transport for Heartland Retail
webhooks. A webhook delivers an untrusted *trigger*, not data: the receiver
reads only the record id out of the body, fetches the authoritative record
from the Heartland REST API with that tenant's credentials, and puts the
validated record on a queue for a dispatcher to hand to business logic. The
receiver answers inside the webhook request itself and runs no handler —
`accepted` means the record is safely queued, nothing more.

Around that one responsibility, core also owns: tenant routing and credential
loading (`tenancy/`), the Heartland REST client (`clients/`), the
receiver/dispatcher queue contract (`publishing/`), the trigger-parsing and
typed-JSON-reading helpers the receiver uses on an untrusted body
(`parsing/`), and the authoritative-fetch policy that turns a trigger into a
validated record (`fetching/`).

Core contains no business logic and imports no AWS SDK. A `TransactionHandler`
or `ItemHandler` is business logic, written and injected by a tenant package;
it runs in `heartland-webhooks-dispatcher`, off the queue this package writes
to. Core never holds tenant state across invocations, never reads a
tenant-varying value from `process.env`, and never depends on a handler.

## b) Public interfaces

<!-- interfaces:start -->

Everything exported from `src/index.ts`, with real signatures, split by the
role each export plays: data that crosses into or out of core (**models**),
behaviour core exposes for a caller to call (**contract of the component**),
and the interfaces a caller must implement and inject (**incoming
interfaces**). A large share of the models are pass-through Heartland REST
response shapes and small JSON-reading helpers; those are grouped together as
utility rather than itemized alongside the types that carry the package's
actual design.

### b.a) Models

Webhook and queue data — what a trigger parses into, what the receiver
answers with, and what crosses the queue into the dispatcher or into the core
dead-letter queue:

```ts
type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };
interface Trigger { recordId: number }

type HeartlandRecord = Record<string, unknown>;
type UnknownRecord = Record<string, unknown>;

interface WebhookOutcome {
  ok: boolean;
  details?: Record<string, unknown>;
}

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

type FetchOutcome =
  | { status: 'found'; record: unknown }
  | { status: 'not_found' }
  | { status: 'failed'; error: unknown };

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
```

Tenancy data — built by `TenantRegistry`, not supplied by a caller:

```ts
type TenantId = string;

interface TenantContext {
  tenantId: TenantId;
  baseUrl: string;
  heartland: HeartlandApiClient;
  logger: Logger;
}
```

Heartland REST response types — the result of each `HeartlandApiClient`
method, `snake_case` and verbatim:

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

type QueryParams = Record<string, string | number | boolean | (string | number | boolean)[] | undefined>;
type HeartlandReportQuery = QueryParams;
```

Error types — thrown across the package boundary rather than returned:

```ts
class UnknownTenantError extends Error {
  readonly attemptedTenantId: string | undefined;
  readonly knownTenantIds: TenantId[];
}

class CredentialRefusedError extends Error {
  readonly tenantId: TenantId;
  readonly method: string;
  readonly refusedWith: unknown;
}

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
```

### b.b) Contract of the component

Receiver entrypoint factories — one per webhook event type, built on the same
shared flow:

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

function webhookResponse(body: WebhookResponseBody): APIGatewayProxyStructuredResultV2;  // always statusCode 200
```

Handler contract — the shape business logic implements, invoked by the
dispatcher rather than by core itself:

```ts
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

function toOutcome(value: WebhookOutcome | void): WebhookOutcome;
```

Fetching — the authoritative read that validates a trigger:

```ts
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

Publishing helpers and the in-memory test double for `EventPublisher`:

```ts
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

Tenancy — the registry that builds and memoizes a `TenantContext` per tenant,
and the resolvers that read a tenant id off an inbound request:

```ts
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

type TenantResolver = (event: APIGatewayProxyEventV2) => TenantId | undefined;
function fromPathSegment(index?: number): TenantResolver;        // default 0
function fromPathParameter(name?: string): TenantResolver;       // default 'tenantId'
function fromHeader(name?: string): TenantResolver;               // default 'x-clutch-tenant'
function fromQueryString(name?: string): TenantResolver;          // default 'tenant'
function fixedTenant(tenantId: TenantId): TenantResolver;
function firstOf(...resolvers: TenantResolver[]): TenantResolver;
```

Parsing utilities — reading a record id out of an untrusted body, and typed
readers for untrusted JSON more generally:

```ts
function parseOk<T>(value: T): ParseResult<T>;
function parseError<T>(error: string): ParseResult<T>;
function parseTrigger(body: string): ParseResult<Trigger>;

function isRecord(value: unknown): value is UnknownRecord;
function getString(source: UnknownRecord, key: string): string | undefined;
function getStringOrNull(source: UnknownRecord, key: string): string | null | undefined;
function getNumber(source: UnknownRecord, key: string): number | undefined;
function getNumberOrNull(source: UnknownRecord, key: string): number | null | undefined;
function getBoolean(source: UnknownRecord, key: string): boolean | undefined;
function getBooleanOrNull(source: UnknownRecord, key: string): boolean | null | undefined;
function getRecordOrNull(source: UnknownRecord, key: string): UnknownRecord | null | undefined;
```

Envelope logging — what's worth recording about an inbound request before any
parsing happens:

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

Core's own Heartland client, and the HTTP helpers underneath it:

```ts
class DefaultHeartlandApiClient implements HeartlandApiClient {
  constructor(baseUrl: string, token: string, logger?: Logger);
  // ... one method per HeartlandApiClient method, listed under incoming interfaces below
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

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
function buildQueryString(query: QueryParams): string;
```

Logging — core's own `Logger` implementations:

```ts
class ConsoleLogger implements Logger {
  constructor(tags?: string[], debugEnabled?: boolean);
}
class NoopLogger implements Logger {}
function safeStringify(value: unknown): string;
```

### b.c) Incoming interfaces

What a caller must implement and inject. This is the whole of core's design:
every tenant-varying value and every side effect reaches a handler or the
receiver through one of these five, never through `process.env` and never
read ambiently.

```ts
interface Logger {
  debug(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
  child(tag: string): Logger;
}
```

```ts
interface EventPublisher {
  publish(message: QueueMessage): Promise<void>;
  park(trigger: ParkedTrigger): Promise<void>;
}
```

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
```

```ts
interface TenantConfig {
  tenantId: TenantId;
  baseUrl: string;
  getToken?(): Promise<string>;
}
```

```ts
type HeartlandClientFactory = (baseUrl: string, token: string, logger: Logger) => HeartlandApiClient;
```

<!-- interfaces:end -->

## c) Class diagram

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
```

## d) Class diagram description

The type a reader most needs here is not any individual class — it's which
types are **caller-supplied seams** versus which ones **core owns outright**
versus which ones are **plain data that leaves the package**. Core has almost
no logic of its own; its design *is* this boundary.

**Interfaces the caller implements and injects:**

- **`Logger`** — core supplies `ConsoleLogger` and `NoopLogger` as its own two
  implementations and tests use `NoopLogger`, but a caller may inject any
  implementation.
- **`EventPublisher`** — implemented by the caller; core imports no AWS SDK
  ([ADR-0004](adr/0004-zero-runtime-dependencies.md)). `RecordingPublisher`
  stands in for it in every test.
- **`HeartlandApiClient`** — implemented by the caller in production terms:
  `DefaultHeartlandApiClient` is core's own HTTP implementation, and tests
  substitute a fake via `TenantRegistry`'s `clientFactory`.
- **`TenantConfig`** — caller-supplied, data only. `getToken` is the one
  injected behaviour on it; omit it and `context.heartland` becomes a
  stand-in that rejects every call.

**Concrete types core owns:**

- **`TenantRegistry`** holds every registered `TenantConfig` and turns a
  tenant id into a memoized `TenantContext`, building the tenant's
  `HeartlandApiClient` through `HeartlandClientFactory` and caching it for the
  process's lifetime.
- **`TenantContext`** is data *built by* the registry, not supplied by a
  caller — a tenant id, base URL, and the two injected seams
  (`HeartlandApiClient`, `Logger`) bundled for one invocation.
- **`Receiver`** is not a literal class — there is no `Receiver` export. It's
  the closure `createReceiver` returns, specialized by
  `createTransactionReceiver` / `createItemReceiver` into one Lambda
  entrypoint per event type.
- **`RecordFetcher`** is an interface, but only `createTransactionFetcher` and
  `createItemFetcher` (both core) produce one today, so it sits with the
  owned types rather than the injected ones.
- **`DefaultHeartlandApiClient`**, **`RecordingPublisher`**,
  **`ConsoleLogger`**, **`NoopLogger`** are core's own implementations of the
  four injected interfaces above — the defaults a caller gets if it doesn't
  supply its own, or (for `RecordingPublisher` and `NoopLogger`) the doubles
  every test uses.

**Types that cross the package boundary as plain data:**

- **`QueueMessage`** and **`ParkedTrigger`** are read by the dispatcher and by
  whatever reads the core DLQ respectively — see
  [02 — Webhook pipeline](02-webhook-pipeline.md#queue-message)'s versioning
  rule.
- **`HeartlandRecord`** is handed to a `TransactionHandler` / `ItemHandler`,
  which live outside this package entirely.

**Left out of the diagram for readability**, though each is a real export
with its full signature in (b): `TenantResolver` and its five implementations
(`fromPathSegment`, …) resolve a tenant id before any box above is reached;
`FetchPolicy` / `RetryPolicy` are tuning parameters passed into the owned
types above, not collaborators of their own; `ParseResult` / `Trigger` are
consumed entirely inside `Receiver` before `TenantRegistry` is called; and
every `heartland-types.ts` response shape besides `HeartlandRecord` is a
pass-through value `HeartlandApiClient` returns, not a type with behaviour of
its own.

## e) Sequence diagram — the receiver's main flow

Participants are the real collaborating types from (c), standing in for the
generic boxes in [02 — Webhook pipeline](02-webhook-pipeline.md#receiver)'s
flowchart. That flowchart spans both deployables — receiver *and* dispatcher,
queue, both DLQs — and stays the right picture for that larger scope; this
diagram goes one level deeper on the receiver half alone, with real type
names instead of generic boxes and the exact fetch/publish/park outcomes.
`Queue` and `Core DLQ` represent whatever `EventPublisher.publish` and `.park`
write to — core knows them only through that interface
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
            note right of R: NOT parked — with no id there is<br/>nothing to re-fetch. The envelope log<br/>above is the forensic record
            R-->>HL: 200 { status: "error", reason: "unparseable" }
        else id parsed
            R->>REG: context(tenantId)
            alt context build fails (e.g. getToken rejects)
                note right of R: PARKED — a real trigger we could not<br/>process. Dropping it would lose every<br/>event for this tenant until fixed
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
                    note right of R: PARKED — the fetch is the validation, so a<br/>failure here is ours, not the trigger's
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
                        note right of R: PARKED — fetched successfully but<br/>could not hand off. Same remedy as a<br/>failed fetch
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
  that package owns its own sequence diagram when it gets one.
