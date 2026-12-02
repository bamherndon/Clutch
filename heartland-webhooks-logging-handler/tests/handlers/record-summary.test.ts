import { HeartlandRecord } from 'heartland-webhooks-core';
import { summarizeRecord } from '../../src/handlers/record-summary';

const options = {
  valueAllowlist: ['id', 'type', 'status'],
  presenceChecks: [
    { label: "completed?", path: ["completed?"] },
    { label: 'custom.sub_department', path: ['custom', 'sub_department'] },
  ],
};

describe('summarizeRecord', () => {
  it('lists every top-level key, including ones never allowlisted', () => {
    const record: HeartlandRecord = {
      id: 1,
      type: 'Ticket',
      customer_id: 555,
      total: 25,
    };

    const summary = summarizeRecord(record, options);

    expect(summary.keys).toEqual(['id', 'type', 'customer_id', 'total']);
  });

  it('includes allowlisted fields by value', () => {
    const record: HeartlandRecord = { id: 1, type: 'Ticket', status: 'open' };

    const summary = summarizeRecord(record, options);

    expect(summary.values).toEqual({ id: 1, type: 'Ticket', status: 'open' });
  });

  it('withholds a field never named in the allowlist — the point of allowlisting', () => {
    const record: HeartlandRecord = {
      id: 1,
      customer_id: 555,
      external_id: 'secret-looking-string',
    };

    const summary = summarizeRecord(record, options);

    expect(summary.values).not.toHaveProperty('customer_id');
    expect(summary.values).not.toHaveProperty('external_id');
    // The name is still visible — that is the diagnostic, not the value.
    expect(summary.keys).toContain('customer_id');
  });

  it('omits an allowlisted field that is simply absent, rather than logging a null placeholder', () => {
    const record: HeartlandRecord = { total: 25 };

    const summary = summarizeRecord(record, options);

    expect(summary.values).toEqual({});
  });

  it('reduces an object under an allowlisted name to a type marker instead of logging it', () => {
    // A future Heartland field could reuse a name this package already
    // trusts for a scalar. If it is ever an object, the allowlist must not
    // become a backdoor for it.
    const record: HeartlandRecord = {
      id: { nested: 'customer data could live here' },
    };

    const summary = summarizeRecord(record, options);

    expect(summary.values).toEqual({ id: { type: 'object' } });
    expect(JSON.stringify(summary.values)).not.toContain('customer data');
  });

  it('reduces an array under an allowlisted name to a type marker', () => {
    const record: HeartlandRecord = { type: ['Ticket', 'Return'] };

    const summary = summarizeRecord(record, options);

    expect(summary.values).toEqual({ type: { type: 'array' } });
  });

  it('marks an allowlisted field as unsupported rather than logging a value HeartlandRecord does not rule out', () => {
    // `HeartlandRecord` is `Record<string, unknown>` — nothing at the type
    // level stops a `bigint`, `symbol`, or function from showing up, even
    // though Heartland's JSON responses never produce one.
    const record: HeartlandRecord = { id: Symbol('surprise') };

    const summary = summarizeRecord(record, options);

    expect(summary.values).toEqual({ id: { type: 'unsupported' } });
  });

  it('passes through null for an allowlisted field explicitly sent as null', () => {
    const record: HeartlandRecord = { status: null };

    const summary = summarizeRecord(record, options);

    expect(summary.values).toEqual({ status: null });
  });

  it('reports a nested field present when every segment resolves', () => {
    const record: HeartlandRecord = { custom: { sub_department: 'LEGO' } };

    const summary = summarizeRecord(record, options);

    expect(summary.present['custom.sub_department']).toBe(true);
  });

  it('reports a nested field absent when an intermediate key is missing', () => {
    const record: HeartlandRecord = {};

    const summary = summarizeRecord(record, options);

    expect(summary.present['custom.sub_department']).toBe(false);
  });

  it('reports a nested field absent when an intermediate value is null', () => {
    const record: HeartlandRecord = { custom: null };

    const summary = summarizeRecord(record, options);

    expect(summary.present['custom.sub_department']).toBe(false);
  });

  it('reports a quoted trailing-? field present without reading its value', () => {
    const record: HeartlandRecord = { "completed?": false };

    const summary = summarizeRecord(record, options);

    expect(summary.present["completed?"]).toBe(true);
    expect(summary.values).not.toHaveProperty("completed?");
  });

  it('degrades to an empty summary rather than throwing on a non-object record', () => {
    const notARecord = null as unknown as HeartlandRecord;

    expect(() => summarizeRecord(notARecord, options)).not.toThrow();
    expect(summarizeRecord(notARecord, options)).toEqual({
      keys: [],
      values: {},
      present: {},
    });
  });

  it('degrades to an empty summary for an array masquerading as a record', () => {
    const notARecord = [1, 2, 3] as unknown as HeartlandRecord;

    expect(summarizeRecord(notARecord, options)).toEqual({
      keys: [],
      values: {},
      present: {},
    });
  });
});
