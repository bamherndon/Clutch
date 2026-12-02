import * as https from 'https';
import { Logger, NoopLogger } from '../logging/logger';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * A non-2xx response, carrying the status as a field rather than only inside
 * the message.
 *
 * The status has to be inspectable: the retry loop below needs it to tell a 429
 * from a 422, and `TenantRegistry` needs it to recognize the 401 that means a
 * token was rotated (ADR-0008). Parsing it back out of a message string would
 * put the same regex in two places and break the first time a message changed.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly api: string,
    /** `Retry-After`, normalized to milliseconds, when the server sent one. */
    readonly retryAfterMs?: number
  ) {
    super(`HTTP ${status} from ${api}: ${body}`);
    this.name = 'HttpError';
  }
}

/**
 * A request abandoned because it exceeded its own budget.
 *
 * Distinct from a socket error on purpose: "task timed out" with no attribution
 * is the failure ADR-0007 set out to remove, so the message names the API, the
 * budget, and the endpoint that consumed it.
 */
export class HttpTimeoutError extends Error {
  constructor(
    readonly api: string,
    readonly timeoutMs: number,
    readonly method: HttpMethod,
    readonly url: string
  ) {
    super(`${api} did not respond within ${timeoutMs}ms: ${method} ${url}`);
    this.name = 'HttpTimeoutError';
  }
}

/**
 * How hard a caller wants a failed read retried.
 *
 * A policy rather than a constant because the two call sites have opposite
 * needs: the receiver sits on Heartland's synchronous webhook call and must
 * fail fast, while a dispatcher consuming the queue can afford to wait. See
 * {@link RECEIVER_RETRY_POLICY} and {@link HANDLER_RETRY_POLICY}.
 */
export interface RetryPolicy {
  /** Attempts after the first. `0` disables retry entirely. */
  retries: number;
  /** First backoff, doubled each subsequent attempt. Default 200ms. */
  baseDelayMs?: number;
  /** Ceiling on any single backoff. Default 2000ms. */
  maxDelayMs?: number;
  /**
   * Wall-clock ceiling on the whole call — every attempt plus every backoff.
   *
   * This is the number that matters on the synchronous path, so it also clamps
   * each attempt's own timeout: a 2s budget with a 10s per-request timeout
   * would otherwise never be enforced, because the first attempt could outlast
   * the budget on its own.
   */
  totalBudgetMs?: number;
  /** Injected so tests do not wait on real backoff. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected jitter source in [0, 1). Defaults to `Math.random`. */
  random?: () => number;
}

/**
 * Fail fast. For anything on the synchronous webhook path.
 *
 * The receiver's job is to park or enqueue, not to out-wait Heartland: the
 * system-level ADR-0007 moved durability to the queue and the dead-letter
 * queues, so an endpoint that spends 30s retrying is a worse citizen than one
 * that gives up in two attempts and parks the trigger.
 */
export const RECEIVER_RETRY_POLICY: RetryPolicy = {
  retries: 1,
  baseDelayMs: 100,
  maxDelayMs: 400,
  totalBudgetMs: 3000,
};

/** Patient retries, for work already off the synchronous path. */
export const HANDLER_RETRY_POLICY: RetryPolicy = {
  retries: 2,
  baseDelayMs: 500,
  maxDelayMs: 4000,
};

/** One attempt, no backoff. The honest default for a test. */
export const NO_RETRY: RetryPolicy = { retries: 0 };

/**
 * Per-request budget when the caller names none.
 *
 * Note this is the *request* ceiling, not the call ceiling: a policy carrying
 * `totalBudgetMs` clamps it further, which is why the default policy's 3s
 * budget — not this number — is what bounds a default call.
 */
export const DEFAULT_TIMEOUT_MS = 10_000;

export interface JsonRequestOptions {
  method?: HttpMethod;
  /** Bearer token. Mutually exclusive with `authorization`. */
  token?: string;
  /** Full pre-built Authorization header, for non-Bearer schemes (e.g. OAuth 1.0a). */
  authorization?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Label used in error messages, e.g. "Heartland API". */
  api?: string;
  /** Per-request budget. Defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Retry policy for this call. Defaults to {@link RECEIVER_RETRY_POLICY} —
   * the bounded one, so a caller that has not thought about its budget gets
   * the choice that cannot hold an invocation open. Its 3s total budget
   * therefore also caps a default call; pass {@link HANDLER_RETRY_POLICY}, or
   * any policy without `totalBudgetMs`, to get the full `timeoutMs`.
   *
   * Ignored for anything but `GET`; see {@link requestJson}.
   */
  retry?: RetryPolicy;
  /** Optional, for a line explaining why a call is being retried. */
  logger?: Logger;
}

