import {
  DEFAULT_HEADER_VALUE_ALLOWLIST,
  describeEnvelope,
} from '../../src/logging/envelope';
import { makeEvent } from '../helpers/event';

/** The header values of a described envelope. */
function valuesOf(described: Record<string, unknown>): Record<string, string> {
  return described.headerValues as Record<string, string>;
}

/** The header names of a described envelope. */
function namesOf(described: Record<string, unknown>): string[] {
  return described.headerNames as string[];
}

describe('describeEnvelope', () => {
  it('describes the request envelope without the body', () => {
    const described = describeEnvelope(
      makeEvent({
        rawPath: '/bamherndon/sales_transaction_completed',
        body: '{"id":117060}',
      })
    );

    expect(described).toMatchObject({
      rawPath: '/bamherndon/sales_transaction_completed',
      method: 'POST',
      sourceIp: '1.2.3.4',
      requestId: 'req-1',
      timeEpoch: 1767225600000,
    });
    expect(JSON.stringify(described)).not.toContain('117060');
  });

  it('omits the query string, which is also a routing input', () => {
    const described = describeEnvelope(
      makeEvent({ rawQueryString: 'tenant=bamherndon&token=super-secret' })
    );

    expect(JSON.stringify(described)).not.toContain('super-secret');
  });

  it('logs every header name', () => {
    const described = describeEnvelope(
      makeEvent({
        headers: {
          'content-type': 'application/json',
          'x-heartland-signature': 'sig-abc',
          authorization: 'Bearer nope',
        },
      })
    );

    // Presence is the diagnostic that matters while the auth scheme is
    // unknown, and a name carries no secret.
    expect(namesOf(described)).toEqual([
      'authorization',
      'content-type',
      'x-heartland-signature',
    ]);
  });

  it('logs only allowlisted header values', () => {
    const described = describeEnvelope(
      makeEvent({
        headers: {
          'content-type': 'application/json',
          'content-length': '13',
          'user-agent': 'heartland',
          'x-amzn-trace-id': 'Root=1-abc',
          'x-heartland-signature': 'sig-abc',
          authorization: 'Bearer nope',
          cookie: 'session=1',
        },
      })
    );

    expect(valuesOf(described)).toEqual({
      'content-type': 'application/json',
      'content-length': '13',
      'user-agent': 'heartland',
      'x-amzn-trace-id': 'Root=1-abc',
    });
  });

  it('never leaks a credential-bearing header value by default', () => {
    for (const name of ['authorization', 'cookie', 'x-api-key', 'x-signature']) {
      const described = describeEnvelope(
        makeEvent({ headers: { [name]: 'super-secret' } })
      );

      expect(namesOf(described)).toEqual([name]);
      expect(JSON.stringify(described)).not.toContain('super-secret');
      expect(DEFAULT_HEADER_VALUE_ALLOWLIST).not.toContain(name);
    }
  });

  it('takes a wider allowlist, which is how the probe reads what it needs', () => {
    const described = describeEnvelope(
      makeEvent({
        headers: { 'x-heartland-signature': 'sig-abc', cookie: 'session=1' },
      }),
      { headerValueAllowlist: ['x-heartland-signature'] }
    );

    expect(valuesOf(described)).toEqual({
      'x-heartland-signature': 'sig-abc',
    });
  });

  it('takes an empty allowlist as "names only"', () => {
    const described = describeEnvelope(
      makeEvent({ headers: { 'content-type': 'application/json' } }),
      { headerValueAllowlist: [] }
    );

    expect(namesOf(described)).toEqual(['content-type']);
    expect(valuesOf(described)).toEqual({});
  });

  it('matches the allowlist case-insensitively', () => {
    const described = describeEnvelope(
      makeEvent({ headers: { 'Content-Type': 'application/json' } }),
      { headerValueAllowlist: ['CONTENT-TYPE'] }
    );

    expect(valuesOf(described)).toEqual({
      'content-type': 'application/json',
    });
  });

  it('survives an event with no headers and no request context', () => {
    const bare = { rawPath: '/' } as Parameters<typeof describeEnvelope>[0];
    const described = describeEnvelope(bare);

    expect(namesOf(described)).toEqual([]);
    expect(valuesOf(described)).toEqual({});
    expect(described.method).toBeUndefined();
  });

  it('lists a header sent without a value but logs no value for it', () => {
    const described = describeEnvelope(
      makeEvent({
        headers: { 'content-type': undefined, 'x-empty': undefined },
      })
    );

    expect(namesOf(described)).toEqual(['content-type', 'x-empty']);
    expect(valuesOf(described)).toEqual({});
  });
});
