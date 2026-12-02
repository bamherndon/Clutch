import {
  HeartlandApiClient,
  HeartlandRecord,
  ItemHandler,
  QueueMessage,
  TenantConfig,
  TenantContext,
  TransactionHandler,
  WebhookOutcome,
  buildQueueMessage,
} from 'heartland-webhooks-core';
import { createDispatcherLambda } from '../../src/dispatch/create-dispatcher-lambda';
import { PoisonMessage } from '../../src/dispatch/poison';
import { MAX_DETAILS_BYTES } from '../../src/logging/outcome-details';
import { RecordingLogger, makeEvent, makeRecord } from '../helpers/sqs';

const fakeClient = { marker: 'fake' } as unknown as HeartlandApiClient;
const clientFactory = () => fakeClient;
const now = () => new Date('2026-11-26T12:00:10.000Z');

/** One multi-tenant handler, recording what each invocation was given. */
class RecordingTransactionHandler implements TransactionHandler {
  readonly calls: Array<{ record: HeartlandRecord; context: TenantContext }> =
    [];

  constructor(
    readonly name = 'recording',
    private readonly outcome: WebhookOutcome | Error | undefined = undefined,
    private readonly supported = true
  ) {}

  supports(record: HeartlandRecord): boolean {
    this.supportsSaw.push(record);
    return this.supported;
  }

  readonly supportsSaw: HeartlandRecord[] = [];

  async handleTransaction(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome | void> {
    this.calls.push({ record, context });
    if (this.outcome instanceof Error) {
      throw this.outcome;
    }
    return this.outcome;
  }

  get tenantIds(): string[] {
    return this.calls.map((call) => call.context.tenantId);
  }
}

class RecordingItemHandler implements ItemHandler {
  readonly calls: HeartlandRecord[] = [];
  readonly name = 'recording-items';

