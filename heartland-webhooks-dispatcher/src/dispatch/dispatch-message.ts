import { SQSRecord } from 'aws-lambda';
import {
  Logger,
  QueueMessage,
  TenantContext,
  TenantRegistry,
  isRecord,
  parseQueueMessage,
  toOutcome,
} from 'heartland-webhooks-core';
import { boundDetails } from '../logging/outcome-details';
import { BoundHandlers } from './handler-set';
import { PoisonMessage, QuarantineSink } from './poison';

/**
 * What the dispatcher did with one message, and therefore what SQS should do
 * with it.
 *
 * - `handled` — the handler ran. Delete the message.
 * - `ignored` — nothing wanted it. Delete the message; this is not a failure.
 * - `poison` — it will never parse. Delete it, having quarantined it, because
 *   retrying is pointless.
 * - `failed` — fail the message so SQS redelivers it and `maxReceiveCount`
 *   eventually moves it to the handler DLQ by redrive policy.
 */
export type MessageDisposition = 'handled' | 'ignored' | 'poison' | 'failed';

export interface MessageResult {
  messageId: string;
  disposition: MessageDisposition;
  /** Why, for anything other than a plain success. */
  reason?: string;
}

export interface MessageDispatcherOptions {
  registry: TenantRegistry;
  handlers: BoundHandlers;
  /** Already tagged `[clutch][dispatcher]`. Tenant lines come from the context. */
  logger: Logger;
  quarantine?: QuarantineSink;
  now: () => Date;
}

/**
 * Build the per-message flow: validate, resolve the tenant, filter, invoke.
 *
 * Separated from the Lambda entrypoint so the interesting decisions — poison
 * versus retry, ignored versus failed — are testable without an SQS event
 * wrapper, and so batching has nothing to do with them.
 */
