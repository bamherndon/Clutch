/**
 * A message that will never parse, and where it goes.
 */

/**
 * A queue message the dispatcher could not read.
 *
 * Not a failure to be retried: an unknown `schemaVersion`, a missing field, or
 * a body that is not JSON will read exactly the same way on the tenth
 * delivery. Redelivering it burns invocations until `maxReceiveCount` and
 * delays the diagnosis by however long that takes.
 */
export interface PoisonMessage {
  /** SQS `messageId`, so the quarantined copy can be tied to the log line. */
  messageId: string;
  /** `ApproximateReceiveCount`, which for a poison message should be 1. */
  attempt: number;
  /** Why it could not be read, in human terms. */
  reason: string;
  /**
   * The raw message body, verbatim.
   *
   * Deliberately the opposite choice from `ParkedTrigger`, which omits the
   * webhook body because the body is untrusted and replay only needs an id.
   * Here the body *is* the evidence — the question a human asks is "why would
   * this not parse" — and it came from our own receiver rather than from
   * Heartland. There is nothing else to go on.
   */
  body: string;
  /** ISO 8601 — when the dispatcher gave up on it. */
  detectedAt: string;
}

/**
 * Where a poison message goes instead of being retried.
 *
 * Injected, for the reason publishing is injected in core: this package does
 * not import an AWS SDK either, so the deployment supplies the SQS send — to
 * the handler DLQ, or to a queue of its own — and tests supply an array
 * ([ADR-0004](../../../heartland-webhooks-core/design/adr/0004-zero-runtime-dependencies.md)).
 *
 * It is optional, and the default is to log the message at `error` and delete
 * it. That is data loss, which is why it is worth stating: without this seam
 * the only alternatives are losing the message quietly or retrying something
 * that cannot succeed. A deployment that cares supplies a sink.
 *
 * If the sink throws, the dispatcher fails the message instead — better a
 * pointless redelivery than a silent drop.
 */
export type QuarantineSink = (message: PoisonMessage) => Promise<void>;
