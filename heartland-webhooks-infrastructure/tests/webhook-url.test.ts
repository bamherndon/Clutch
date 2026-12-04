import {
  HEARTLAND_EVENT_NAMES,
  WEBHOOK_EVENTS,
  WebhookEvent,
  tenantLogicalId,
  webhookEndpoints,
  webhookPath,
  webhookUrl,
} from '../src';

const BASE = 'https://abc123.lambda-url.us-east-1.on.aws';

describe('a webhook URL cannot be built without a tenant segment', () => {
  it('puts the tenant first, the event second, and the environment third', () => {
    // ADR-0011's shape for the first two: core's default resolver is
    // fromPathSegment(0), so the tenant has to be the first segment. #45 adds
    // the environment as a required third segment rather than disturbing
    // that ordering.
    expect(webhookUrl(BASE, 'bamherndon', 'transaction', 'live')).toBe(
      'https://abc123.lambda-url.us-east-1.on.aws/bamherndon/transaction/live'
    );
    expect(webhookPath('bamherndon', 'item', 'shadow')).toBe(
      '/bamherndon/item/shadow'
    );
  });

  it('resolves to the tenant id under core\'s fromPathSegment(0) rules', () => {
    // Replicates what core's resolver does to rawPath, so this test fails if
    // the path shape and the resolver ever disagree.
    const segments = webhookPath('bam-herndon', 'transaction', 'live')
      .split('/')
      .filter((segment) => segment.length > 0);
    expect(segments[0]).toBe('bam-herndon');
    expect(segments[1]).toBe('transaction');
    expect(segments[2]).toBe('live');
  });

  it.each([
    ['an empty string', ''],
    ['whitespace', '   '],
    ['a slash', 'bam/herndon'],
    ['a leading slash', '/bamherndon'],
    ['path traversal', '..'],
    ['uppercase', 'BamHerndon'],
    ['a space', 'bam herndon'],
    ['a trailing hyphen', 'bamherndon-'],
    ['a query separator', 'bamherndon?x=1'],
  ])('refuses %s as a tenant id', (_label, tenantId) => {
    expect(() => webhookPath(tenantId, 'transaction', 'live')).toThrow(
      /Invalid webhook URL/
    );
  });

  it('refuses a missing tenant id even when typed around', () => {
    expect(() =>
      webhookPath(undefined as unknown as string, 'transaction', 'live')
    ).toThrow(/a tenant id is required in every webhook URL/);
  });

  it('refuses an unknown event', () => {
    expect(() =>
      webhookPath('bamherndon', 'inventory' as WebhookEvent, 'live')
    ).toThrow(/unknown webhook event/);
  });
});

describe('a webhook URL cannot be built without an environment segment', () => {
  // The same reasoning ADR-0011 applies to the tenant id: a shadow deployment
  // that silently defaulted to no environment, or to the wrong one, is
  // exactly the "shadow config accidentally naming a live tenant" failure
  // mode #45 calls out as the dangerous one.
  it.each([
    ['an empty string', ''],
    ['uppercase', 'Live'],
    ['an unknown environment', 'staging'],
  ])('refuses %s as an environment', (_label, environment) => {
    expect(() =>
      webhookPath('bamherndon', 'transaction', environment as 'live')
    ).toThrow(/Invalid webhook URL/);
  });

  it('refuses a missing environment even when typed around', () => {
    expect(() =>
      webhookPath('bamherndon', 'transaction', undefined as unknown as 'live')
    ).toThrow(/an environment is required in every webhook URL/);
  });

  it('accepts both known environments', () => {
    expect(webhookPath('bamherndon', 'transaction', 'live')).toContain('/live');
    expect(webhookPath('bamherndon', 'transaction', 'shadow')).toContain(
      '/shadow'
    );
  });
});

