import {
  HeartlandRecord,
  ItemHandler,
  TransactionHandler,
  WebhookOutcome,
  toOutcome,
} from '../../src/handlers/handler';
import { NoopLogger } from '../../src/logging/logger';
import { TenantContext } from '../../src/tenancy/tenant';
import { HeartlandApiClient } from '../../src/clients/heartland-api-client';

function context(tenantId = 'bamherndon'): TenantContext {
  return {
    tenantId,
    baseUrl: `https://${tenantId}.retail.heartland.us`,
    heartland: {} as HeartlandApiClient,
    logger: new NoopLogger(),
  };
}

describe('toOutcome', () => {
  it('treats a void return as success', () => {
    expect(toOutcome(undefined)).toEqual({ ok: true });
  });

  it('passes an explicit outcome through untouched', () => {
    const outcome: WebhookOutcome = { ok: false, details: { reason: 'nope' } };
    expect(toOutcome(outcome)).toBe(outcome);
  });
});

describe('the handler contract', () => {
  /**
   * The point of these: a handler sees the Heartland API's own record —
   * `snake_case`, verbatim, unmodelled — and takes everything tenant-varying
   * from the context. If core ever normalizes the record on the way in, these
   * stop compiling.
   */
  const ticket: HeartlandRecord = {
    id: 77,
    type: 'Ticket',
    total_price: '25.00',
    'completed?': true,
    customer: { id: 4, full_name: 'Ada Lovelace' },
  };

  it('hands a transaction handler the record and the context', async () => {
    const seen: Array<{ record: HeartlandRecord; tenantId: string }> = [];

    const handler: TransactionHandler = {
      name: 'recording',
      async handleTransaction(record, ctx) {
        seen.push({ record, tenantId: ctx.tenantId });
        return { ok: true, details: { id: record.id } };
      },
    };

    const outcome = toOutcome(
      await handler.handleTransaction(ticket, context())
    );

    expect(outcome).toEqual({ ok: true, details: { id: 77 } });
    expect(seen).toEqual([{ record: ticket, tenantId: 'bamherndon' }]);
    // Verbatim: the same object, not a copy and not a renamed projection.
    expect(seen[0].record).toBe(ticket);
    expect(seen[0].record['completed?']).toBe(true);
  });

  it('lets supports() filter on any field of the full record', () => {
    const handler: TransactionHandler = {
      name: 'sales-only',
      supports: (record) => record.type === 'Ticket',
      handleTransaction: async () => undefined,
    };

    expect(handler.supports?.(ticket)).toBe(true);
    expect(handler.supports?.({ id: 78, type: 'Return' })).toBe(false);
  });

  it('reports a void-returning item handler as success', async () => {
    const handler: ItemHandler = {
      name: 'items',
      async handleItemCreated() {},
    };

    expect(toOutcome(await handler.handleItemCreated({ id: 1 }, context()))).toEqual(
      { ok: true }
    );
  });

  it('propagates a throw, which is how a handler asks for redelivery', async () => {
    const boom = new Error('BrickLink is down');
    const handler: ItemHandler = {
      name: 'items',
      handleItemCreated: async () => {
        throw boom;
      },
    };

    await expect(handler.handleItemCreated({ id: 1 }, context())).rejects.toBe(
      boom
    );
  });
});
