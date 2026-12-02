import { HeartlandApiClient } from '../../src/clients/heartland-api-client';
import {
  FetchPolicy,
  createItemFetcher,
  createRecordFetchers,
  createTransactionFetcher,
  httpStatusOf,
} from '../../src/fetching/record-fetcher';

/** No backoff, no waiting: tests assert on attempts, not on timing. */
const immediate: FetchPolicy = { backoffMs: 0, sleep: async () => {} };

/** An error shaped the way `requestJson` rejects today. */
function httpError(status: number): Error {
  return new Error(`HTTP ${status} from Heartland API: {"error":"nope"}`);
}

/** A client with only the methods a test needs; no network, ever. */
function stubClient(reads: Partial<HeartlandApiClient>): HeartlandApiClient {
  return reads as HeartlandApiClient;
}

describe('httpStatusOf', () => {
  it('reads the status out of the message requestJson rejects with', () => {
    expect(httpStatusOf(httpError(404))).toBe(404);
    expect(httpStatusOf(httpError(503))).toBe(503);
  });

  it('prefers a structured status, which is what #8 will provide', () => {
    expect(httpStatusOf(Object.assign(new Error('nope'), { status: 404 }))).toBe(
      404
    );
    expect(
      httpStatusOf(Object.assign(new Error('nope'), { statusCode: 429 }))
    ).toBe(429);
  });

  it('is undefined for an error that carries no status', () => {
    expect(httpStatusOf(new Error('socket hang up'))).toBeUndefined();
    expect(httpStatusOf(undefined)).toBeUndefined();
    expect(httpStatusOf('ECONNRESET')).toBeUndefined();
  });
});

describe('createTransactionFetcher', () => {
  it('returns the ticket verbatim as the record', async () => {
    const ticket = { id: 117060, type: 'Ticket', total: 200 };
    const getTicket = jest.fn().mockResolvedValue(ticket);

    const outcome = await createTransactionFetcher(immediate).fetch(
      stubClient({ getTicket }),
      117060
    );

    expect(outcome).toEqual({ status: 'found', record: ticket });
    expect(getTicket).toHaveBeenCalledWith(117060);
  });

  it('does not fetch lines — the handler does', async () => {
    const getTicketLines = jest.fn();
    const client = stubClient({
      getTicket: jest.fn().mockResolvedValue({ id: 1 }),
      getTicketLines,
    });

    await createTransactionFetcher(immediate).fetch(client, 1);

    expect(getTicketLines).not.toHaveBeenCalled();
  });

  it('reports a 404 as not_found and does not retry it', async () => {
    const getTicket = jest.fn().mockRejectedValue(httpError(404));

    const outcome = await createTransactionFetcher({
      ...immediate,
      attempts: 3,
    }).fetch(stubClient({ getTicket }), 999);

    expect(outcome).toEqual({ status: 'not_found' });
    expect(getTicket).toHaveBeenCalledTimes(1);
  });

  it('reports anything else as failed, keeping the error', async () => {
    const error = httpError(500);
    const outcome = await createTransactionFetcher({
      ...immediate,
      attempts: 1,
    }).fetch(stubClient({ getTicket: jest.fn().mockRejectedValue(error) }), 1);

    expect(outcome).toEqual({ status: 'failed', error });
  });

  it('reports a 401 as failed without retrying — the reload sits above', async () => {
    const getTicket = jest.fn().mockRejectedValue(httpError(401));

    const outcome = await createTransactionFetcher({
      ...immediate,
      attempts: 3,
    }).fetch(stubClient({ getTicket }), 1);

    expect(outcome.status).toBe('failed');
    expect(getTicket).toHaveBeenCalledTimes(1);
  });

  it('fails a 2xx that is not a record object', async () => {
    const outcome = await createTransactionFetcher(immediate).fetch(
      stubClient({ getTicket: jest.fn().mockResolvedValue(undefined) }),
      1
    );

    expect(outcome.status).toBe('failed');
  });
});

