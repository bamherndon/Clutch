import {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { FetchPolicy, RecordFetcher } from '../fetching/record-fetcher';
import { DescribeEnvelopeOptions, describeEnvelope } from '../logging/envelope';
import { ConsoleLogger, Logger } from '../logging/logger';
import { parseTrigger } from '../parsing/trigger';
import {
  buildParkedTrigger,
  buildQueueMessage,
} from '../publishing/build-queue-message';
import { EventPublisher, QueueEventType } from '../publishing/types';
import { HeartlandClientFactory, TenantRegistry } from '../tenancy/registry';
import { TenantResolver } from '../tenancy/resolver';
import { TenantConfig, TenantContext } from '../tenancy/tenant';
import { WebhookResponseBody, webhookResponse } from './response';

/**
 * What every receiver needs, whichever event type it serves.
 */
export interface ReceiverOptions extends DescribeEnvelopeOptions {
  /** Every Heartland instance this deployment serves. */
  tenants: TenantConfig[];
  /**
   * Where a validated record goes, and where a failed trigger is parked.
   *
   * Injected, exactly as `TenantConfig.getToken` is: core imports no AWS SDK,
   * so the deployment module supplies the SQS-backed implementation and tests
   * supply a `RecordingPublisher`
   * ([ADR-0004](../design/adr/0004-zero-runtime-dependencies.md)).
   */
  publisher: EventPublisher;
  /**
   * How to attribute a request to a tenant. Required when more than one tenant
   * is registered; defaults to the sole tenant otherwise.
   */
  resolveTenant?: TenantResolver;
  logger?: Logger;
  clientFactory?: HeartlandClientFactory;
  /**
   * How hard to try the authoritative fetch. Defaults are deliberately
   * impatient: this runs inside the webhook request, and durability comes from
   * the core DLQ rather than from retrying harder here
   * ([ADR-0007](../../../design/adr/0007-asynchronous-processing-with-dlqs.md)).
   */
  fetchPolicy?: FetchPolicy;
  /** Clock seam, for tests. */
  now?: () => Date;
}

/**
 * Build a receiver for one event type.
 *
 * Internal: a consumer adding an event type adds a factory beside
 * {@link createTransactionReceiver} rather than assembling this from outside
 * ([ADR-0001](../design/adr/0001-pipeline-over-per-event-lambdas.md)).
 *
 * The flow is fixed and the order is not arbitrary:
 *
 * 1. **Log the envelope.** Unconditional, so a request that is rejected for any
 *    later reason still leaves a trace.
 * 2. **Resolve the tenant before parsing.** An unroutable request is a
 *    deployment mistake and deserves to be reported as itself, and the tenant
 *    is a cheap string operation on the path
 *    ([ADR-0011](../design/adr/0011-tenant-id-required-in-webhook-url.md)).
 * 3. **Parse before building the context.** Extracting an id is free; building
 *    a context may load a secret.
 * 4. **Context before fetch**, necessarily — the fetch uses that tenant's
 *    credentials.
 * 5. **Fetch before publish.** The fetch *is* the validation: a trigger naming
 *    nothing real never reaches the queue
 *    ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)).
 *
 * There is no `supports()` step. It is handler code and the handler is in
 * another process now, so a routable trigger always costs a context build and a
 * fetch. That is the price of validating at the edge.
 */
function createReceiver(
  eventType: QueueEventType,
  fetcher: RecordFetcher,
  options: ReceiverOptions
): (
  event: APIGatewayProxyEventV2
) => Promise<APIGatewayProxyStructuredResultV2> {
  const rootLogger = options.logger ?? new ConsoleLogger(['clutch']);
  const { publisher, headerValueAllowlist } = options;
  const now = options.now ?? (() => new Date());

  const registry = new TenantRegistry(options.tenants, {
    logger: rootLogger,
    clientFactory: options.clientFactory,
  });

  // Misconfiguration fails at construction, which is the cheapest place to
  // find it — a cold start rather than a live webhook.
  if (registry.size === 0) {
    throw new Error(`createReceiver(${eventType}): no tenants registered`);
  }
  if (!options.resolveTenant && !registry.soleTenantId) {
    throw new Error(
      `createReceiver(${eventType}): resolveTenant is required when more ` +
        `than one tenant is registered (${registry.tenantIds.join(', ')})`
    );
  }

  // The deployable leads the tags, so a line says which process wrote it:
  // `[clutch][receiver][sales_transaction_completed]`.
  const log = rootLogger.child('receiver').child(eventType);

  return async (event) => {
    const receivedAt = timestampOf(event, now);
    const envelope = describeEnvelope(event, { headerValueAllowlist });
    log.info('Received trigger', envelope);

    const respond = (body: WebhookResponseBody) => webhookResponse(body);

    const ignored = (reason: string, extra: Record<string, unknown> = {}) => {
      log.warn(`Ignoring trigger: ${reason}`, extra);
      return respond({ status: 'ignored', eventType, reason, ...extra });
    };

    const failed = (reason: string, extra: Record<string, unknown> = {}) => {
      log.error(`Trigger failed: ${reason}`, extra);
      return respond({ status: 'error', eventType, reason, ...extra });
    };

    /**
     * Write a trigger to the core DLQ so it can be replayed by re-fetching.
     *
     * The receiver parks *explicitly* because it is not consuming a queue and
     * has no redrive policy to lean on — the asymmetry with the handler DLQ
     * that `design/02-webhook-pipeline.md` calls out.
     */
    const park = async (
      reason: string,
      tenantId: string,
      recordId: number | undefined
    ) => {
      try {
        await publisher.park(
          buildParkedTrigger({
            eventType,
            tenantId,
            recordId,
            reason,
            receivedAt,
          })
        );
        log.error(`Parked trigger: ${reason}`, { tenantId, recordId });
        return respond({
          status: 'error',
          eventType,
          tenantId,
          recordId,
          reason,
          parked: true,
        });
      } catch (parkError) {
        // The one path where an event is genuinely lost. Nothing downstream
        // will ever see it, so this line is the only record that it existed.
        log.error(
          `LOST EVENT — parking failed after: ${reason}`,
          { tenantId, recordId, parkError }
        );
        return respond({
          status: 'error',
          eventType,
          tenantId,
          recordId,
          reason,
          parked: false,
        });
      }
    };

    if (!event.body) {
      return ignored('request has no body');
    }

    const tenantId = options.resolveTenant
      ? options.resolveTenant(event)
      : registry.soleTenantId;

    if (!tenantId) {
      return failed('could not resolve a tenant from the request', {
        rawPath: event.rawPath,
        knownTenantIds: registry.tenantIds,
      });
    }
    if (!registry.has(tenantId)) {
      return failed(`unknown tenant "${tenantId}"`, {
        tenantId,
        knownTenantIds: registry.tenantIds,
      });
    }

    const parsed = parseTrigger(event.body);
    if (!parsed.ok) {
      // Not parked: with no id there is nothing to re-fetch, so a parked copy
      // would be an entry a human cannot action. The envelope log above is the
      // forensic record ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)).
      return failed(`could not parse trigger: ${parsed.error}`, { tenantId });
    }

    const { recordId } = parsed.value;

    let context: TenantContext;
    try {
      context = await registry.context(tenantId);
    } catch (err) {
      // A real trigger we could not process, so it parks rather than drops —
      // a tenant whose secret will not load is exactly the outage the DLQ
      // exists for, and dropping these would lose every event until it is
      // fixed.
      return park(
        `tenant initialization failed: ${String(err)}`,
        tenantId,
        recordId
      );
    }

    const outcome = await fetcher.fetch(context.heartland, recordId);

    if (outcome.status === 'not_found') {
      // Expected, and not our failure: a forged or stale trigger naming an id
      // that does not exist. Dropped, and deliberately not parked.
      context.logger.warn('Rejected trigger: record does not exist', {
        eventType,
        recordId,
      });
      return respond({
        status: 'rejected',
        eventType,
        tenantId,
        recordId,
        reason: 'record does not exist',
      });
    }

    if (outcome.status === 'failed') {
      return park(
        `could not read record: ${String(outcome.error)}`,
        tenantId,
        recordId
      );
    }

    const message = buildQueueMessage({
      eventType,
      tenantId,
      recordId,
      record: outcome.record,
      receivedAt,
      fetchedAt: now(),
    });

    try {
      await publisher.publish(message);
    } catch (err) {
      return park(`could not publish record: ${String(err)}`, tenantId, recordId);
    }

    context.logger.info('Accepted trigger', {
      eventType,
      recordId,
      idempotencyKey: message.idempotencyKey,
    });

    return respond({ status: 'accepted', eventType, tenantId, recordId });
  };
}

/**
 * When the trigger arrived.
 *
 * Taken from the request context when the platform supplied it, so
 * `receivedAt` → `fetchedAt` measures the receiver's own latency rather than
 * the instant this code happened to run.
 */
function timestampOf(
  event: APIGatewayProxyEventV2,
  now: () => Date
): Date {
  const epoch = event.requestContext?.timeEpoch;
  return typeof epoch === 'number' && Number.isFinite(epoch) && epoch > 0
    ? new Date(epoch)
    : now();
}

/** Internal seam for the two factories below, and for new event types. */
export { createReceiver };
