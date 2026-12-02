import { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

/**
 * What the receiver did with a trigger.
 *
 * Four terms, and the distinctions between them are the point:
 *
 * | status | Means | Where the work is |
 * | --- | --- | --- |
 * | `accepted` | record fetched and enqueued | on the queue |
 * | `ignored` | nothing to do — no body | nowhere, correctly |
 * | `rejected` | the id does not resolve; a forged or stale trigger | nowhere, correctly |
 * | `error` | *we* failed — fetch, publish, or tenant setup | the core DLQ, if parking worked |
 *
 * `rejected` stays separate from `error` because conflating them would bury the
 * one signal that distinguishes "someone is poking at the endpoint" from
 * "Heartland is down" (`design/02-webhook-pipeline.md`).
 *
 * The old `ok` status is gone. It meant "the handler ran and succeeded", and by
 * the time this response is written no handler has run at all — the work is on a
 * queue ([ADR-0007](../../../design/adr/0007-asynchronous-processing-with-dlqs.md)).
 * `accepted` is the honest version of it.
 */
export type WebhookStatus = 'accepted' | 'ignored' | 'rejected' | 'error';

/**
 * Body returned for every webhook invocation.
 *
 * Deliberately thin. It once carried `ok`, `handler`, and a handler's `details`;
 * none of those have a meaning here any more. The receiver runs no handler, so
 * there is no name to report and no outcome to echo, and `ok` was redundant
 * with {@link WebhookStatus} once "we did the work" stopped being one of the
 * answers. A handler's `details` is now a logging concern in the dispatcher
 * ([ADR-0010](../design/adr/0010-bound-outcome-details.md)).
 *
 * The index signature stays so a caller can add a field without a core change.
 */
export interface WebhookResponseBody {
  status: WebhookStatus;
  eventType: string;
  tenantId?: string;
  recordId?: number;
  /** Why the trigger was ignored or rejected, or what went wrong. */
  reason?: string;
  /**
   * Set when an `error` response has a replayable trigger in the core DLQ.
   * `false` means the park itself failed and the event is gone.
   */
  parked?: boolean;
  [key: string]: unknown;
}

/**
 * Webhook endpoints always answer HTTP 200.
 *
 * Heartland retries and eventually disables endpoints that return errors, so
 * failures are reported in the body and in CloudWatch rather than by status
 * code ([ADR-0002](../design/adr/0002-always-200.md)). The `status` field is
 * what callers and tests should assert on.
 */
export function webhookResponse(
  body: WebhookResponseBody
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}
