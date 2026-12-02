import { HeartlandRecord, ItemHandler } from 'heartland-webhooks-core';
import { LoggingItemHandler } from '../../src/handlers/logging-item-handler';
import { RecordingLogger } from '../helpers/recording-logger';
import { makeContext } from '../helpers/tenant-context';

describe('LoggingItemHandler', () => {
  const item: HeartlandRecord = {
    id: 42,
    description: 'LEGO Star Wars Set',
    cost: 19.99,
    price: 39.99,
    custom: { sub_department: 'LEGO' },
  };

  it('reports success for a well-formed item record', async () => {
    const handler = new LoggingItemHandler();
    const outcome = await handler.handleItemCreated(item, makeContext());

    expect(outcome.ok).toBe(true);
  });

  it('logs field names at info but withholds price, cost, and description values', async () => {
    const handler = new LoggingItemHandler();
    const logger = new RecordingLogger();

    await handler.handleItemCreated(item, makeContext('bamherndon', logger));

    const line = logger.find('item record received');
    const detail = line?.detail as {
      keys: string[];
      values: Record<string, unknown>;
    };
    expect(detail.keys).toEqual(['id', 'description', 'cost', 'price', 'custom']);
    expect(detail.values).toEqual({ id: 42 });
    expect(JSON.stringify(detail)).not.toContain('39.99');
    expect(JSON.stringify(detail)).not.toContain('LEGO Star Wars Set');
  });

  it('confirms custom.sub_department is present without logging its value', async () => {
    const handler = new LoggingItemHandler();
    const logger = new RecordingLogger();

    await handler.handleItemCreated(item, makeContext('bamherndon', logger));

    const line = logger.find('item record received');
    const detail = line?.detail as {
      present: Record<string, boolean>;
      values: Record<string, unknown>;
    };
    expect(detail.present['custom.sub_department']).toBe(true);
    // The nested object itself never surfaces under the allowlist — `custom`
    // was never named in it.
    expect(JSON.stringify(detail.values)).not.toContain('sub_department');
  });

  it('reports custom.sub_department absent when custom is missing entirely', async () => {
    const handler = new LoggingItemHandler();
    const logger = new RecordingLogger();
    const bareItem: HeartlandRecord = { id: 1 };

    await handler.handleItemCreated(bareItem, makeContext('bamherndon', logger));

    const line = logger.find('item record received');
    const detail = line?.detail as { present: Record<string, boolean> };
    expect(detail.present['custom.sub_department']).toBe(false);
  });

  it('puts the full item record behind debug only', async () => {
    const handler = new LoggingItemHandler();
    const logger = new RecordingLogger();

    await handler.handleItemCreated(item, makeContext('bamherndon', logger));

    const debugLine = logger.find('item record (full)');
    expect(debugLine?.level).toBe('debug');
    expect(debugLine?.detail).toBe(item);
    expect(logger.atLevel('info').some((line) => line.detail === item)).toBe(false);
  });

  it('never throws on a malformed record', async () => {
    const handler = new LoggingItemHandler();
    const hostile = 42 as unknown as HeartlandRecord;

    await expect(
      handler.handleItemCreated(hostile, makeContext())
    ).resolves.toEqual(expect.objectContaining({ ok: true }));
  });

  it('omits supports(), so it is never asked to filter anything', () => {
    const handler: ItemHandler = new LoggingItemHandler();
    expect(handler.supports).toBeUndefined();
  });
});
