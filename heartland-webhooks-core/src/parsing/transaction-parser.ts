import { HeartlandTransaction } from '../model/transaction';
import { isRecord, getNumber } from './json';
import { ParseResult, parseError, parseOk } from './result';

/**
 * Parse a `sales_transaction_completed` webhook body.
 *
 * Heartland sends the transaction fields we care about at the top level and we
 * keep the rest verbatim, so this validates the required `id` and otherwise
 * passes the payload through.
 *
 * @deprecated Retired by [ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md):
 * passing an unauthenticated body through as data is exactly what that ADR
 * stopped. Use {@link parseTrigger} and fetch the record.
 *
 * It survives only because the synchronous
 * `src/lambda/create-transaction-lambda.ts` still calls it. Delete this file,
 * its test, and its `src/index.ts` export together with that entrypoint (#30).
 */
export function parseTransactionBody(
  body: string
): ParseResult<HeartlandTransaction> {
  let raw: unknown;
  try {
    raw = JSON.parse(body) as unknown;
  } catch (err) {
    return parseError(`invalid JSON: ${String(err)}`);
  }

  if (!isRecord(raw)) {
    return parseError('payload is not an object');
  }

  const id = getNumber(raw, 'id');
  if (typeof id !== 'number') {
    return parseError('payload is missing a numeric id');
  }

  return parseOk(raw as unknown as HeartlandTransaction);
}
