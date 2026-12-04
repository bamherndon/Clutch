import {
  QUEUE_SCHEMA_VERSION,
  QueueEventType,
  QueueMessage,
  buildQueueMessage,
} from 'heartland-webhooks-core';

/**
 * Envelopes for putting messages directly on the shadow work queue, bypassing
 * the receiver — used by the poison-message test (4) and the idempotency
 * test (6), both of which need to control exactly what the dispatcher reads
 * rather than going through a real Heartland fetch.
 *
 * Built from core's own types and builder (`buildQueueMessage`,
 * `QUEUE_SCHEMA_VERSION`) per the task's instruction, rather than hand-rolled
 * JSON — so a future schema change breaks this file's compile, not its
 * runtime behaviour three weeks later.
 */

/**
 * A message that will never parse, on purpose.
 *
 * `schemaVersion + 1` rather than a literal wrong number: whatever version
 * core ships next, this is guaranteed to still be *a* version core does not
 * know, which is the only property `parseQueueMessage` actually checks.
 */
export function poisonEnvelope(): string {
  return JSON.stringify({
    schemaVersion: QUEUE_SCHEMA_VERSION + 1,
    eventType: 'sales_transaction_completed',
    tenantId: 'shadow-poison-probe',
    recordId: 1,
    record: {},
    receivedAt: new Date().toISOString(),
    fetchedAt: new Date().toISOString(),
    idempotencyKey: 'poison-probe',
  });
}

export interface SyntheticMessageInput {
  eventType: QueueEventType;
  tenantId: string;
  recordId: number;
  /** A record shaped like the real thing, for the idempotency test — it
   * never reaches Heartland, so it only has to satisfy `isRecord`. */
  record: Record<string, unknown>;
}

/**
 * A valid, well-formed `QueueMessage`, built the same way the receiver
 * builds one. Not a trigger — this skips the receiver and its Heartland
 * fetch entirely, which is the point for test 6: idempotency is a property
 * of the dispatcher and the handler, not of the receiver, so there is
 * nothing to gain from re-proving the fetch path here.
 */
export function syntheticQueueMessage(input: SyntheticMessageInput): QueueMessage {
  const now = new Date();
  return buildQueueMessage({
    eventType: input.eventType,
    tenantId: input.tenantId,
    recordId: input.recordId,
    record: input.record,
    receivedAt: now,
    fetchedAt: now,
  });
}
