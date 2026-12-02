import {
  HeartlandRecord,
  TenantContext,
  WebhookOutcome,
} from 'heartland-webhooks-core';
import { bindHandlers } from '../../src/dispatch/handler-set';

const context = {} as TenantContext;
const record: HeartlandRecord = { id: 77, type: 'Ticket' };

describe('bindHandlers', () => {
  it('binds nothing when nothing is configured', () => {
    expect(bindHandlers({})).toEqual({});
  });

  it('keys each handler by its event type and keeps its name', () => {
    const bound = bindHandlers({
      sales_transaction_completed: {
        name: 'sales',
        handleTransaction: async () => undefined,
      },
      item_created: {
        name: 'items',
        handleItemCreated: async () => undefined,
      },
    });

    expect(Object.keys(bound).sort()).toEqual([
      'item_created',
      'sales_transaction_completed',
    ]);
    expect(bound.sales_transaction_completed?.name).toBe('sales');
    expect(bound.item_created?.name).toBe('items');
  });

  it('routes handle() to the event-specific method', async () => {
    const seen: Array<{ method: string; record: HeartlandRecord }> = [];
    const bound = bindHandlers({
      sales_transaction_completed: {
        name: 'sales',
        handleTransaction: async (
          value,
          ctx
        ): Promise<WebhookOutcome | void> => {
          expect(ctx).toBe(context);
          seen.push({ method: 'handleTransaction', record: value });
        },
      },
      item_created: {
        name: 'items',
        handleItemCreated: async (value) => {
          seen.push({ method: 'handleItemCreated', record: value });
        },
      },
    });

    await bound.sales_transaction_completed?.handle(record, context);
    await bound.item_created?.handle(record, context);

    expect(seen).toEqual([
      { method: 'handleTransaction', record },
      { method: 'handleItemCreated', record },
    ]);
  });

  it('treats a missing supports() as "handles everything"', () => {
    const bound = bindHandlers({
      sales_transaction_completed: {
        name: 'sales',
        handleTransaction: async () => undefined,
      },
      item_created: {
        name: 'items',
        handleItemCreated: async () => undefined,
      },
    });

    expect(bound.sales_transaction_completed?.supports(record)).toBe(true);
    expect(bound.item_created?.supports(record)).toBe(true);
  });

  it('delegates to supports() when there is one, with the full record', () => {
    const saw: HeartlandRecord[] = [];
    const bound = bindHandlers({
      sales_transaction_completed: {
        name: 'sales',
        supports: (value) => {
          saw.push(value);
          return value.type === 'Ticket';
        },
        handleTransaction: async () => undefined,
      },
    });

    expect(bound.sales_transaction_completed?.supports(record)).toBe(true);
    expect(bound.sales_transaction_completed?.supports({ type: 'Return' })).toBe(
      false
    );
    expect(saw[0]).toBe(record);
  });

  it('keeps `this` bound, so a class handler can use its own fields', async () => {
    class Stateful {
      readonly name = 'stateful';
      private readonly wanted = 'Ticket';
      readonly handled: HeartlandRecord[] = [];

      supports(value: HeartlandRecord): boolean {
        return value.type === this.wanted;
      }

      async handleTransaction(value: HeartlandRecord): Promise<void> {
        this.handled.push(value);
      }
    }

    const handler = new Stateful();
    const bound = bindHandlers({ sales_transaction_completed: handler });

    expect(bound.sales_transaction_completed?.supports(record)).toBe(true);
    await bound.sales_transaction_completed?.handle(record, context);
    expect(handler.handled).toEqual([record]);
  });
});
