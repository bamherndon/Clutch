jest.mock('https');

import { EventEmitter } from 'events';
import * as https from 'https';
import {
  HANDLER_RETRY_POLICY,
  HttpError,
  HttpTimeoutError,
  NO_RETRY,
  RetryPolicy,
  isUnauthorized,
  requestJson,
} from '../../src/clients/http';

const mockedRequest = https.request as unknown as jest.Mock;

/**
 * Exercises the single shared HTTP path by standing in for `https.request`.
 * Everything in this package funnels through it, so its status-code,
 * JSON-parsing, timeout, and retry behavior is worth pinning down directly.
 */

interface FakeResponse {
  statusCode?: number;
  chunks?: string[];
  headers?: Record<string, string>;
}

/** `'hang'` stands in for a socket that goes quiet and trips the timeout. */
type ScriptedOutcome = FakeResponse | Error | 'hang';

class FakeRequest extends EventEmitter {
  readonly written: string[] = [];
  ended = false;
  wasDestroyed = false;
  timeoutMs?: number;
  timeoutHandler?: () => void;

  setTimeout(ms: number, handler: () => void): this {
    this.timeoutMs = ms;
    this.timeoutHandler = handler;
    return this;
  }

  destroy(): void {
    this.wasDestroyed = true;
  }

  write(chunk: string): void {
    this.written.push(chunk);
  }

  end(): void {
    this.ended = true;
  }
}

let requests: FakeRequest[] = [];
let lastUrl: string | undefined;
let lastOptions: https.RequestOptions | undefined;

const lastRequest = (): FakeRequest => requests[requests.length - 1];

/**
 * Script one outcome per attempt; the final entry repeats, so a single
 * argument describes a server that always answers the same way.
 */
function mockHttps(...script: ScriptedOutcome[]): void {
  mockedRequest.mockImplementation(
    (
      url: string,
      options: https.RequestOptions,
      callback: (res: EventEmitter & { statusCode?: number }) => void
    ) => {
      lastUrl = url;
      lastOptions = options;
      const req = new FakeRequest();
      const outcome = script[Math.min(requests.length, script.length - 1)];
      requests.push(req);

      // Deliver asynchronously, as the real client does.
      setImmediate(() => {
        if (outcome === 'hang') {
          req.timeoutHandler?.();
          return;
        }
        if (outcome instanceof Error) {
          req.emit('error', outcome);
          return;
        }
        const res = new EventEmitter() as EventEmitter & {
          statusCode?: number;
          headers?: Record<string, string>;
        };
        res.statusCode = outcome.statusCode ?? 200;
        res.headers = outcome.headers ?? {};
        callback(res);
        for (const chunk of outcome.chunks ?? []) {
          res.emit('data', chunk);
        }
        res.emit('end');
      });

      return req;
    }
  );
}

/** A policy that records its backoffs instead of waiting them out. */
function recordingPolicy(
  overrides: Partial<RetryPolicy> = {}
): { policy: RetryPolicy; slept: number[] } {
  const slept: number[] = [];
  return {
    slept,
    policy: {
      retries: 2,
      baseDelayMs: 100,
      // No jitter, so the asserted delay is the computed one.
      random: () => 0,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
      ...overrides,
    },
  };
}

beforeEach(() => {
  mockedRequest.mockReset();
  requests = [];
});

