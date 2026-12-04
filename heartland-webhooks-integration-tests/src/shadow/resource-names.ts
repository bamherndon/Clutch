import { WebhookEvent, tenantLogicalId } from 'heartland-webhooks-infrastructure';
import { StackOutputs, requireOutput } from './stack-outputs';

/**
 * Every physical resource this package needs, read from `StackOutputs` —
 * never hardcoded, never passed in by hand.
 *
 * `WebhookPipeline.addOutputs` (heartland-webhooks-infrastructure) is the
 * producer of the three queue URLs and of one `WebhookUrl<Tenant><Event>`
 * output per tenant/event pair; this module is the one place that knows
 * those output key spellings, so a rename on either side has exactly one
 * place to fix on this side.
 */

export function workQueueUrl(outputs: StackOutputs): string {
  return requireOutput(outputs, 'WorkQueueUrl', 'the webhook work queue');
}

export function coreDeadLetterQueueUrl(outputs: StackOutputs): string {
  return requireOutput(
    outputs,
    'CoreDeadLetterQueueUrl',
    'the core DLQ — parked triggers the receiver could not fetch or publish'
  );
}

export function handlerDeadLetterQueueUrl(outputs: StackOutputs): string {
  return requireOutput(
    outputs,
    'HandlerDeadLetterQueueUrl',
    'the handler DLQ — records a handler could not act on'
  );
}

/**
 * The shadow tenant's reserved Heartland secret (#51's
 * `heartlandSecretPath`/`HeartlandSecretArn`). Nothing populates or reads it
 * yet — the real receiver entry point (#30) is what will — so this is only
 * useful today as the lever test 5 (core DLQ via a bad credential) needs;
 * see `tests/integration/core-dlq.test.ts` for why that test is still
 * deferred even with this output available.
 */
export function heartlandSecretArn(outputs: StackOutputs): string {
  return requireOutput(
    outputs,
    'HeartlandSecretArn',
    "the shadow tenant's reserved Heartland credential secret"
  );
}

/**
 * The registered (CloudFront-fronted, when the edge is enabled) webhook URL
 * for one tenant/event pair.
 *
 * Reconstructs the output key `WebhookPipeline.addOutputs` builds:
 * `WebhookUrl${tenantLogicalId(tenantId)}${capitalize(event)}`. `capitalize`
 * is three lines and not exported, so it is repeated here rather than
 * depending on an internal path into the infrastructure package — see
 * `design/README.md` for why a drift here is cheap to detect (the output
 * lookup fails loudly, naming every output that *does* exist).
 */
export function webhookUrl(
  outputs: StackOutputs,
  tenantId: string,
  event: WebhookEvent
): string {
  const key = `WebhookUrl${tenantLogicalId(tenantId)}${capitalize(event)}`;
  return requireOutput(
    outputs,
    key,
    `the registered webhook URL for tenant "${tenantId}", event "${event}"`
  );
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
