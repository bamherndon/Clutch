import { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import {
  ConsoleLogger,
  HeartlandClientFactory,
  Logger,
  TenantConfig,
  TenantRegistry,
} from 'heartland-webhooks-core';
import { createMessageDispatcher } from './dispatch-message';
import { DispatcherHandlerSet, bindHandlers } from './handler-set';
import { QuarantineSink } from './poison';

export interface DispatcherOptions {
  /**
   * The business logic, keyed by the event type it handles. One instance per
   * event type serves every tenant: each invocation is handed a
   * `TenantContext` and must hold no per-tenant state.
   */
  handlers: DispatcherHandlerSet;
  /** Every Heartland instance this deployment serves. */
  tenants: TenantConfig[];
  /**
   * Root logger. Defaults to `[clutch]`; the dispatcher adds its own tag, and
   * the tenancy layer adds the tenant, so lines read
   * `[clutch][dispatcher][bamherndon]`.
   */
  logger?: Logger;
  clientFactory?: HeartlandClientFactory;
  /** Where messages that will never parse go. See {@link QuarantineSink}. */
  quarantine?: QuarantineSink;
  /**
   * Report failures per message instead of failing the whole batch.
   *
   * Only turn this on when the event source mapping sets
   * `functionResponseTypes: ['ReportBatchItemFailures']`. If it does not, SQS
   * reads a normal return as "the whole batch succeeded" and deletes the
   * failures too — which is the one outcome worth never risking, so the
   * default is to throw and let the whole batch be redelivered. At the batch
   * size of one this design assumes, the two behave identically.
   */
  reportBatchItemFailures?: boolean;
  /** Clock seam, for tests. */
  now?: () => Date;
}

/**
 * Build the Lambda entrypoint that consumes the work queue.
 *
 * The receiver answered Heartland long ago; this is where the work actually
 * happens ([02 — Webhook pipeline](https://github.com/bamherndon/Clutch/blob/main/heartland-webhooks-core/design/02-webhook-pipeline.md#dispatcher)).
 * Each message is validated, attributed to the tenant named in its envelope,
 * offered to the handler's `supports()`, and then handled — with failure
 * expressed by failing the message so SQS redelivery carries it to the handler
 * DLQ.
 *
 * @example
 * export const handler = createDispatcherLambda({
 *   handlers: {
 *     sales_transaction_completed: new InventoryCheckHandler({ groupMe }),
 *   },
 *   tenants: [
 *     {
 *       tenantId: 'bamherndon',
 *       baseUrl: 'https://bamherndon.retail.heartland.us',
 *       getToken: () => loadToken('bamherndon'),
 *     },
 *   ],
 *   quarantine: sendToDeadLetterQueue,
 * });
 */
export function createDispatcherLambda(
  options: DispatcherOptions
): (event: SQSEvent) => Promise<SQSBatchResponse> {
  const handlers = bindHandlers(options.handlers);
  const configured = Object.keys(handlers);

  // Both of these are wiring mistakes, and a cold-start throw is the cheapest
  // place to find them — a dispatcher with nothing to dispatch to would
  // otherwise quietly ack a queue into the void.
  if (configured.length === 0) {
    throw new Error('createDispatcherLambda: no handlers configured');
  }
  if (options.tenants.length === 0) {
    throw new Error('createDispatcherLambda: no tenants registered');
  }

  const logger = (options.logger ?? new ConsoleLogger(['clutch'])).child(
    'dispatcher'
  );
  const registry = new TenantRegistry(options.tenants, {
    logger,
    clientFactory: options.clientFactory,
  });
  const dispatch = createMessageDispatcher({
    registry,
    handlers,
    logger,
    quarantine: options.quarantine,
    now: options.now ?? (() => new Date()),
  });

  return async (event) => {
    const batchItemFailures: SQSBatchItemFailure[] = [];

    // Sequential on purpose. The batch size this is deployed with is one, and
    // where it is not, serializing keeps one invocation from multiplying its
    // own call rate against Heartland.
    for (const record of event.Records ?? []) {
      const result = await dispatch(record);
      if (result.disposition === 'failed') {
        batchItemFailures.push({ itemIdentifier: result.messageId });
      }
    }

    if (batchItemFailures.length === 0) {
      return { batchItemFailures: [] };
    }

    if (options.reportBatchItemFailures) {
      return { batchItemFailures };
    }

    // Throwing fails every message in the batch, including ones that
    // succeeded. That is safe — handlers are required to be idempotent — and
    // it is the only behaviour that cannot silently delete a failure when
    // partial batch responses are not enabled on the event source.
    throw new Error(
      `Dispatcher failed ${batchItemFailures.length} of ${event.Records.length} ` +
        `message(s): ${batchItemFailures
          .map((failure) => failure.itemIdentifier)
          .join(', ')}`
    );
  };
}
