/**
 * Webhook URL construction.
 *
 * [ADR-0011](../../heartland-webhooks-core/design/adr/0011-tenant-id-required-in-webhook-url.md)
 * makes the tenant id a *required* path segment of every registered webhook
 * URL, and says the invariant is enforced where the URL is constructed —
 * which is here, because this is the only module that knows the URL.
 *
 * So this module takes a tenant id and an event, never a URL. There is no
 * function that accepts a finished webhook URL as free text, which is the
 * whole point: `https://<fn-url>/<tenantId>/<event>` cannot be fat-fingered
 * into something that resolves to no tenant, because nobody types it.
 *
 * [Issue #45](https://github.com/bamherndon/Clutch/issues/45) extends the same
 * reasoning to the environment: every path also carries a required `live` or
 * `shadow` segment, trailing the tenant and event rather than leading them, so
 * core's `fromPathSegment(0)` resolver — which reads the tenant id from
 * segment 0 under ADR-0011 — is untouched. A registration cannot be pointed at
 * the wrong environment by editing one segment of someone else's URL, because
 * the environment segment is always there to notice, and building a path or
 * URL without one is a compile error here, not a runtime surprise.
 *
 * Deliberately free of any `aws-cdk-lib` import. These are string rules, they
 * are the rules a human registering a webhook by hand needs too, and keeping
 * them unit-testable without a `Stack` is worth more than the convenience of
 * resolving a CDK token in here. Tokens are rejected on purpose — see
 * {@link webhookUrl}.
 */

import {
  CLUTCH_ENVIRONMENTS,
  ClutchEnvironment,
} from './clutch-environment';

/** The short event name that appears in the URL path. */
export type WebhookEvent = 'transaction' | 'item';

/** Every event with a registered endpoint today, in URL order. */
export const WEBHOOK_EVENTS: readonly WebhookEvent[] = ['transaction', 'item'];

/**
 * Path segment → the Heartland event name a webhook is registered against.
 *
 * The URL carries the short name and the registration carries Heartland's, so
 * the two have to be kept in step somewhere; here is better than in whatever
 * script happens to call the registration API.
 */
export const HEARTLAND_EVENT_NAMES: Record<WebhookEvent, string> = {
  transaction: 'sales_transaction_completed',
  item: 'item_created',
};

/**
 * Tenant ids that are safe as a URL path segment and as a CloudFormation
 * logical-id fragment: lowercase alphanumeric with internal hyphens.
 *
 * Stricter than core's resolver, which only trims whitespace
 * (`src/tenancy/resolver.ts`). That asymmetry is intended — the resolver reads
 * whatever arrived and has to cope, while this builds what we register and can
 * insist. A tenant id that needs percent-encoding to survive a URL is a
 * deployment mistake, not a runtime case to handle.
 */
const TENANT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A registered endpoint: where Heartland posts, and what it posts about. */
export interface WebhookEndpoint {
  tenantId: string;
  event: WebhookEvent;
  /** Which deployment this endpoint belongs to. */
  environment: ClutchEnvironment;
  /** The Heartland event name this endpoint is registered against. */
  heartlandEventName: string;
  /** `/<tenantId>/<event>/<environment>` */
  path: string;
  /** The full URL to register with Heartland. */
  url: string;
}

/**
 * `/<tenantId>/<event>/<environment>` — the path half of a webhook URL.
 *
 * This is the function a CDK construct uses, because the host half is a
 * CloudFormation token at synth time and there is nothing useful to validate
 * about it. The tenant segment is validated here, so a construct that joins a
 * domain to this path cannot produce a tenant-less URL — and, as of #45, the
 * same is true of the environment: it trails the event rather than leading
 * the path, so segment 0 stays the tenant id core's `fromPathSegment(0)`
 * resolver reads.
 */
export function webhookPath(
  tenantId: string,
  event: WebhookEvent,
  environment: ClutchEnvironment
): string {
  return `/${requireTenantId(tenantId)}/${requireEvent(event)}/${requireEnvironmentSegment(environment)}`;
}

/**
 * The full URL to register, from a base URL, a tenant, and an environment.
 *
 * `baseUrl` must be an origin — `https://host`, with no path of its own. A
 * base URL carrying a path would push the tenant off segment 0, which is where
 * core's default `fromPathSegment(0)` resolver looks, and the resulting
 * endpoint would answer "could not resolve a tenant" for every request. That
 * is exactly the silently-unroutable endpoint ADR-0011 exists to prevent, so
 * it is rejected rather than accommodated.
 */
export function webhookUrl(
  baseUrl: string,
  tenantId: string,
  event: WebhookEvent,
  environment: ClutchEnvironment
): string {
  return `${requireOrigin(baseUrl)}${webhookPath(tenantId, event, environment)}`;
}

/**
 * Every endpoint for a set of tenants in one environment — the list a
 * deployment registers.
 *
 * Rejects duplicate tenant ids: two endpoints with the same URL registered
 * against the same event means one tenant's webhook is quietly delivering
 * another's traffic, and the registration call would succeed.
 */
export function webhookEndpoints(
  baseUrl: string,
  tenantIds: readonly string[],
  environment: ClutchEnvironment,
  events: readonly WebhookEvent[] = WEBHOOK_EVENTS
): WebhookEndpoint[] {
  const origin = requireOrigin(baseUrl);
  return endpointsFor(tenantIds, events, environment, (tenantId, event) =>
    webhookUrl(origin, tenantId, event, environment)
  );
}

