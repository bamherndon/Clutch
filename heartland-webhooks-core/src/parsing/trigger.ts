import { getNumber, isRecord } from './json';
import { ParseResult, parseError, parseOk } from './result';

/**
 * Everything core reads out of a webhook body.
 *
 * A webhook is a trigger, not data: the body is unauthenticated and the
 * authoritative record is read from the Heartland API instead
 * ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)).
 * The record id is the only field worth taking from it, because it is the only
 * field the fetch needs — and the fetch is what decides whether the trigger was
 * real.
 *
 * The event type is not here: it comes from which endpoint was called, and the
 * tenant comes from the URL ([ADR-0011](../../design/adr/0011-tenant-id-required-in-webhook-url.md)).
 * Neither is something an untrusted body gets to assert.
 */
export interface Trigger {
  recordId: number;
}

/**
 * Read the record id out of a webhook body.
 *
 * One parser serves both event types: a `sales_transaction_completed` body and
 * an `item_created` body each carry a numeric `id` at the top level, and
 * nothing else about them is read. Deliberately tiny — the rich camelCase
 * normalization the payload parsers used to do fed handlers that now consume
 * the API's representation instead.
 *
 * Non-throwing, like every parser here: a malformed body is a routine thing for
 * an open endpoint to receive, to be logged and answered rather than unwound
 * through the entrypoint ([ADR-0006](../../design/adr/0006-parse-results-not-exceptions.md)).
 *
 * Each rejection reason is its own string, because they mean different things
 * operationally: bad JSON and a wrong-typed body suggest something other than
 * Heartland is calling the endpoint, while a missing id would mean Heartland
 * changed its payload.
 */
export function parseTrigger(body: string): ParseResult<Trigger> {
  let raw: unknown;
  try {
    raw = JSON.parse(body) as unknown;
  } catch (err) {
    return parseError(`invalid JSON: ${String(err)}`);
  }

  if (!isRecord(raw)) {
    return parseError('trigger is not an object');
  }

  const recordId = getNumber(raw, 'id');
  if (recordId === undefined) {
    return parseError('trigger is missing a numeric id');
  }

  // JSON numbers are not all usable ids: `1e999` parses to `Infinity` and
  // `1.5` is not a record, and both would be interpolated into a request URL
  // as-is. Reject them here rather than asking Heartland about them.
  if (!Number.isSafeInteger(recordId) || recordId <= 0) {
    return parseError(`trigger id is not a positive integer: ${recordId}`);
  }

  return parseOk({ recordId });
}
