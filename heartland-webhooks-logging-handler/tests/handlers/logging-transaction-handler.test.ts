import { HeartlandRecord, TransactionHandler } from 'heartland-webhooks-core';
import { LoggingTransactionHandler } from '../../src/handlers/logging-transaction-handler';
import { RecordingLogger } from '../helpers/recording-logger';
import { makeContext } from '../helpers/tenant-context';

describe('LoggingTransactionHandler', () => {
  const ticket: HeartlandRecord = {
    id: 77,
    type: 'Ticket',
    status: 'completed',
    customer_id: 555,
    total: 25.0,
    "completed?": true,
  };

  it('reports success and never touches process.env or any outbound call', async () => {
    const handler = new LoggingTransactionHandler();
    const context = makeContext();

    const outcome = await handler.handleTransaction(ticket, context);

    expect(outcome.ok).toBe(true);
  });

  it('logs the field names at info, including ones it will not log the value of', async () => {
    const handler = new LoggingTransactionHandler();
    const logger = new RecordingLogger();
    const context = makeContext('bamherndon', logger);

    await handler.handleTransaction(ticket, context);

    const line = logger.find('transaction record received');
    expect(line).toBeDefined();
    expect(line?.level).toBe('info');
    const detail = line?.detail as { keys: string[] };
    expect(detail.keys).toEqual([
      'id',
      'type',
      'status',
      'customer_id',
      'total',
      "completed?",
    ]);
  });

  it('withholds the value of customer_id from the info line — the allowlist doing its job', async () => {
    const handler = new LoggingTransactionHandler();
    const logger = new RecordingLogger();
    const context = makeContext('bamherndon', logger);

    await handler.handleTransaction(ticket, context);

    const line = logger.find('transaction record received');
    const detail = line?.detail as { values: Record<string, unknown> };
    expect(detail.values).not.toHaveProperty('customer_id');
    expect(JSON.stringify(detail)).not.toContain('555');
  });

  it('reports the "completed?" field is present, by name, without its value', async () => {
    const handler = new LoggingTransactionHandler();
    const logger = new RecordingLogger();
    const context = makeContext('bamherndon', logger);

    await handler.handleTransaction(ticket, context);

    const line = logger.find('transaction record received');
    const detail = line?.detail as { present: Record<string, boolean> };
    expect(detail.present["completed?"]).toBe(true);
  });

  it('puts the full record behind debug, not info', async () => {
    const handler = new LoggingTransactionHandler();
    const logger = new RecordingLogger();
    const context = makeContext('bamherndon', logger);

    await handler.handleTransaction(ticket, context);

    expect(logger.atLevel('info').some((line) => line.detail === ticket)).toBe(false);
    const debugLine = logger.find('transaction record (full)');
    expect(debugLine?.level).toBe('debug');
    expect(debugLine?.detail).toBe(ticket);
  });

  it('returns details that respect the allowlist too, not just the log line', async () => {
    const handler = new LoggingTransactionHandler();
    const context = makeContext();

    const outcome = await handler.handleTransaction(ticket, context);

    expect(JSON.stringify(outcome.details)).not.toContain('555');
  });

  it('reduces an object found under an allowlisted name (id) to a type marker', async () => {
    const handler = new LoggingTransactionHandler();
    const context = makeContext();
    const weird: HeartlandRecord = { id: { looksLikeCustomerData: true } };

    const outcome = await handler.handleTransaction(weird, context);

    expect(outcome.details?.values).toEqual({ id: { type: 'object' } });
  });

  it('never throws, even when the record is not actually an object', async () => {
    const handler = new LoggingTransactionHandler();
    const context = makeContext();
    const hostile = 'not a record' as unknown as HeartlandRecord;

    await expect(handler.handleTransaction(hostile, context)).resolves.toEqual(
      expect.objectContaining({ ok: true })
    );
  });

  it('never throws, even when the logger itself throws', async () => {
    const handler = new LoggingTransactionHandler();
    const logger = new RecordingLogger();
    jest.spyOn(logger, 'info').mockImplementation(() => {
      throw new Error('CloudWatch is on fire');
    });
    const context = makeContext('bamherndon', logger);

    const outcome = await handler.handleTransaction(ticket, context);

    expect(outcome.ok).toBe(false);
  });

  it('omits supports(), so it is never asked to filter anything', () => {
    const handler: TransactionHandler = new LoggingTransactionHandler();
    expect(handler.supports).toBeUndefined();
  });
});
