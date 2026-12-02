import {
  HeartlandRecord,
  ItemHandler,
  TenantContext,
  WebhookOutcome,
} from 'heartland-webhooks-core';
import { PresenceCheck, summarizeRecord } from './record-summary';
import { safeOutcome } from './safe-outcome';

/**
 * Only `id` — an internal Heartland item id, not a description, price, or
 * cost. The diagnostic question this package answers is "did the record
 * arrive with the shape we expect," which the key *names* in `info` already
 * answer; `id` is the one value worth correlating against a specific item
 * without logging anything a merchandiser would consider sensitive.
 */
const VALUE_ALLOWLIST: readonly string[] = ['id'];

/**
 * `custom.sub_department` is the field #39 corrected from a camelCase guess
 * to Heartland's real `snake_case` spelling — by reasoning about the API,
 * never by observing a response, because no response has ever been logged.
 * Checking its presence (not its value) is exactly the evidence that would
 * have caught the original bug without needing a customer's data.
 */
const PRESENCE_CHECKS: readonly PresenceCheck[] = [
  { label: 'custom.sub_department', path: ['custom', 'sub_department'] },
];

/**
 * Logs the shape of an `item_created` record without logging the record.
 * Same design as {@link LoggingTransactionHandler}; see that file and the
 * package README for the reasoning.
 */
export class LoggingItemHandler implements ItemHandler {
  readonly name = 'logging';

  // supports() is intentionally omitted: filtering nothing is the point.

  async handleItemCreated(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome> {
    return safeOutcome(context.logger, 'summarizing an item record', () => {
      const summary = summarizeRecord(record, {
        valueAllowlist: VALUE_ALLOWLIST,
        presenceChecks: PRESENCE_CHECKS,
      });

      context.logger.info('item record received', summary);
      context.logger.debug('item record (full)', record);

      const details: Record<string, unknown> = {
        keys: summary.keys,
        values: summary.values,
        present: summary.present,
      };
      return { ok: true, details };
    });
  }
}
