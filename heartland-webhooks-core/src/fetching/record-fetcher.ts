import { HeartlandApiClient } from '../clients/heartland-api-client';
import { isRecord } from '../parsing/json';
import { QueueEventType } from '../publishing/types';

/**
 * Reading the authoritative record for a trigger.
 *
 * The fetch *is* the validation ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)):
 * a trigger whose id does not resolve names nothing real and is rejected
 * without ever reaching a handler.
 */

/**
 * What one attempt at reading a record came to.
 *
 * `not_found` and `failed` are separate on purpose, and conflating them would
 * break both paths: `not_found` is the expected answer to a forged or stale
 * trigger and is simply dropped, while `failed` means *we* could not read and
 * the trigger is parked in the core DLQ for replay. Collapsed one way, forged
 * triggers would fill the DLQ; collapsed the other, a Heartland outage would
 * look like a flood of bogus ids and be discarded.
 */
export type FetchOutcome =
  | { status: 'found'; record: unknown }
  | { status: 'not_found' }
  | { status: 'failed'; error: unknown };

/**
 * Reads one event type's record. One implementation per event type; the
 * receiver picks by the endpoint that was called.
 *
 * The client is an argument rather than a constructor dependency because it is
 * tenant-varying: a fetcher is a single multi-tenant instance and takes the
 * tenant's client from the `TenantContext` on every invocation, the same rule
 * handlers follow.
 */
export interface RecordFetcher {
  fetch(client: HeartlandApiClient, recordId: number): Promise<FetchOutcome>;
}

/**
 * How hard to try. Passed in rather than imported so the receiver can hand
 * over a short budget — it is on the synchronous webhook path — while a
 * dispatcher or a backfill passes a patient one
 * ([ADR-0007](../../design/adr/0007-outbound-http-timeouts-and-retries.md), as
 * amended).
 *
 * Retrying here is safe because every record fetch is a `GET`. The per-request
 * timeout belongs to `requestJson` (#8) and is deliberately not duplicated:
 * this layer cannot abort an in-flight socket, so it bounds *attempts*, not
 * individual requests.
 */
export interface FetchPolicy {
  /** Total attempts including the first. Default 2. */
  attempts?: number;
  /** Backoff before the second attempt, doubling after that. Default 100ms. */
  backoffMs?: number;
  /**
   * Wall-clock budget for all attempts. No further attempt starts once the
   * elapsed time plus the next backoff would exceed it. Default 2000ms.
   */
  budgetMs?: number;
  /** Injected so tests do not wait on real backoff. */
  sleep?(ms: number): Promise<void>;
  /**
   * Classify an error as "the record does not exist". Defaults to HTTP 404.
   */
  isNotFound?(error: unknown): boolean;
  /**
   * Whether a failure is worth another attempt. Defaults to retrying anything
   * that is not a 4xx other than 429 — a connection error, a timeout, a 429,
   * or a 5xx. A 401 is *not* retried: reloading the tenant context on a 401 is
   * a separate concern that sits above this (#9).
   */
  isRetryable?(error: unknown): boolean;
}

const DEFAULT_ATTEMPTS = 2;
const DEFAULT_BACKOFF_MS = 100;
const DEFAULT_BUDGET_MS = 2000;

/**
 * Best-effort HTTP status of a rejected request.
 *
 * A stopgap. `requestJson` currently rejects with an `Error` whose message
 * carries the status (`HTTP 404 from Heartland API: …`), so the status can only
 * be recovered by reading it back out. The duck-typed `statusCode`/`status`
 * check comes first so that this keeps working — and gets exact — the moment
 * the typed `HttpError` of #8 lands. Importing that error here instead would
 * have coupled this component to one being built in parallel.
 */
export function httpStatusOf(error: unknown): number | undefined {
  if (isRecord(error)) {
    const status = error.statusCode ?? error.status;
    if (typeof status === 'number') {
      return status;
    }
  }

  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : undefined;
  const match = message?.match(/\bHTTP (\d{3})\b/);
  return match ? Number(match[1]) : undefined;
}

function defaultIsNotFound(error: unknown): boolean {
  return httpStatusOf(error) === 404;
}

function defaultIsRetryable(error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status === undefined) {
    // No status at all: a socket error or a timeout, both worth one more try.
    return true;
  }
  return status === 429 || status >= 500;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Build a fetcher from one read. Everything event-specific is the `read`
 * argument; the retry, classification, and outcome rules are shared so the two
 * event types cannot drift apart in how they report a failure.
 */
function fetcherFor(
  read: (client: HeartlandApiClient, recordId: number) => Promise<unknown>,
  policy: FetchPolicy = {}
): RecordFetcher {
  const attempts = policy.attempts ?? DEFAULT_ATTEMPTS;
  const backoffMs = policy.backoffMs ?? DEFAULT_BACKOFF_MS;
  const budgetMs = policy.budgetMs ?? DEFAULT_BUDGET_MS;
  const sleep = policy.sleep ?? defaultSleep;
  const isNotFound = policy.isNotFound ?? defaultIsNotFound;
  const isRetryable = policy.isRetryable ?? defaultIsRetryable;

  return {
    async fetch(client, recordId) {
      const startedAt = Date.now();

      for (let attempt = 1; ; attempt++) {
        try {
          const record = await read(client, recordId);
          if (!isRecord(record)) {
            // A 2xx that is not an object is not a record. `requestJson`
            // resolves an empty body as `{}`, so this means Heartland answered
            // with something we do not understand — our problem, not a bogus
            // id.
            return {
              status: 'failed',
              error: new Error(
                `Heartland returned no record object for id ${recordId}`
              ),
            };
          }
          return { status: 'found', record };
        } catch (error) {
          // A 404 is authoritative and never retried: asking again cannot
          // make the record exist.
          if (isNotFound(error)) {
            return { status: 'not_found' };
          }

          const backoff = backoffMs * 2 ** (attempt - 1);
          const outOfBudget = Date.now() - startedAt + backoff >= budgetMs;
          if (attempt >= attempts || outOfBudget || !isRetryable(error)) {
            return { status: 'failed', error };
          }

          await sleep(backoff);
        }
      }
    },
  };
}

/**
 * Fetcher for `item_created`.
 */
export function createItemFetcher(policy?: FetchPolicy): RecordFetcher {
  return fetcherFor((client, recordId) => client.getInventoryItem(recordId), policy);
}

/**
 * Fetcher for `sales_transaction_completed`.
 *
 * The record is the ticket alone. Lines are a second call, and they are left
 * to the handler on purpose: this runs inside the webhook request on a short
 * budget, so every extra call here doubles the latency and the failure surface
 * of *receiving*, while a handler in the dispatcher has its own patient budget
 * and the same `context.heartland` client — `getTicketLines(id)` is one line
 * there. It also keeps the queued record exactly what the API returned, which
 * is what makes it safe to round-trip back to Heartland on an update
 * (`design/02-webhook-pipeline.md`). If a handler ever needs lines on the
 * message instead, this function is the one place to add them.
 */
export function createTransactionFetcher(policy?: FetchPolicy): RecordFetcher {
  return fetcherFor((client, recordId) => client.getTicket(recordId), policy);
}

/**
 * The fetcher for an event type, so the receiver maps endpoint → fetcher
 * without a `switch` of its own.
 */
export function createRecordFetchers(
  policy?: FetchPolicy
): Record<QueueEventType, RecordFetcher> {
  return {
    sales_transaction_completed: createTransactionFetcher(policy),
    item_created: createItemFetcher(policy),
  };
}