export function createMessageDispatcher(
  options: MessageDispatcherOptions
): (record: SQSRecord) => Promise<MessageResult> {
  const { registry, handlers, logger, quarantine, now } = options;

  async function poison(
    record: SQSRecord,
    reason: string
  ): Promise<MessageResult> {
    const message: PoisonMessage = {
      messageId: record.messageId,
      attempt: attemptOf(record),
      reason,
      body: record.body,
      detectedAt: now().toISOString(),
    };

    // Logged before quarantining, and with the bound applied to the body: a
    // malformed message is exactly the case where something unbounded might be
    // on the other side of that string. Spread rather than nested, so an
    // oversized body reads as `truncated: true, bytes: n` on the line itself.
    logger.error(`Poison message: ${reason}`, {
      messageId: message.messageId,
      attempt: message.attempt,
      ...boundDetails({ body: record.body }).loggable,
    });

    if (!quarantine) {
      // Dropped on purpose. See QuarantineSink: the alternative is retrying
      // something that cannot succeed.
      logger.warn('No quarantine sink configured; deleting poison message', {
        messageId: message.messageId,
      });
      return { messageId: record.messageId, disposition: 'poison', reason };
    }

    try {
      await quarantine(message);
      return { messageId: record.messageId, disposition: 'poison', reason };
    } catch (err) {
      // Better a pointless redelivery than a silent drop.
      logger.error('Quarantine failed; failing the message instead', err);
      return {
        messageId: record.messageId,
        disposition: 'failed',
        reason: `quarantine failed: ${String(err)}`,
      };
    }
  }

  return async (record) => {
    const attempt = attemptOf(record);

    let body: unknown;
    try {
      body = JSON.parse(record.body);
    } catch (err) {
      return poison(record, `body is not JSON: ${String(err)}`);
    }

    // One validator, core's, which already rejects an unknown schemaVersion
    // and an unknown eventType. A second one here would drift from it.
    const parsed = parseQueueMessage(body);
    if (!parsed.ok) {
      return poison(record, parsed.error);
    }
    const message: QueueMessage = parsed.value;

    // Handlers are typed to take a JSON object; a record that is a string or
    // an array is as unreadable as a missing field, and as permanent.
    if (!isRecord(message.record)) {
      return poison(record, 'record is not a JSON object');
    }

    const handler = handlers[message.eventType];
    if (!handler) {
      // A deployment problem rather than a message problem: this dispatcher is
      // reading a queue someone is publishing an unhandled event type to.
      // Redelivery cannot fix it, so ack and say so loudly.
      logger.warn(
        `No handler configured for eventType "${message.eventType}"`,
        describe(message, attempt)
      );
      return {
        messageId: record.messageId,
        disposition: 'ignored',
        reason: `no handler for eventType "${message.eventType}"`,
      };
    }

    // The tenant comes from the envelope, not from a URL: there is no request
    // here. Same registry, same lazy memoized contexts as the receiver's.
    let context: TenantContext;
    try {
      context = await registry.context(message.tenantId);
    } catch (err) {
      // Unknown tenant or a failed token load. Both are worth a retry — the
      // first can be fixed by a deployment, the second is often transient —
      // and both are worth a DLQ entry if they persist.
      logger.error(
        `Tenant context failed for "${message.tenantId}": ${String(err)}`,
        describe(message, attempt)
      );
      return {
        messageId: record.messageId,
        disposition: 'failed',
        reason: `tenant context failed: ${String(err)}`,
      };
    }

    const described = {
      handler: handler.name,
      ...describe(message, attempt),
      staleMs: staleMs(message.fetchedAt, now()),
    };

    // supports() runs here, with the authoritative record, which is strictly
    // more than it could see in 0.1.0 where it got the webhook payload.
    if (!handler.supports(message.record)) {
      context.logger.info('Ignoring record: handler does not want it', described);
      return {
        messageId: record.messageId,
        disposition: 'ignored',
        reason: 'handler does not support this record',
      };
    }

    context.logger.info('Handling record', described);

    let outcome;
    try {
      outcome = toOutcome(await handler.handle(message.record, context));
    } catch (err) {
      // The handler owns its retries, so a throw means it has given up. Fail
      // the message and let redelivery carry it to the handler DLQ.
      context.logger.error('Handler threw', err);
      return {
        messageId: record.messageId,
        disposition: 'failed',
        reason: `handler threw: ${String(err)}`,
      };
    }

    const bounded = boundDetails(outcome.details);
    if (bounded.overflow !== undefined) {
      context.logger.debug('Full outcome details', bounded.overflow);
    }

    const line = { ...described, details: bounded.loggable };
    if (outcome.ok) {
      context.logger.info('Handled record (ok=true)', line);
    } else {
      // A controlled failure the handler does not want retried — it chose to
      // return rather than throw. Visible, acked.
      context.logger.warn('Handled record (ok=false)', line);
    }

    return { messageId: record.messageId, disposition: 'handled' };
  };
}

/**
 * Fields worth having on every line about a message.
 *
 * `attempt` and `idempotencyKey` are the pair that makes a duplicate legible:
 * a second line with the same key and `attempt: 2` is a redelivery, not two
 * events.
 */
function describe(
  message: QueueMessage,
  attempt: number
): Record<string, unknown> {
  return {
    eventType: message.eventType,
    tenantId: message.tenantId,
    recordId: message.recordId,
    idempotencyKey: message.idempotencyKey,
    attempt,
    receivedAt: message.receivedAt,
    fetchedAt: message.fetchedAt,
  };
}

/**
 * How stale the record may be: the gap between the fetch and now. Omitted
 * rather than reported as NaN when the timestamp does not parse — the envelope
 * validator already accepted it as a string, and this is a log field, not a
 * reason to fail a message.
 */
function staleMs(fetchedAt: string, at: Date): number | undefined {
  const fetched = Date.parse(fetchedAt);
  return Number.isNaN(fetched) ? undefined : at.getTime() - fetched;
}

/**
 * `ApproximateReceiveCount`, which SQS sets to 1 on first delivery.
 *
 * Approximate is good enough: it is a log field and a redelivery hint, never a
 * retry decision — `maxReceiveCount` on the redrive policy owns that.
 */
function attemptOf(record: SQSRecord): number {
  const raw = record.attributes?.ApproximateReceiveCount;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}