  async handleItemCreated(record: HeartlandRecord): Promise<void> {
    this.calls.push(record);
  }
}

function tenant(tenantId: string): TenantConfig {
  return {
    tenantId,
    baseUrl: `https://${tenantId}.retail.heartland.us`,
    getToken: async () => `${tenantId}-token`,
  };
}

const ticket = {
  id: 77,
  type: 'Ticket',
  total_price: '25.00',
  'completed?': true,
};

function message(overrides: Partial<QueueMessage> = {}): QueueMessage {
  return {
    ...buildQueueMessage({
      eventType: 'sales_transaction_completed',
      tenantId: 'bamherndon',
      recordId: 77,
      record: ticket,
      receivedAt: '2026-11-26T12:00:00.000Z',
      fetchedAt: '2026-11-26T12:00:01.000Z',
    }),
    ...overrides,
  };
}

function body(overrides: Partial<QueueMessage> = {}): string {
  return JSON.stringify(message(overrides));
}

function dispatcher(
  options: Partial<Parameters<typeof createDispatcherLambda>[0]> & {
    handlers: Parameters<typeof createDispatcherLambda>[0]['handlers'];
  }
) {
  // `[clutch]` is what a deployment's root logger carries; the dispatcher adds
  // its own tag and the tenancy layer adds the tenant.
  const logger = new RecordingLogger([], ['clutch']);
  const lambda = createDispatcherLambda({
    tenants: [tenant('bamherndon'), tenant('bamreston')],
    logger,
    clientFactory,
    now,
    ...options,
  });
  return { lambda, logger };
}

describe('createDispatcherLambda — wiring', () => {
  it('refuses to start with no handlers', () => {
    expect(() =>
      createDispatcherLambda({
        handlers: {},
        tenants: [tenant('bamherndon')],
        clientFactory,
      })
    ).toThrow(/no handlers configured/);
  });

  it('refuses to start with no tenants', () => {
    expect(() =>
      createDispatcherLambda({
        handlers: { sales_transaction_completed: new RecordingTransactionHandler() },
        tenants: [],
        clientFactory,
      })
    ).toThrow(/no tenants registered/);
  });
});

describe('createDispatcherLambda — the happy path', () => {
  it('invokes the handler with the record verbatim and that tenant context', async () => {
    const handler = new RecordingTransactionHandler();
    const { lambda } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    const result = await lambda(makeEvent([makeRecord(body())]));

    expect(result).toEqual({ batchItemFailures: [] });
    expect(handler.calls).toHaveLength(1);
    // snake_case, verbatim — including Heartland's trailing-? field name.
    expect(handler.calls[0].record).toEqual(ticket);
    expect(handler.calls[0].record['completed?']).toBe(true);
    expect(handler.calls[0].context.tenantId).toBe('bamherndon');
    expect(handler.calls[0].context.baseUrl).toBe(
      'https://bamherndon.retail.heartland.us'
    );
    // The registry wraps the factory's client for the 401 reload path
    // (ADR-0008), so this reads through the wrapper rather than comparing
    // identity.
    expect(
      (handler.calls[0].context.heartland as unknown as { marker: string })
        .marker
    ).toBe('fake');
  });

  it('builds the tenant from the envelope, not a URL, and one instance serves both', async () => {
    const handler = new RecordingTransactionHandler();
    const { lambda } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    await lambda(
      makeEvent([
        makeRecord(body(), { messageId: 'm-1' }),
        makeRecord(body({ tenantId: 'bamreston' }), { messageId: 'm-2' }),
      ])
    );

    expect(handler.tenantIds).toEqual(['bamherndon', 'bamreston']);
    expect(handler.calls[0].context).not.toBe(handler.calls[1].context);
  });

  it('tags logs [clutch][dispatcher][<tenant>]', async () => {
    const handler = new RecordingTransactionHandler();
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    await lambda(makeEvent([makeRecord(body())]));

    expect(logger.rendered).toContain(
      '[clutch][dispatcher][bamherndon] Handling record'
    );
    const line = logger.find('Handling record');
    expect(line?.detail).toMatchObject({
      handler: 'recording',
      eventType: 'sales_transaction_completed',
      tenantId: 'bamherndon',
      recordId: 77,
      idempotencyKey: 'bamherndon:sales_transaction_completed:77',
      attempt: 1,
      // now() is nine seconds after the fetch.
      staleMs: 9000,
    });
  });

  it('reports a redelivery as a later attempt against the same key', async () => {
    const handler = new RecordingTransactionHandler();
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    await lambda(makeEvent([makeRecord(body(), { attempt: 3 })]));

    expect(logger.find('Handling record')?.detail).toMatchObject({
      attempt: 3,
      idempotencyKey: 'bamherndon:sales_transaction_completed:77',
    });
  });

  it('treats a handler with no supports() as handling everything', async () => {
    const calls: HeartlandRecord[] = [];
    const { lambda } = dispatcher({
      handlers: {
        sales_transaction_completed: {
          name: 'unfiltered',
          handleTransaction: async (record) => {
            calls.push(record);
          },
        },
      },
    });

    await lambda(makeEvent([makeRecord(body())]));

    expect(calls).toEqual([ticket]);
  });

  it('falls back to attempt 1, and omits staleness it cannot compute', async () => {
    const handler = new RecordingTransactionHandler();
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    await lambda(
      makeEvent([
        makeRecord(body({ fetchedAt: 'whenever' }), { attempt: 0 }),
      ])
    );

    const line = logger.find('Handling record');
    expect(line?.detail).toMatchObject({ attempt: 1 });
    expect((line?.detail as Record<string, unknown>).staleMs).toBeUndefined();
  });

  it('routes item_created to the item handler', async () => {
    const items = new RecordingItemHandler();
    const transactions = new RecordingTransactionHandler();
    const { lambda } = dispatcher({
      handlers: {
        sales_transaction_completed: transactions,
        item_created: items,
      },
    });

    await lambda(
      makeEvent([
        makeRecord(
          body({
            eventType: 'item_created',
            recordId: 5,
            record: { id: 5, public_id: 'BAM-5' },
            idempotencyKey: 'bamherndon:item_created:5',
          })
        ),
      ])
    );

    expect(items.calls).toEqual([{ id: 5, public_id: 'BAM-5' }]);
    expect(transactions.calls).toHaveLength(0);
  });
});

describe('createDispatcherLambda — acked without handling', () => {
  it('ignores a record the handler does not support, without failing it', async () => {
    const handler = new RecordingTransactionHandler('recording', undefined, false);
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    const result = await lambda(makeEvent([makeRecord(body())]));

    expect(result).toEqual({ batchItemFailures: [] });
    expect(handler.calls).toHaveLength(0);
    // supports() saw the full record, not a parsed payload.
    expect(handler.supportsSaw).toEqual([ticket]);
    expect(logger.find('Ignoring record')).toBeDefined();
  });

  it('warns and acks an event type it has no handler for', async () => {
    const items = new RecordingItemHandler();
    const { lambda, logger } = dispatcher({ handlers: { item_created: items } });

    const result = await lambda(makeEvent([makeRecord(body())]));

    expect(result).toEqual({ batchItemFailures: [] });
    expect(items.calls).toHaveLength(0);
    expect(logger.find('No handler configured')?.level).toBe('warn');
  });

  it('acks a controlled ok:false outcome rather than retrying it', async () => {
    const handler = new RecordingTransactionHandler('recording', {
      ok: false,
      details: { reason: 'no BrickLink lot for this sku' },
    });
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    const result = await lambda(makeEvent([makeRecord(body())]));

    expect(result).toEqual({ batchItemFailures: [] });
    const line = logger.find('Handled record (ok=false)');
    expect(line?.level).toBe('warn');
    expect(line?.detail).toMatchObject({
      details: { reason: 'no BrickLink lot for this sku' },
    });
  });
});

describe('createDispatcherLambda — failure', () => {
  it('fails the message when the handler throws', async () => {
    const handler = new RecordingTransactionHandler(
      'recording',
      new Error('BrickLink is down')
    );
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    await expect(lambda(makeEvent([makeRecord(body())]))).rejects.toThrow(
      /failed 1 of 1 message/
    );
    expect(logger.find('Handler threw')?.level).toBe('error');
  });

  it('reports per-message failures when the event source does', async () => {
    const handler = new RecordingTransactionHandler(
      'recording',
      new Error('BrickLink is down')
    );
    const { lambda } = dispatcher({
      handlers: { sales_transaction_completed: handler },
      reportBatchItemFailures: true,
    });

    const result = await lambda(
      makeEvent([makeRecord(body(), { messageId: 'boom' })])
    );

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'boom' }] });
  });

  it('fails a message for a tenant it does not know', async () => {
    const handler = new RecordingTransactionHandler();
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
      reportBatchItemFailures: true,
    });

    const result = await lambda(
      makeEvent([
        makeRecord(body({ tenantId: 'someone-else' }), { messageId: 'bad-tenant' }),
      ])
    );

    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'bad-tenant' }],
    });
    expect(handler.calls).toHaveLength(0);
    expect(logger.find('Tenant context failed')?.level).toBe('error');
  });

  it('fails a message whose token will not load', async () => {
    const handler = new RecordingTransactionHandler();
    const { lambda } = dispatcher({
      handlers: { sales_transaction_completed: handler },
      tenants: [
        {
          tenantId: 'bamherndon',
          baseUrl: 'https://bamherndon.retail.heartland.us',
          getToken: async () => {
            throw new Error('Secrets Manager is having a day');
          },
        },
      ],
      reportBatchItemFailures: true,
    });

    const result = await lambda(makeEvent([makeRecord(body())]));

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });
  });

  it('keeps going through a batch and names every failure', async () => {
    const handler = new RecordingTransactionHandler();
    const failing = new RecordingTransactionHandler(
      'failing',
      new Error('nope')
    );
    const { lambda } = dispatcher({
      handlers: { sales_transaction_completed: handler },
      reportBatchItemFailures: true,
    });
    void failing;

    const result = await lambda(
      makeEvent([
        makeRecord(body({ tenantId: 'nope-1' }), { messageId: 'm-1' }),
        makeRecord(body(), { messageId: 'm-2' }),
        makeRecord(body({ tenantId: 'nope-2' }), { messageId: 'm-3' }),
      ])
    );

    expect(result).toEqual({
      batchItemFailures: [
        { itemIdentifier: 'm-1' },
        { itemIdentifier: 'm-3' },
      ],
    });
    expect(handler.calls).toHaveLength(1);
  });
});

