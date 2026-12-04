/**
 * heartland-webhooks-logging-handler
 *
 * A `TransactionHandler` + `ItemHandler` pair that logs the *shape* of the
 * record it receives — field names, a small allowlist of known-safe scalar
 * values, and whether a few design-critical fields are present — and never
 * the record itself. It is a permanent diagnostic, deployed in live, not a
 * short-lived debugging aid (see the issue this closes and the package
 * README).
 *
 * It does no business logic and makes no outbound calls: `supports()` is
 * omitted on both handlers, so it runs for every record of its event type.
 */
export { LoggingTransactionHandler } from './handlers/logging-transaction-handler';
export { LoggingItemHandler } from './handlers/logging-item-handler';