/**
 * Single HTTPS+JSON request helper used by every client in this package.
 *
 * Resolves with the parsed body (`{}` when empty) on 2xx. Rejects with
 * {@link HttpError} on any other status and {@link HttpTimeoutError} when the
 * request outlives its budget, so both stay diagnosable from one log line.
 *
 * **Only `GET` is retried.** Not because writes are slower, but because
 * `POST /api/purchasing/receipts` and `POST .../lines` each create a record
 * with no caller-supplied dedupe key: retrying one that was in fact applied
 * silently doubles a receipt line, and a duplicate line is worse than a
 * missing one because the missing one gets reported. At-least-once queue
 * delivery makes this stricter rather than looser — a handler may already be
 * re-running writes it half-finished.
 *
 * 401 and 403 are never retried here either. That recovery needs a fresh
 * token, which only `TenantRegistry` can load (ADR-0008), and the two
 * mechanisms must not both fire.
 */
export function requestJson<T>(
  url: string,
  options: JsonRequestOptions = {}
): Promise<T> {
  const {
    method = 'GET',
    token,
    authorization,
    headers = {},
    body,
    api = 'API',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retry = RECEIVER_RETRY_POLICY,
    logger = new NoopLogger(),
  } = options;

  if (token && authorization) {
    return Promise.reject(
      new Error('requestJson: pass either `token` or `authorization`, not both')
    );
  }

  const authHeader = authorization ?? (token ? `Bearer ${token}` : undefined);
  const payload = body === undefined ? undefined : JSON.stringify(body);

  const requestHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(authHeader ? { Authorization: authHeader } : {}),
    ...(payload !== undefined
      ? { 'Content-Length': Buffer.byteLength(payload).toString() }
      : {}),
    ...headers,
  };

  return withRetries<T>({
    attempt: (attemptTimeoutMs) =>
      sendOnce<T>(url, method, requestHeaders, payload, api, attemptTimeoutMs),
    // A write carries no retries whatever the caller passed.
    policy: method === 'GET' ? retry : NO_RETRY,
    timeoutMs,
    api,
    method,
    url,
    logger,
  });
}

interface RetryLoop<T> {
  attempt: (timeoutMs: number) => Promise<T>;
  policy: RetryPolicy;
  timeoutMs: number;
  api: string;
  method: HttpMethod;
  url: string;
  logger: Logger;
}

async function withRetries<T>(loop: RetryLoop<T>): Promise<T> {
  const {
    retries,
    baseDelayMs = 200,
    maxDelayMs = 2000,
    totalBudgetMs,
    sleep = defaultSleep,
    random = Math.random,
  } = loop.policy;

  const startedAt = Date.now();
  const remaining = (): number =>
    totalBudgetMs === undefined
      ? Number.POSITIVE_INFINITY
      : totalBudgetMs - (Date.now() - startedAt);

  for (let attempt = 0; ; attempt += 1) {
    // Never hand an attempt more time than the call as a whole has left; 1ms
    // rather than 0 so an exhausted budget still produces a timeout error
    // naming the endpoint instead of an immediate, unattributed abort.
    const attemptTimeoutMs = Math.max(1, Math.min(loop.timeoutMs, remaining()));

    try {
      return await loop.attempt(attemptTimeoutMs);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) {
        throw err;
      }

      const delayMs = backoffFor(err, {
        attempt,
        baseDelayMs,
        maxDelayMs,
        random,
      });

      // Sleeping past the budget only delays the same failure.
      if (delayMs >= remaining()) {
        throw err;
      }

      loop.logger.warn(
        `Retrying ${loop.method} ${loop.url} after ${delayMs}ms`,
        {
          api: loop.api,
          attempt: attempt + 1,
          of: retries,
          reason: err instanceof Error ? err.message : String(err),
        }
      );
      await sleep(delayMs);
    }
  }
}

/**
 * Retry a failure that a second attempt could plausibly survive.
 *
 * 429 and 5xx are the server asking for or admitting a transient problem, and
 * a timeout or dropped connection says nothing happened yet. Every other 4xx
 * is a verdict on the request itself and will not improve. An unparseable 2xx
 * body is deterministic too — that response came back, it is just not JSON.
 */