describe('createItemFetcher', () => {
  it('reads the item through getInventoryItem', async () => {
    const item = { id: 42, description: 'Batwing' };
    const getInventoryItem = jest.fn().mockResolvedValue(item);

    const outcome = await createItemFetcher(immediate).fetch(
      stubClient({ getInventoryItem }),
      42
    );

    expect(outcome).toEqual({ status: 'found', record: item });
    expect(getInventoryItem).toHaveBeenCalledWith(42);
  });

  it('reports a missing item as not_found', async () => {
    const outcome = await createItemFetcher(immediate).fetch(
      stubClient({
        getInventoryItem: jest.fn().mockRejectedValue(httpError(404)),
      }),
      42
    );

    expect(outcome).toEqual({ status: 'not_found' });
  });
});

describe('retry policy', () => {
  it('retries a 5xx up to the attempt limit, then fails', async () => {
    const getTicket = jest.fn().mockRejectedValue(httpError(502));

    const outcome = await createTransactionFetcher({
      ...immediate,
      attempts: 3,
    }).fetch(stubClient({ getTicket }), 1);

    expect(outcome.status).toBe('failed');
    expect(getTicket).toHaveBeenCalledTimes(3);
  });

  it('succeeds on a retry after a transient failure', async () => {
    const getTicket = jest
      .fn()
      .mockRejectedValueOnce(httpError(429))
      .mockResolvedValueOnce({ id: 7 });

    const outcome = await createTransactionFetcher({
      ...immediate,
      attempts: 2,
    }).fetch(stubClient({ getTicket }), 7);

    expect(outcome).toEqual({ status: 'found', record: { id: 7 } });
    expect(getTicket).toHaveBeenCalledTimes(2);
  });

  it('retries a connection error that carries no status', async () => {
    const getTicket = jest
      .fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({ id: 7 });

    const outcome = await createTransactionFetcher({
      ...immediate,
      attempts: 2,
    }).fetch(stubClient({ getTicket }), 7);

    expect(outcome.status).toBe('found');
  });

  it('defaults to a short budget: two attempts', async () => {
    const getTicket = jest.fn().mockRejectedValue(httpError(503));

    await createTransactionFetcher({ sleep: async () => {} }).fetch(
      stubClient({ getTicket }),
      1
    );

    expect(getTicket).toHaveBeenCalledTimes(2);
  });

  it('waits on a real timer when no sleep is injected', async () => {
    const getTicket = jest
      .fn()
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValueOnce({ id: 7 });

    // backoffMs 0 keeps this a single tick rather than a real wait.
    const outcome = await createTransactionFetcher({ backoffMs: 0 }).fetch(
      stubClient({ getTicket }),
      7
    );

    expect(outcome.status).toBe('found');
  });

  it('stops retrying once the wall-clock budget is spent', async () => {
    const getTicket = jest.fn().mockRejectedValue(httpError(503));

    const outcome = await createTransactionFetcher({
      attempts: 10,
      backoffMs: 50,
      budgetMs: 1,
      sleep: async () => {},
    }).fetch(stubClient({ getTicket }), 1);

    expect(outcome.status).toBe('failed');
    expect(getTicket).toHaveBeenCalledTimes(1);
  });

  it('sleeps between attempts with a doubling backoff', async () => {
    const slept: number[] = [];
    const getTicket = jest.fn().mockRejectedValue(httpError(503));

    await createTransactionFetcher({
      attempts: 4,
      backoffMs: 10,
      budgetMs: 60_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    }).fetch(stubClient({ getTicket }), 1);

    expect(slept).toEqual([10, 20, 40]);
  });

  it('takes a caller-supplied classification of not_found', async () => {
    const getTicket = jest
      .fn()
      .mockRejectedValue({ kind: 'gone', toString: () => 'gone' });

    const outcome = await createTransactionFetcher({
      ...immediate,
      isNotFound: (error) => (error as { kind?: string }).kind === 'gone',
    }).fetch(stubClient({ getTicket }), 1);

    expect(outcome).toEqual({ status: 'not_found' });
  });
});

describe('createRecordFetchers', () => {
  it('has a fetcher for each queued event type', () => {
    const fetchers = createRecordFetchers();
    expect(Object.keys(fetchers).sort()).toEqual([
      'item_created',
      'sales_transaction_completed',
    ]);
  });

  it('passes the policy through to each fetcher', async () => {
    const getTicket = jest.fn().mockRejectedValue(httpError(503));
    const fetchers = createRecordFetchers({ ...immediate, attempts: 3 });

    await fetchers.sales_transaction_completed.fetch(
      stubClient({ getTicket }),
      1
    );

    expect(getTicket).toHaveBeenCalledTimes(3);
  });
});
