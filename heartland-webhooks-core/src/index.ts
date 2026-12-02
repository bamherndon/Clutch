/**
 * heartland-webhooks-core
 *
 * Tenant-agnostic Heartland Retail webhook transport: the **receiver** that
 * turns an untrusted trigger into a validated record on a queue, plus the
 * tenancy layer, the REST client, and the queue contract the dispatcher reads.
 *
 * Business logic lives in a `TransactionHandler` / `ItemHandler`, which runs in
 * the dispatcher rather than here
 * ([ADR-0007](../design/adr/0007-asynchronous-processing-with-dlqs.md)).
 */

// Models
export { HeartlandItemCustomFields } from './model/item';

// Parsing
export { ParseResult, parseOk, parseError } from './parsing/result';
export { Trigger, parseTrigger } from './parsing/trigger';
export {
  UnknownRecord,
  isRecord,
  getString,
  getStringOrNull,
  getNumber,
  getNumberOrNull,
  getBoolean,
  getBooleanOrNull,
  getRecordOrNull,
} from './parsing/json';

// Handler contract — implemented by business logic, invoked by the dispatcher
export {
  TransactionHandler,
  ItemHandler,
  HeartlandRecord,
  WebhookOutcome,
  toOutcome,
} from './handlers/handler';

// Publishing — the receiver/dispatcher contract and its injected seam
export {
  QUEUE_SCHEMA_VERSION,
  QueueEventType,
  QueueMessage,
  ParkedTrigger,
  EventPublisher,
} from './publishing/types';
export {
  QueueMessageInput,
  ParkedTriggerInput,
  buildQueueMessage,
  buildParkedTrigger,
  idempotencyKeyFor,
} from './publishing/build-queue-message';
export { parseQueueMessage } from './publishing/queue-message-parser';
export {
  RecordingPublisher,
  RecordingPublisherOptions,
} from './publishing/recording-publisher';

// Tenancy
export {
  TenantId,
  TenantConfig,
  TenantContext,
  UnknownTenantError,
} from './tenancy/tenant';
export {
  TenantRegistry,
  TenantRegistryOptions,
  HeartlandClientFactory,
  CredentialRefusedError,
} from './tenancy/registry';
export {
  TenantResolver,
  fromPathSegment,
  fromPathParameter,
  fromHeader,
  fromQueryString,
  fixedTenant,
  firstOf,
} from './tenancy/resolver';

// Receiver entrypoint factories
export { ReceiverOptions } from './lambda/receiver';
export {
  createTransactionReceiver,
  TransactionReceiverOptions,
} from './lambda/create-transaction-receiver';
export {
  createItemReceiver,
  ItemReceiverOptions,
} from './lambda/create-item-receiver';
export {
  WebhookResponseBody,
  WebhookStatus,
  webhookResponse,
} from './lambda/response';

// Fetching — the authoritative read that validates a trigger
export {
  FetchOutcome,
  FetchPolicy,
  RecordFetcher,
  createItemFetcher,
  createTransactionFetcher,
  createRecordFetchers,
} from './fetching/record-fetcher';

// Envelope logging
export {
  DEFAULT_HEADER_VALUE_ALLOWLIST,
  DescribeEnvelopeOptions,
  describeEnvelope,
} from './logging/envelope';

// Clients
export {
  HeartlandApiClient,
  DefaultHeartlandApiClient,
} from './clients/heartland-api-client';
export {
  PaginatedResponse,
  TicketLine,
  TicketLinesResponse,
  InventoryValueRow,
  InventoryValuesResponse,
  InventoryItem,
  PurchaseOrder,
  PurchaseOrderStatus,
  PurchaseOrdersResponse,
  PurchaseOrderLine,
  PurchaseOrderLinesResponse,
  Receipt,
  ReceiptLine,
  HeartlandReportQuery,
} from './clients/heartland-types';
export {
  requestJson,
  JsonRequestOptions,
  HttpError,
  HttpTimeoutError,
  HttpMethod,
  RetryPolicy,
  RECEIVER_RETRY_POLICY,
  HANDLER_RETRY_POLICY,
  NO_RETRY,
  DEFAULT_TIMEOUT_MS,
  isUnauthorized,
  buildUrl,
  buildQueryString,
  QueryParams,
} from './clients/http';

// Logging
export {
  Logger,
  ConsoleLogger,
  NoopLogger,
  safeStringify,
} from './logging/logger';