describe('the base URL', () => {
  it('refuses a base URL that already has a path', () => {
    // A path on the base pushes the tenant off segment 0 and the endpoint
    // answers "could not resolve a tenant" for every request — the silently
    // unroutable endpoint ADR-0011 exists to prevent.
    expect(() =>
      webhookUrl(`${BASE}/prod`, 'bamherndon', 'transaction', 'live')
    ).toThrow(/must be a bare origin/);
  });

  it.each([
    ['a query string', `${BASE}/?stage=prod`],
    ['a fragment', `${BASE}/#x`],
  ])('refuses a base URL with %s', (_label, base) => {
    expect(() => webhookUrl(base, 'bamherndon', 'transaction', 'live')).toThrow(
      /must be a bare origin/
    );
  });

  it('accepts a base URL with the bare trailing slash a Function URL has', () => {
    expect(webhookUrl(`${BASE}/`, 'bamherndon', 'transaction', 'live')).toBe(
      `${BASE}/bamherndon/transaction/live`
    );
  });

  it('refuses plaintext http', () => {
    expect(() =>
      webhookUrl('http://example.test', 'bamherndon', 'transaction', 'live')
    ).toThrow(/must use https/);
  });

  it('refuses an unresolved CDK token with an actionable message', () => {
    // The construct path joins webhookPath() to a token domain itself; this
    // rejection is what stops someone passing `distribution.domainName`
    // straight in and getting a URL containing the literal token text.
    expect(() =>
      webhookUrl(
        'https://${Token[TOKEN.123]}',
        'bamherndon',
        'transaction',
        'live'
      )
    ).toThrow(/unresolved CDK token/);
  });

  it('refuses a base URL that is not a URL', () => {
    expect(() =>
      webhookUrl('not a url', 'bamherndon', 'transaction', 'live')
    ).toThrow(/is not a valid URL/);
  });
});

describe('webhookEndpoints', () => {
  it('builds one endpoint per tenant per event, with Heartland event names', () => {
    const endpoints = webhookEndpoints(
      BASE,
      ['bamherndon', 'other-store'],
      'live'
    );

    expect(endpoints).toHaveLength(4);
    expect(endpoints.map((endpoint) => endpoint.url)).toEqual([
      `${BASE}/bamherndon/transaction/live`,
      `${BASE}/bamherndon/item/live`,
      `${BASE}/other-store/transaction/live`,
      `${BASE}/other-store/item/live`,
    ]);
    expect(
      endpoints.map((endpoint) => endpoint.heartlandEventName)
    ).toEqual([
      'sales_transaction_completed',
      'item_created',
      'sales_transaction_completed',
      'item_created',
    ]);
    expect(endpoints.every((endpoint) => endpoint.environment === 'live')).toBe(
      true
    );
  });

  it('narrows to the requested events', () => {
    const endpoints = webhookEndpoints(BASE, ['bamherndon'], 'live', ['item']);
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0].event).toBe('item');
  });

  it('refuses a deployment with no tenants', () => {
    expect(() => webhookEndpoints(BASE, [], 'live')).toThrow(
      /at least one tenant id is required/
    );
  });

  it('refuses no events', () => {
    expect(() => webhookEndpoints(BASE, ['bamherndon'], 'live', [])).toThrow(
      /at least one event is required/
    );
  });

  it('refuses a duplicate tenant id', () => {
    // Two endpoints with the same URL registered for the same event means one
    // tenant's webhook is delivering another's traffic, and Heartland would
    // accept both registrations happily.
    expect(() =>
      webhookEndpoints(BASE, ['bamherndon', 'bamherndon'], 'live')
    ).toThrow(/duplicate tenant id/);
  });

  it('produces different URLs for the same tenant and event in each environment', () => {
    // The whole point of #45's path segment: a registration cannot be
    // pointed at the wrong environment by editing one other segment, because
    // the environment one is always there and always different.
    const live = webhookEndpoints(BASE, ['bamherndon'], 'live', ['transaction']);
    const shadow = webhookEndpoints(BASE, ['bamherndon'], 'shadow', [
      'transaction',
    ]);
    expect(live[0].url).not.toBe(shadow[0].url);
  });
});

describe('event name mapping', () => {
  it('maps every URL event to a Heartland event name', () => {
    for (const event of WEBHOOK_EVENTS) {
      expect(HEARTLAND_EVENT_NAMES[event]).toBeTruthy();
    }
    expect(Object.keys(HEARTLAND_EVENT_NAMES).sort()).toEqual(
      [...WEBHOOK_EVENTS].sort()
    );
  });
});

describe('tenantLogicalId', () => {
  it('makes a hyphenated tenant id safe as a CloudFormation output name', () => {
    expect(tenantLogicalId('bam-herndon')).toBe('BamHerndon');
    expect(tenantLogicalId('bamherndon')).toBe('Bamherndon');
    expect(tenantLogicalId('store-2-north')).toBe('Store2North');
  });

  it('applies the same tenant-id rules', () => {
    expect(() => tenantLogicalId('Bad Id')).toThrow(/Invalid webhook URL/);
  });
});
