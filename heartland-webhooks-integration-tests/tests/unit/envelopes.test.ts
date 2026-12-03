import { parseQueueMessage } from 'heartland-webhooks-core';
import { poisonEnvelope, syntheticQueueMessage } from '../../src/envelopes';

describe('poisonEnvelope', () => {
  it('is rejected by parseQueueMessage on an unsupported schemaVersion', () => {
    const parsed = parseQueueMessage(JSON.parse(poisonEnvelope()));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain('unsupported schemaVersion');
    }
  });
});

describe('syntheticQueueMessage', () => {
  it('builds a message that round-trips through parseQueueMessage', () => {
    const message = syntheticQueueMessage({
      eventType: 'item_created',
      tenantId: 'shadow-idempotency-probe',
      recordId: 7,
      record: { id: 7, custom: { sub_department: 'minifigures' } },
    });

    const parsed = parseQueueMessage(JSON.parse(JSON.stringify(message)));
    expect(parsed).toEqual({ ok: true, value: message });
  });

  it('derives the same idempotencyKey a real receiver would, for the same inputs', () => {
    const first = syntheticQueueMessage({
      eventType: 'sales_transaction_completed',
      tenantId: 't1',
      recordId: 99,
      record: { id: 99 },
    });
    const second = syntheticQueueMessage({
      eventType: 'sales_transaction_completed',
      tenantId: 't1',
      recordId: 99,
      record: { id: 99, total: 'differs-but-key-does-not' },
    });

    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.idempotencyKey).toBe('t1:sales_transaction_completed:99');
  });
});