describe('requestJson', () => {
  it('resolves the parsed body on 2xx', async () => {
    mockHttps({ statusCode: 200, chunks: ['{"id":', '7}'] });

    await expect(
      requestJson<{ id: number }>('https://x.test/api', { token: 'tok' })
    ).resolves.toEqual({ id: 7 });
  });

  it('resolves an empty object when the body is empty', async () => {
    mockHttps({ statusCode: 204, chunks: [] });
    await expect(requestJson('https://x.test/api')).resolves.toEqual({});
  });

  it('sends a bearer Authorization header', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api', { token: 'tok' });

    expect(lastUrl).toBe('https://x.test/api');
    expect(lastOptions?.headers).toMatchObject({
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
    });
  });

  it('passes a pre-built Authorization header through unchanged', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api', {
      authorization: 'OAuth oauth_consumer_key="k"',
    });

    expect(lastOptions?.headers).toMatchObject({
      Authorization: 'OAuth oauth_consumer_key="k"',
    });
  });

  it('omits Authorization when no credentials are given', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api');
    expect(lastOptions?.headers).not.toHaveProperty('Authorization');
  });

  it('writes the serialized body and sets Content-Length', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api', {
      method: 'POST',
      body: { status: 'accepted' },
    });

    expect(lastOptions?.method).toBe('POST');
    expect(lastRequest().written).toEqual(['{"status":"accepted"}']);
    expect(lastRequest().ended).toBe(true);
    expect(lastOptions?.headers).toMatchObject({
      'Content-Length': String('{"status":"accepted"}'.length),
    });
  });

  it('sends no body and no Content-Length for a GET', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api');

    expect(lastRequest().written).toEqual([]);
    expect(lastOptions?.headers).not.toHaveProperty('Content-Length');
  });

  it('lets caller headers override the defaults', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api', {
      headers: { Accept: 'application/json', 'Content-Type': 'text/plain' },
    });

    expect(lastOptions?.headers).toMatchObject({
      Accept: 'application/json',
      'Content-Type': 'text/plain',
    });
  });

  it('rejects on a non-2xx status, including the body and api label', async () => {
    mockHttps({ statusCode: 422, chunks: ['{"error":"bad qty"}'] });

    await expect(
      requestJson('https://x.test/api', { api: 'Heartland API' })
    ).rejects.toThrow('HTTP 422 from Heartland API: {"error":"bad qty"}');
  });

  it('rejects when the 2xx body is not valid JSON', async () => {
    mockHttps({ statusCode: 200, chunks: ['<html>nope</html>'] });
    await expect(requestJson('https://x.test/api')).rejects.toThrow();
  });

  it('rejects on a transport error', async () => {
    mockHttps(new Error('ECONNRESET'));
    await expect(
      requestJson('https://x.test/api', { retry: NO_RETRY })
    ).rejects.toThrow('ECONNRESET');
  });
});

