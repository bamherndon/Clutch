/**
 * Everything this package reads from the environment, in one place.
 *
 * Two kinds of value live here, and they are not interchangeable:
 *
 * - **A pointer to the shadow stack** (`CLUTCH_STACK_NAME`) and **Heartland
 *   fixture ids** (`SHADOW_TRANSACTION_RECORD_ID`, …). These are things a
 *   human has to supply and nothing else could derive, so an environment
 *   variable is the right place for them.
 * - **Everything the stack itself knows** — queue URLs, log group names, the
 *   webhook URL, which environment it is. None of that is read from here.
 *   It comes from `shadow/stack-outputs.ts`, resolved fresh against the real
 *   stack on every run. That split is the whole point of the shadow guard:
 *   a typo in `CLUTCH_STACK_NAME` points this package at the wrong *stack*,
 *   but it cannot make that stack's own `clutch:environment` tag say
 *   "shadow" when it does not.
 */

export class MissingConfigError extends Error {
  constructor(variable: string, why: string) {
    super(`Missing required environment variable ${variable}: ${why}`);
    this.name = 'MissingConfigError';
  }
}

function requireEnv(name: string, why: string): string {
  const value = process.env[name];
  if (!value) {
    throw new MissingConfigError(name, why);
  }
  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

/**
 * Which CloudFormation stack to inspect.
 *
 * This is a locator, not a trust decision — see the module comment. Whatever
 * stack this names, the shadow guard reads *that stack's own* `Environment`
 * output and refuses to run against anything but `shadow`.
 */
export function stackName(): string {
  return requireEnv(
    'CLUTCH_STACK_NAME',
    'the name of the deployed CloudFormation stack to run against. There is ' +
      'no default: a guessed stack name that happened to resolve to the ' +
      'live stack would be exactly the mistake the shadow guard exists to ' +
      'catch, so there is nothing safe to fall back to.'
  );
}

/** AWS region the stack lives in. Defaults the way the CDK app itself does. */
export function region(): string {
  return optionalEnv('AWS_REGION') ?? optionalEnv('AWS_DEFAULT_REGION') ?? 'us-east-1';
}

export interface ShadowFixture {
  tenantId: string;
  recordId: number;
}

/**
 * A `sales_transaction_completed` record known to exist in the shadow
 * Heartland tenant, for the happy-path test. Supplied by a human because
 * nothing in this package can discover "an id that exists" on its own —
 * that is the one piece of shadow-environment state this suite does not own.
 */
export function shadowTransactionFixture(): ShadowFixture {
  return {
    tenantId: requireEnv(
      'SHADOW_TENANT_ID',
      'the tenant id the shadow Heartland tenant is registered under'
    ),
    recordId: requireInteger(
      'SHADOW_TRANSACTION_RECORD_ID',
      'the id of a real ticket in the shadow Heartland instance, for the ' +
        'happy-path test (test 1) to trigger and verify'
    ),
  };
}

function requireInteger(name: string, why: string): number {
  const raw = requireEnv(name, why);
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new MissingConfigError(name, `${why} (got non-integer "${raw}")`);
  }
  return value;
}

export interface ShadowHeartlandCredentials {
  baseUrl: string;
  token: string;
}

/**
 * Credentials for calling the shadow Heartland tenant directly — separate
 * from the AWS credentials this package otherwise uses entirely through the
 * default provider chain.
 *
 * Used only by the fixture-capture step of the happy-path test, to observe
 * `GET /api/sales/tickets/{id}` the same way the receiver does and save the
 * literal response as a core fixture. Not read by core or by any deployed
 * Lambda — those load this the same way production does, through
 * `TenantConfig.getToken`, never `process.env` (see CLAUDE.md invariant 2).
 * This is a test's own credential, for a direct, out-of-band observation.
 */
export function shadowHeartlandCredentials(): ShadowHeartlandCredentials {
  return {
    baseUrl: requireEnv(
      'SHADOW_HEARTLAND_BASE_URL',
      'the shadow Heartland tenant\'s base URL (e.g. ' +
        'https://bamherndon-shadow.retail.heartland.us), for the ' +
        'fixture-capture step of the happy-path test to call directly'
    ),
    token: requireEnv(
      'SHADOW_HEARTLAND_TOKEN',
      'an API token for the shadow Heartland tenant, for the fixture-capture ' +
        'step of the happy-path test to call GET /api/sales/tickets/{id} directly'
    ),
  };
}
