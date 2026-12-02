import {
  HeartlandRecord,
  TenantContext,
  TransactionHandler,
  WebhookOutcome,
} from 'heartland-webhooks-core';
import { PresenceCheck, summarizeRecord } from './record-summary';
import { safeOutcome } from './safe-outcome';

/**
 * `id`, `type`, and `status` are Heartland ticket metadata, not customer
 * data — they say "this was a Ticket, status completed," never who bought
 * anything. `Ticket` itself is not exported from core's entrypoint (it
 * documents the shape the receiver's fetch validates, not a public contract),
 * so this reads the record purely by field name rather than casting to it.
 */
const VALUE_ALLOWLIST: readonly string[] = ['id', 'type', 'status'];

/**
 * `'completed?'` is the field #39-style spelling mistakes hide in: it is
 * Heartland's own trailing-`?` boolean convention
 * (`heartland-webhooks-core/design/04-conventions.md`), easy to mistype as
 * `completed`, and checking its *presence* — never its value — answers "did
 * this key arrive the way the design assumes" without logging anything about
 * the ticket itself.
 */
const PRESENCE_CHECKS: readonly PresenceCheck[] = [
  { label: "completed?", path: ["completed?"] },
];

/**
 * Logs the shape of a `sales_transaction_completed` record without logging
 * the record. Permanent, in live — see the package README for why it exists
 * and `design/README.md` for why it stays this narrow.
 */
export class LoggingTransactionHandler implements TransactionHandler {
  readonly name = 'logging';

  // supports() is intentionally omitted: filtering nothing is the point.

  async handleTransaction(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome> {
    return safeOutcome(context.logger, 'summarizing a transaction record', () => {
      const summary = summarizeRecord(record, {
        valueAllowlist: VALUE_ALLOWLIST,
        presenceChecks: PRESENCE_CHECKS,
      });

      context.logger.info('transaction record received', summary);
      // The full record, including whatever Heartland's index signature
      // carries, only ever reaches a log at `debug` — suppressed by
      // `ConsoleLogger` unless constructed with `debugEnabled`.
      context.logger.debug('transaction record (full)', record);

      const details: Record<string, unknown> = {
        keys: summary.keys,
        values: summary.values,
        present: summary.present,
      };
      return { ok: true, details };
    });
  }
}
