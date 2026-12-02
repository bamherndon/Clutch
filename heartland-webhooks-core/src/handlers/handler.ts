import { TenantContext } from '../tenancy/tenant';

/**
 * A Heartland API record, exactly as the API returned it.
 *
 * `snake_case`, verbatim, unmodelled. A handler is handed the authoritative
 * record read back from Heartland
 * ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)),
 * not the webhook body that triggered the read — the body is an untrusted
 * notification and nothing past the receiver sees it.
 *
 * It stays in the API's own shape deliberately. These objects are *sent back*
 * to Heartland on updates, and translating names in both directions invites
 * field-name drift (`design/04-conventions.md`). Core also cannot usefully
 * model it: the record's shape belongs to whichever endpoint the receiver read.
 *
 * A handler that knows the shape narrows it itself, on the first line, which is
 * the honest place for that assertion:
 *
 * ```ts
 * const ticket = record as unknown as Ticket;
 * ```
 */
export type HeartlandRecord = Record<string, unknown>;

/**
 * What a handler reports back about one record.
 *
 * **Nothing consumes this synchronously.** The handler runs off a queue
 * ([ADR-0007](../../../design/adr/0007-asynchronous-processing-with-dlqs.md)),
 * long after the webhook was answered, so the outcome exists for the log line
 * and for whatever the dispatcher chooses to do with it later. It is not a
 * response body and never was seen by Heartland.
 *
 * `details` is opaque to core and is the cheapest observability a handler has.
 * The dispatcher caps its serialized size at 8 KB and replaces anything larger
 * with a truncation marker
 * ([ADR-0010](../../design/adr/0010-bound-outcome-details.md)),
 * so: summary goes in `details`, volume goes to `context.logger`.
 */
export interface WebhookOutcome {
  ok: boolean;
  details?: Record<string, unknown>;
}

/**
 * Business logic for `sales_transaction_completed` events.
 *
 * **One handler instance serves every tenant.** The record and the
 * {@link TenantContext} both arrive as arguments, so an implementation must
 * keep no per-tenant state of its own and must not read tenant configuration
 * from `process.env`. Anything tenant-varying — base URL, Heartland client,
 * logger — comes from the context. (The context will eventually be composed per
 * handler from the connectors it declares rather than being Heartland-shaped
 * for everyone; see
 * [ADR-0009](../../../design/adr/0009-handler-specific-contexts.md).)
 *
 * **The handler owns its retries.** It runs in its own Lambda with its own
 * timeout, so a patient retry belongs here rather than on the webhook's
 * synchronous path. Returning nothing — or `{ ok: true }` — means the work is
 * done and the queue message can be deleted. **Throwing is how a handler asks
 * for redelivery**, and after `maxReceiveCount` attempts that is how a record
 * reaches the handler dead-letter queue. Throw when a human needs to see the
 * record again; return `{ ok: false, details }` to report a failure that
 * retrying cannot fix.
 *
 * **Idempotency is required, not encouraged.** Queue delivery is at-least-once
 * and a replayed trigger re-fetches a real record, so the same record will be
 * handled twice
 * ([ADR-0008](../../../design/adr/0008-handlers-own-state-idempotency-recovery.md)).
 * Prefer actions that are naturally idempotent — *set* the channel quantity to
 * what Heartland says, never *adjust* it by a delta.
 */
export interface TransactionHandler {
  /** Identifies the handler in logs. */
  readonly name: string;

  /**
   * Optional filter, evaluated by the dispatcher against the full record.
   *
   * Returning false skips {@link handleTransaction} and the message is acked as
   * ignored. Must be cheap and pure: it has no context and must do no I/O.
   */
  supports?(record: HeartlandRecord): boolean;

  handleTransaction(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome | void>;
}

/**
 * Business logic for `item_created` events. Same contract as
 * {@link TransactionHandler}, including the idempotency requirement.
 */
export interface ItemHandler {
  readonly name: string;

  supports?(record: HeartlandRecord): boolean;

  handleItemCreated(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome | void>;
}

/**
 * Normalize a handler's return value, treating `void` as success.
 */
export function toOutcome(value: WebhookOutcome | void): WebhookOutcome {
  return value ?? { ok: true };
}