describe('requestJson — typed errors', () => {
  it('rejects with an HttpError carrying the status, body, and api', async () => {
    mockHttps({ statusCode: 404, chunks: ['{"error":"no such item"}'] });

    const err = await requestJson('https://x.test/api/items/9', {
      api: 'Heartland API',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    const httpError = err as HttpError;
    expect(httpError.status).toBe(404);
    expect(httpError.body).toBe('{"error":"no such item"}');
    expect(httpError.api).toBe('Heartland API');
    expect(httpError.name).toBe('HttpError');
  });

  it('exposes Retry-After in milliseconds when the server sends it', async () => {
    mockHttps({
      statusCode: 429,
      chunks: ['slow down'],
      headers: { 'retry-after': '2' },
    });

    const err = (await requestJson('https://x.test/api', {
      retry: NO_RETRY,
    }).catch((e: unknown) => e)) as HttpError;

    expect(err.retryAfterMs).toBe(2000);
  });

  // RFC 9110 allows delta-seconds or an HTTP-date; a client that understood
  // only the first would silently ignore the second and retry too soon.
  it('accepts Retry-After as an HTTP-date', async () => {
    const twoSecondsOn = new Date(Date.now() + 2000).toUTCString();
    mockHttps({
      statusCode: 429,
      chunks: [''],
      headers: { 'retry-after': twoSecondsOn },
    });

    const err = (await requestJson('https://x.test/api', {
      retry: NO_RETRY,
    }).catch((e: unknown) => e)) as HttpError;

    expect(err.retryAfterMs).toBeGreaterThan(0);
    expect(err.retryAfterMs).toBeLessThanOrEqual(2000);
  });

  it.each(['soon', '-5'])(
    'ignores an unusable Retry-After (%s)',
    async (value) => {
      mockHttps({
        statusCode: 429,
        chunks: [''],
        headers: { 'retry-after': value },
      });

      const err = (await requestJson('https://x.test/api', {
        retry: NO_RETRY,
      }).catch((e: unknown) => e)) as HttpError;

      expect(err.retryAfterMs).toBeUndefined();
    }
  );

  it('recognizes only 401 and 403 as unauthorized', () => {
    expect(isUnauthorized(new HttpError(401, '', 'API'))).toBe(true);
    expect(isUnauthorized(new HttpError(403, '', 'API'))).toBe(true);
    expect(isUnauthorized(new HttpError(500, '', 'API'))).toBe(false);
    expect(isUnauthorized(new Error('ECONNRESET'))).toBe(false);
    expect(isUnauthorized(undefined)).toBe(false);
  });
});

describe('requestJson — timeout', () => {
  it('rejects with a timeout naming the api, budget, and endpoint', async () => {
    mockHttps('hang');

    const err = await requestJson('https://x.test/api/items/9', {
      api: 'Heartland API',
      timeoutMs: 1500,
      retry: NO_RETRY,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpTimeoutError);
    expect((err as Error).message).toBe(
      'Heartland API did not respond within 1500ms: GET https://x.test/api/items/9'
    );
    expect(lastRequest().wasDestroyed).toBe(true);
  });

  // Two numbers interact here, and which one wins is worth pinning down: the
  // default policy's short total budget caps a default call, and the 10s
  // per-request default only applies under a policy that sets no budget.
  it('caps a default call at the default policy budget', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api');
    expect(lastRequest().timeoutMs).toBeLessThanOrEqual(3000);
  });

  it('applies the 10s per-request default under a policy with no budget', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api', { retry: HANDLER_RETRY_POLICY });
    expect(lastRequest().timeoutMs).toBe(10_000);
  });

  // A per-request timeout longer than the whole call's budget would never be
  // reached, so the budget has to win.
  it('clamps the per-attempt timeout to the remaining total budget', async () => {
    mockHttps({ statusCode: 200, chunks: ['{}'] });
    await requestJson('https://x.test/api', {
      timeoutMs: 10_000,
      retry: { retries: 0, totalBudgetMs: 50 },
    });

    expect(lastRequest().timeoutMs).toBeLessThanOrEqual(50);
    expect(lastRequest().timeoutMs).toBeGreaterThan(0);
  });

  it('ignores a late timeout once the response has been delivered', async () => {
    mockHttps({ statusCode: 200, chunks: ['{"ok":true}'] });

    const result = await requestJson('https://x.test/api');
    lastRequest().timeoutHandler?.();

    expect(result).toEqual({ ok: true });
    expect(lastRequest().wasDestroyed).toBe(false);
  });
});

describe('requestJson — retries', () => {
  it('retries a GET through a 500 and resolves', async () => {
    mockHttps(
      { statusCode: 500, chunks: ['boom'] },
      { statusCode: 200, chunks: ['{"id":1}'] }
    );
    const { policy, slept } = recordingPolicy();

    await expect(
      requestJson('https://x.test/api', { retry: policy })
    ).resolves.toEqual({ id: 1 });
    expect(requests).toHaveLength(2);
    expect(slept).toEqual([50]);
  });

  it('retries a transport error and a timeout', async () => {
    mockHttps(new Error('ECONNRESET'), 'hang', {
      statusCode: 200,
      chunks: ['{}'],
    });
    const { policy } = recordingPolicy();

    await expect(
      requestJson('https://x.test/api', { retry: policy, timeoutMs: 5 })
    ).resolves.toEqual({});
    expect(requests).toHaveLength(3);
  });

  it('gives up after the configured number of retries', async () => {
    mockHttps({ statusCode: 503, chunks: ['unavailable'] });
    const { policy, slept } = recordingPolicy({ retries: 2 });

    await expect(
      requestJson('https://x.test/api', { retry: policy })
    ).rejects.toThrow('HTTP 503');
    expect(requests).toHaveLength(3);
    expect(slept).toEqual([50, 100]);
  });

  it('does not retry a 4xx that is not 429', async () => {
    mockHttps({ statusCode: 422, chunks: ['bad qty'] });
    const { policy } = recordingPolicy();

    await expect(
      requestJson('https://x.test/api', { retry: policy })
    ).rejects.toThrow('HTTP 422');
    expect(requests).toHaveLength(1);
  });

  // 401 recovery needs a fresh token, which only TenantRegistry can load
  // (ADR-0008). Retrying it here would burn the budget and mask the signal.
  it('does not retry a 401', async () => {
    mockHttps({ statusCode: 401, chunks: ['unauthorized'] });
    const { policy } = recordingPolicy();

    await expect(
      requestJson('https://x.test/api', { retry: policy })
    ).rejects.toThrow('HTTP 401');
    expect(requests).toHaveLength(1);
  });

  it('does not retry an unparseable 2xx body', async () => {
    mockHttps({ statusCode: 200, chunks: ['<html>nope</html>'] });
    const { policy } = recordingPolicy();

    await expect(
      requestJson('https://x.test/api', { retry: policy })
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  // The reason writes are excluded is correctness, not latency: POST
  // /purchasing/receipts/{id}/lines has no dedupe key, so a retry of a request
  // that was in fact applied doubles a receipt line.
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'never retries a %s, even with a patient policy',
    async (method) => {
      mockHttps({ statusCode: 500, chunks: ['boom'] });

      await expect(
        requestJson('https://x.test/api', {
          method,
          body: {},
          retry: { ...HANDLER_RETRY_POLICY, sleep: async () => undefined },
        })
      ).rejects.toThrow('HTTP 500');
      expect(requests).toHaveLength(1);
    }
  );

  it('honors Retry-After on a 429 when it is shorter than the backoff', async () => {
    mockHttps(
      {
        statusCode: 429,
        chunks: ['slow down'],
        headers: { 'retry-after': '1' },
      },
      { statusCode: 200, chunks: ['{}'] }
    );
    const { policy, slept } = recordingPolicy({
      baseDelayMs: 10_000,
      maxDelayMs: 10_000,
    });

    await expect(
      requestJson('https://x.test/api', { retry: policy })
    ).resolves.toEqual({});
    expect(slept).toEqual([1000]);
  });

  it('ignores a Retry-After longer than the backoff it would already use', async () => {
    mockHttps(
      {
        statusCode: 429,
        chunks: ['slow down'],
        headers: { 'retry-after': '120' },
      },
      { statusCode: 200, chunks: ['{}'] }
    );
    const { policy, slept } = recordingPolicy({ baseDelayMs: 100 });

    await requestJson('https://x.test/api', { retry: policy });
    expect(slept).toEqual([50]);
  });

  it('stops retrying when the backoff would outlast the total budget', async () => {
    mockHttps({ statusCode: 500, chunks: ['boom'] });
    const { policy, slept } = recordingPolicy({
      retries: 2,
      baseDelayMs: 2000,
      maxDelayMs: 2000,
      totalBudgetMs: 500,
    });

    await expect(
      requestJson('https://x.test/api', { retry: policy })
    ).rejects.toThrow('HTTP 500');
    expect(requests).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('logs each retry when a logger is supplied', async () => {
    mockHttps(
      { statusCode: 500, chunks: ['boom'] },
      { statusCode: 200, chunks: ['{}'] }
    );
    const { policy } = recordingPolicy();
    const warn = jest.fn();
    const logger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn,
      error: jest.fn(),
      child: jest.fn(),
    };

    await requestJson('https://x.test/api', { retry: policy, logger });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('Retrying GET https://x.test/api');
  });
});