/**
 * The same list, built from a host that is still a token.
 *
 * Takes a `(tenantId, event) => url` so a caller holding an unresolved
 * CloudFormation domain name can join it itself; everything else about the
 * list — tenant validation, duplicate rejection, the Heartland event names,
 * the environment segment — stays in one place.
 */
export function webhookEndpointsFrom(
  tenantIds: readonly string[],
  events: readonly WebhookEvent[],
  environment: ClutchEnvironment,
  urlFor: (tenantId: string, event: WebhookEvent) => string
): WebhookEndpoint[] {
  return endpointsFor(tenantIds, events, environment, urlFor);
}

function endpointsFor(
  tenantIds: readonly string[],
  events: readonly WebhookEvent[],
  environment: ClutchEnvironment,
  urlFor: (tenantId: string, event: WebhookEvent) => string
): WebhookEndpoint[] {
  const ids = requireTenantIds(tenantIds);
  const wanted = requireEvents(events);
  const env = requireEnvironmentSegment(environment);

  return ids.flatMap((tenantId) =>
    wanted.map((event) => ({
      tenantId,
      event,
      environment: env,
      heartlandEventName: HEARTLAND_EVENT_NAMES[event],
      path: webhookPath(tenantId, event, env),
      url: urlFor(tenantId, event),
    }))
  );
}

/**
 * A CloudFormation-output-safe fragment of a tenant id.
 *
 * Output names are alphanumeric only, and a hyphenated tenant id is both legal
 * and likely.
 */
export function tenantLogicalId(tenantId: string): string {
  const id = requireTenantId(tenantId);
  return id
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function requireTenantIds(tenantIds: readonly string[]): string[] {
  if (tenantIds.length === 0) {
    return fail(
      'at least one tenant id is required; a deployment with no tenants has ' +
        'no webhook URL to register'
    );
  }

  const seen = new Set<string>();
  return tenantIds.map((candidate) => {
    const tenantId = requireTenantId(candidate);
    if (seen.has(tenantId)) {
      return fail(`duplicate tenant id ${JSON.stringify(tenantId)}`);
    }
    seen.add(tenantId);
    return tenantId;
  });
}

function requireTenantId(tenantId: string): string {
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    return fail(
      'a tenant id is required in every webhook URL ' +
        '(see ADR-0011); got ' +
        JSON.stringify(tenantId)
    );
  }
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    return fail(
      `tenant id ${JSON.stringify(tenantId)} is not usable as a URL path ` +
        'segment; expected lowercase letters, digits, and internal hyphens ' +
        `matching ${TENANT_ID_PATTERN}`
    );
  }
  return tenantId;
}

function requireEvents(events: readonly WebhookEvent[]): WebhookEvent[] {
  if (events.length === 0) {
    return fail('at least one event is required');
  }
  return events.map(requireEvent);
}

function requireEvent(event: WebhookEvent): WebhookEvent {
  if (!WEBHOOK_EVENTS.includes(event)) {
    return fail(
      `unknown webhook event ${JSON.stringify(event)}; known events: ` +
        WEBHOOK_EVENTS.join(', ')
    );
  }
  return event;
}

/**
 * The environment segment, validated the same way the tenant id is.
 *
 * A missing or misspelled environment is exactly the "shadow config
 * accidentally naming a live tenant" failure mode #45 was written to rule
 * out — so, like the tenant id, there is no default and no fallback here.
 */
function requireEnvironmentSegment(
  environment: ClutchEnvironment
): ClutchEnvironment {
  if (typeof environment !== 'string' || environment.length === 0) {
    return fail(
      'an environment is required in every webhook URL (see issue #45); ' +
        `got ${JSON.stringify(environment)}`
    );
  }
  if (!CLUTCH_ENVIRONMENTS.includes(environment)) {
    return fail(
      `unknown environment ${JSON.stringify(environment)}; known ` +
        `environments: ${CLUTCH_ENVIRONMENTS.join(', ')}`
    );
  }
  return environment;
}

/**
 * `https://host` with nothing after it.
 *
 * The token check is first because its failure is the confusing one: a CDK
 * token stringifies to `${Token[TOKEN.123]}`, which `new URL()` happily parses
 * and which would then be rejected for the wrong reason.
 */
function requireOrigin(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    return fail(`a base URL is required; got ${JSON.stringify(baseUrl)}`);
  }
  if (baseUrl.includes('${Token[') || baseUrl.includes('${TOKEN[')) {
    return fail(
      'base URL contains an unresolved CDK token, which cannot be validated ' +
        'as a URL at synthesis time. Join webhookPath() to the domain inside ' +
        'the construct instead'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return fail(`base URL ${JSON.stringify(baseUrl)} is not a valid URL`);
  }

  if (parsed.protocol !== 'https:') {
    return fail(
      `base URL ${JSON.stringify(baseUrl)} must use https; webhooks carry ` +
        'store data and the receiver has no way to upgrade a plaintext request'
    );
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return fail(
      `base URL ${JSON.stringify(baseUrl)} must be a bare origin ` +
        '("https://host"). A path, query, or fragment on the base would push ' +
        'the tenant id off the first path segment, where core\'s ' +
        'fromPathSegment(0) resolver reads it'
    );
  }

  return `${parsed.protocol}//${parsed.host}`;
}

function fail(reason: string): never {
  throw new Error(`Invalid webhook URL: ${reason}`);
}
