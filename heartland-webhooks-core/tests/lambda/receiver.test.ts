import { HeartlandApiClient } from '../../src/clients/heartland-api-client';
import { createItemReceiver } from '../../src/lambda/create-item-receiver';
import { createTransactionReceiver } from '../../src/lambda/create-transaction-receiver';
import { NoopLogger } from '../../src/logging/logger';
import { RecordingPublisher } from '../../src/publishing/recording-publisher';
import { fromPathSegment } from '../../src/tenancy/resolver';
import { TenantConfig } from '../../src/tenancy/tenant';
import { bodyOf, makeEvent } from '../helpers/event';

const ticket = { id: 77, 'completed?': true, total: '19.99' };

/** A client whose reads are configurable per test. */
function stubClient(
  overrides: Partial<Record<'getTicket' | 'getInventoryItem', unknown>> = {}
): HeartlandApiClient {
  return {
    getTicket: overrides.getTicket ?? (async () => ticket),
    getInventoryItem: overrides.getInventoryItem ?? (async () => ({ id: 42 })),
  } as unknown as HeartlandApiClient;
}

function tenant(tenantId: string): TenantConfig {
  return {
    tenantId,
    baseUrl: `https://${tenantId}.retail.heartland.us`,
    getToken: async () => 'token',
  };
}

function receiver(
  options: {
    client?: HeartlandApiClient;
    publisher?: RecordingPublisher;
    tenants?: TenantConfig[];
  } = {}
) {
  const publisher = options.publisher ?? new RecordingPublisher();
  const lambda = createTransactionReceiver({
    tenants: options.tenants ?? [tenant('bamherndon')],
    publisher,
    logger: new NoopLogger(),
    clientFactory: () => options.client ?? stubClient(),
    // No real backoff in tests; one attempt keeps the failure paths fast.
    fetchPolicy: { attempts: 1, sleep: async () => undefined },
    now: () => new Date('2026-11-26T12:00:05.000Z'),
  });
  return { lambda, publisher };
}

const triggerEvent = (body: unknown = { id: 77 }) =>
  makeEvent({
    rawPath: '/bamherndon/transaction',
    body: JSON.stringify(body),
  });