function isRetryable(err: unknown): boolean {
  if (err instanceof HttpError) {
    return err.status === 429 || err.status >= 500;
  }
  if (err instanceof HttpTimeoutError) {
    return true;
  }
  if (err instanceof SyntaxError) {
    return false;
  }
  return err instanceof Error;
}

interface BackoffInputs {
  attempt: number;
  baseDelayMs: number;
  maxDelayMs: number;
  random: () => number;
}

/**
 * Exponential backoff with equal jitter, or the server's own `Retry-After`
 * when it sent one and it is shorter.
 *
 * Jitter is half-fixed rather than full so a retry never fires at ~0ms, which
 * is indistinguishable from not backing off at all. `Retry-After` is honored
 * only when it is the smaller number: a server asking for 120s on the
 * synchronous path is better answered by failing and letting the queue retry.
 */
function backoffFor(err: unknown, inputs: BackoffInputs): number {
  const exponential = Math.min(
    inputs.maxDelayMs,
    inputs.baseDelayMs * 2 ** inputs.attempt
  );
  const jittered = Math.round(
    exponential / 2 + inputs.random() * (exponential / 2)
  );

  const retryAfterMs =
    err instanceof HttpError ? err.retryAfterMs : undefined;
  if (retryAfterMs !== undefined && retryAfterMs < jittered) {
    return retryAfterMs;
  }
  return jittered;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One HTTPS request. Knows nothing about retry.
 */
function sendOnce<T>(
  url: string,
  method: HttpMethod,
  headers: Record<string, string>,
  payload: string | undefined,
  api: string,
  timeoutMs: number
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      action();
    };

    const req = https.request(url, { method, headers }, (res) => {
      if (!res) {
        settle(() => reject(new Error(`No response from ${api}`)));
        return;
      }

      let data = '';
      res.on('data', (chunk: Buffer | string) => {
        data += chunk.toString();
      });
      res.on('end', () => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          settle(() =>
            reject(
              new HttpError(
                statusCode,
                data,
                api,
                retryAfterMs(res.headers['retry-after'])
              )
            )
          );
          return;
        }
        settle(() => {
          try {
            resolve((data ? JSON.parse(data) : {}) as T);
          } catch (err) {
            reject(err);
          }
        });
      });
    });

    // Inactivity timeout plus an explicit destroy: without the destroy the
    // socket is merely reported idle and the request keeps hanging.
    req.setTimeout(timeoutMs, () => {
      settle(() => {
        req.destroy();
        reject(new HttpTimeoutError(api, timeoutMs, method, url));
      });
    });

    req.on('error', (err) => settle(() => reject(err)));
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * `Retry-After` in milliseconds. The header is either delta-seconds or an
 * HTTP-date (RFC 9110), and Heartland has been seen to send the first.
 */
function retryAfterMs(
  header: string | string[] | undefined
): number | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) {
    return undefined;
  }

  const seconds = Number(value.trim());
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }

  const date = Date.parse(value);
  if (Number.isNaN(date)) {
    return undefined;
  }
  return Math.max(0, date - Date.now());
}

/**
 * True when a failure means the credential was refused, which is the one
 * status that recovers by reloading a token rather than by waiting.
 */
export function isUnauthorized(err: unknown): boolean {
  return (
    err instanceof HttpError && (err.status === 401 || err.status === 403)
  );
}

/**
 * Join a base URL and a path+query, tolerating slashes on either side.
 */
export function buildUrl(baseUrl: string, pathWithQuery: string): string {
  const trimmedBase = baseUrl.replace(/\/+$/, '');
  const trimmedPath = pathWithQuery.startsWith('/')
    ? pathWithQuery
    : `/${pathWithQuery}`;
  return `${trimmedBase}${trimmedPath}`;
}

type QueryValue = string | number | boolean;
export type QueryParams = Record<
  string,
  QueryValue | QueryValue[] | undefined
>;

/**
 * Build a query string, repeating the key for array values (`k=1&k=2`) as
 * Heartland's reporting API expects.
 */
export function buildQueryString(query: QueryParams): string {
  const params: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const arrayValue of value) {
        params.push(
          `${encodeURIComponent(key)}=${encodeURIComponent(String(arrayValue))}`
        );
      }
      continue;
    }
    params.push(
      `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`
    );
  }
  return params.join('&');
}
