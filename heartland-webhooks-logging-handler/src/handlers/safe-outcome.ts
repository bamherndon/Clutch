import { Logger, WebhookOutcome } from 'heartland-webhooks-core';

/**
 * Run `body` and guarantee a {@link WebhookOutcome} comes back — never a
 * throw.
 *
 * This package runs permanently against live traffic. A handler's throw is a
 * request for SQS redelivery, and after `maxReceiveCount` attempts that puts
 * a real sales or inventory record in the handler dead-letter queue
 * (`heartland-webhooks-core/src/handlers/handler.ts`). A diagnostic tool that
 * can manufacture DLQ entries for live traffic is worse than no diagnostic,
 * so nothing here is allowed to propagate — including a failure inside the
 * logging call `body` makes, which is why the logger call to report the
 * failure is itself guarded.
 */
export function safeOutcome(
  logger: Logger,
  what: string,
  body: () => WebhookOutcome
): WebhookOutcome {
  try {
    return body();
  } catch (err) {
    try {
      logger.error(`logging handler failed while ${what}`, err);
    } catch {
      // Logging the failure must not be allowed to become a second throw.
    }
    return { ok: false, details: { error: `failed while ${what}` } };
  }
}