describe('the receiver — accepted', () => {
  it('fetches the record, enqueues it, and answers accepted', async () => {
    const { lambda, publisher } = receiver();

    const body = bodyOf(await lambda(triggerEvent()));

    expect(body).toEqual({
      status: 'accepted',
      eventType: 'sales_transaction_completed',
      tenantId: 'bamherndon',
      recordId: 77,
    });
    expect(publisher.published).toHaveLength(1);
    expect(publisher.parked).toEqual([]);
  });

  it('enqueues the API record verbatim, not the webhook body', async () => {
    // The body claims a different total; the queued record must come from the
    // API read instead (ADR-0006).
    const { lambda, publisher } = receiver();

    await lambda(triggerEvent({ id: 77, total: '999999.00' }));

    const message = publisher.onlyPublished;
    expect(message.record).toEqual(ticket);
    expect(message.eventType).toBe('sales_transaction_completed');
    expect(message.idempotencyKey).toBe(
      'bamherndon:sales_transaction_completed:77'
    );
  });

  it('takes receivedAt from the request context, so latency is measurable', async () => {
    const { lambda, publisher } = receiver();

    await lambda(triggerEvent());

    const { receivedAt, fetchedAt } = publisher.onlyPublished;
    // makeEvent's timeEpoch, not the injected clock.
    expect(receivedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(fetchedAt).toBe('2026-11-26T12:00:05.000Z');
  });

  it('routes each tenant to its own credentials and base URL', async () => {
    const built: string[] = [];
    const publisher = new RecordingPublisher();
    const lambda = createTransactionReceiver({
      tenants: [tenant('bamherndon'), tenant('otherstore')],
      publisher,
      logger: new NoopLogger(),
      resolveTenant: fromPathSegment(0),
      clientFactory: (baseUrl) => {
        built.push(baseUrl);
        return stubClient();
      },
      fetchPolicy: { attempts: 1 },
    });

    await lambda(
      makeEvent({ rawPath: '/otherstore/transaction', body: '{"id":77}' })
    );

    expect(built).toEqual(['https://otherstore.retail.heartland.us']);
    expect(publisher.onlyPublished.tenantId).toBe('otherstore');
  });

  it('serves item_created off the same flow, reading the item instead', async () => {
    const publisher = new RecordingPublisher();
    const lambda = createItemReceiver({
      tenants: [tenant('bamherndon')],
      publisher,
      logger: new NoopLogger(),
      clientFactory: () =>
        stubClient({ getInventoryItem: async () => ({ id: 42, custom: {} }) }),
      fetchPolicy: { attempts: 1 },
    });

    const body = bodyOf(await lambda(triggerEvent({ id: 42 })));

    expect(body.status).toBe('accepted');
    expect(publisher.onlyPublished.eventType).toBe('item_created');
    expect(publisher.onlyPublished.recordId).toBe(42);
  });
});

describe('the receiver — rejected, which is not our failure', () => {
  it('rejects a trigger whose id does not resolve, and does not park it', async () => {
    const notFound = Object.assign(new Error('HTTP 404 from Heartland'), {
      status: 404,
    });
    const { lambda, publisher } = receiver({
      client: stubClient({
        getTicket: async () => {
          throw notFound;
        },
      }),
    });

    const body = bodyOf(await lambda(triggerEvent({ id: 999 })));

    expect(body.status).toBe('rejected');
    expect(body.reason).toBe('record does not exist');
    // A forged trigger must not fill the DLQ.
    expect(publisher.parked).toEqual([]);
    expect(publisher.published).toEqual([]);
  });
});

describe('the receiver — error paths park for replay', () => {
  it('parks the trigger when the fetch fails, and says so', async () => {
    const { lambda, publisher } = receiver({
      client: stubClient({
        getTicket: async () => {
          throw Object.assign(new Error('HTTP 503 from Heartland'), {
            status: 503,
          });
        },
      }),
    });

    const body = bodyOf(await lambda(triggerEvent()));

    expect(body.status).toBe('error');
    expect(body.parked).toBe(true);
    expect(publisher.onlyParked).toMatchObject({
      eventType: 'sales_transaction_completed',
      tenantId: 'bamherndon',
      recordId: 77,
    });
    expect(publisher.onlyParked.reason).toContain('could not read record');
  });

  it('parks the trigger when publishing fails', async () => {
    const publisher = new RecordingPublisher({
      publishError: new Error('sqs unavailable'),
    });
    const { lambda } = receiver({ publisher });

    const body = bodyOf(await lambda(triggerEvent()));

    expect(body.status).toBe('error');
    expect(body.parked).toBe(true);
    expect(publisher.onlyParked.reason).toContain('could not publish record');
  });

  it('parks the trigger when the tenant context cannot be built', async () => {
    const publisher = new RecordingPublisher();
    const lambda = createTransactionReceiver({
      tenants: [
        {
          tenantId: 'bamherndon',
          baseUrl: 'https://bamherndon.retail.heartland.us',
          getToken: async () => {
            throw new Error('secrets manager down');
          },
        },
      ],
      publisher,
      logger: new NoopLogger(),
      fetchPolicy: { attempts: 1 },
    });

    const body = bodyOf(await lambda(triggerEvent()));

    // A real event we could not process. Dropping it would lose every trigger
    // until the secret is fixed, so it parks.
    expect(body.status).toBe('error');
    expect(body.parked).toBe(true);
    expect(publisher.onlyParked.reason).toContain('tenant initialization');
    expect(publisher.onlyParked.recordId).toBe(77);
  });

  it('reports parked: false when parking itself fails — the one lost event', async () => {
    const publisher = new RecordingPublisher({
      publishError: new Error('sqs unavailable'),
      parkError: new Error('core DLQ unavailable'),
    });
    const { lambda } = receiver({ publisher });

    const body = bodyOf(await lambda(triggerEvent()));

    expect(body.status).toBe('error');
    expect(body.parked).toBe(false);
  });
});

describe('the receiver — triggers it will not act on', () => {
  it('ignores a request with no body', async () => {
    const { lambda, publisher } = receiver();

    const body = bodyOf(await lambda(makeEvent({ rawPath: '/bamherndon' })));

    expect(body.status).toBe('ignored');
    expect(body.reason).toBe('request has no body');
    expect(publisher.published).toEqual([]);
  });

  it('errors on an unparseable trigger without parking it', async () => {
    const { lambda, publisher } = receiver();

    const body = bodyOf(await lambda(triggerEvent({ no_id: true })));

    expect(body.status).toBe('error');
    expect(body.reason).toContain('could not parse trigger');
    // Nothing to re-fetch without an id, so a parked copy would be
    // unactionable.
    expect(publisher.parked).toEqual([]);
  });

  it('errors on an unknown tenant, naming the ones it knows', async () => {
    const publisher = new RecordingPublisher();
    const lambda = createTransactionReceiver({
      tenants: [tenant('bamherndon')],
      publisher,
      logger: new NoopLogger(),
      resolveTenant: fromPathSegment(0),
      fetchPolicy: { attempts: 1 },
    });

    const body = bodyOf(
      await lambda(makeEvent({ rawPath: '/nope/transaction', body: '{"id":1}' }))
    );

    expect(body.status).toBe('error');
    expect(body.reason).toBe('unknown tenant "nope"');
    expect(body.knownTenantIds).toEqual(['bamherndon']);
    expect(publisher.parked).toEqual([]);
  });

  it('never runs a handler — there is nowhere for one to be passed', async () => {
    // The receiver's options have no handler field at all; this is the
    // structural version of "no business logic on the synchronous path".
    const { lambda } = receiver();
    const result = await lambda(triggerEvent());

    expect(bodyOf(result).status).toBe('accepted');
    expect(bodyOf(result)).not.toHaveProperty('handler');
    expect(bodyOf(result)).not.toHaveProperty('details');
    expect(bodyOf(result)).not.toHaveProperty('ok');
  });
});

describe('the receiver — always HTTP 200', () => {
  it.each([
    ['accepted', {}],
    ['no body', { body: undefined }],
    ['bad trigger', { body: '{}' }],
  ])('answers 200 for %s', async (_name, overrides) => {
    const { lambda } = receiver();
    const result = await lambda(
      makeEvent({ rawPath: '/bamherndon', body: '{"id":77}', ...overrides })
    );

    // Heartland disables endpoints that keep erroring (ADR-0002).
    expect(result.statusCode).toBe(200);
  });
});

describe('the receiver — misconfiguration fails at construction', () => {
  it('rejects a deployment with no tenants', () => {
    expect(() =>
      createTransactionReceiver({
        tenants: [],
        publisher: new RecordingPublisher(),
        logger: new NoopLogger(),
      })
    ).toThrow('no tenants registered');
  });

  it('requires a resolver once more than one tenant is registered', () => {
    expect(() =>
      createTransactionReceiver({
        tenants: [tenant('a'), tenant('b')],
        publisher: new RecordingPublisher(),
        logger: new NoopLogger(),
      })
    ).toThrow('resolveTenant is required');
  });
});