describe('createDispatcherLambda — poison messages', () => {
  const quarantined: PoisonMessage[] = [];
  const quarantine = async (poison: PoisonMessage) => {
    quarantined.push(poison);
  };

  beforeEach(() => {
    quarantined.length = 0;
  });

  it.each([
    ['a body that is not JSON', 'not json at all'],
    [
      'an unknown schemaVersion',
      JSON.stringify({ ...message(), schemaVersion: 2 }),
    ],
    [
      'an unknown eventType',
      JSON.stringify({ ...message(), eventType: 'item_updated' }),
    ],
    ['a missing tenantId', JSON.stringify({ ...message(), tenantId: '' })],
    [
      'a record that is not an object',
      JSON.stringify({ ...message(), record: 'a string' }),
    ],
  ])('quarantines %s on the first attempt', async (_name, raw) => {
    const handler = new RecordingTransactionHandler();
    const { lambda } = dispatcher({
      handlers: { sales_transaction_completed: handler },
      quarantine,
    });

    const result = await lambda(
      makeEvent([makeRecord(raw, { messageId: 'poison-1' })])
    );

    // Acked, not failed: redelivering it would not change the answer.
    expect(result).toEqual({ batchItemFailures: [] });
    expect(handler.calls).toHaveLength(0);
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]).toMatchObject({
      messageId: 'poison-1',
      attempt: 1,
      body: raw,
      detectedAt: '2026-11-26T12:00:10.000Z',
    });
    expect(quarantined[0].reason).toBeTruthy();
  });

  it('drops a poison message with a warning when no sink is configured', async () => {
    const { lambda, logger } = dispatcher({
      handlers: {
        sales_transaction_completed: new RecordingTransactionHandler(),
      },
    });

    const result = await lambda(makeEvent([makeRecord('not json at all')]));

    expect(result).toEqual({ batchItemFailures: [] });
    expect(logger.find('Poison message')?.level).toBe('error');
    expect(logger.find('No quarantine sink configured')?.level).toBe('warn');
  });

  it('fails the message rather than dropping it when quarantine fails', async () => {
    const { lambda, logger } = dispatcher({
      handlers: {
        sales_transaction_completed: new RecordingTransactionHandler(),
      },
      quarantine: async () => {
        throw new Error('DLQ refused the send');
      },
      reportBatchItemFailures: true,
    });

    const result = await lambda(
      makeEvent([makeRecord('not json at all', { messageId: 'poison-2' })])
    );

    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'poison-2' }],
    });
    expect(logger.find('Quarantine failed')?.level).toBe('error');
  });

  it('bounds the body it logs, while quarantining it whole', async () => {
    const raw = 'x'.repeat(MAX_DETAILS_BYTES * 2);
    const { lambda, logger } = dispatcher({
      handlers: {
        sales_transaction_completed: new RecordingTransactionHandler(),
      },
      quarantine,
    });

    await lambda(makeEvent([makeRecord(raw)]));

    expect(logger.find('Poison message')?.detail).toMatchObject({
      truncated: true,
      bytes: expect.any(Number),
    });
    expect(quarantined[0].body).toBe(raw);
  });
});

describe('createDispatcherLambda — outcome details', () => {
  it('logs a small details object verbatim', async () => {
    const handler = new RecordingTransactionHandler('recording', {
      ok: true,
      details: { linesChecked: 3 },
    });
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    await lambda(makeEvent([makeRecord(body())]));

    expect(logger.find('Handled record (ok=true)')?.detail).toMatchObject({
      details: { linesChecked: 3 },
    });
    expect(logger.find('Full outcome details')).toBeUndefined();
  });

  it('replaces oversized details and keeps the full value at debug', async () => {
    const details = { dump: 'x'.repeat(MAX_DETAILS_BYTES) };
    const handler = new RecordingTransactionHandler('recording', {
      ok: true,
      details,
    });
    const { lambda, logger } = dispatcher({
      handlers: { sales_transaction_completed: handler },
    });

    await lambda(makeEvent([makeRecord(body())]));

    const handled = logger.find('Handled record (ok=true)');
    expect(handled?.detail).toMatchObject({
      details: { truncated: true, bytes: expect.any(Number) },
    });
    const debugLine = logger.find('Full outcome details');
    expect(debugLine?.level).toBe('debug');
    expect(debugLine?.detail).toBe(details);
  });
});
