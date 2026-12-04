/**
 * The deployment environment: `live` or `shadow`.
 *
 * [Issue #45](https://github.com/bamherndon/Clutch/issues/45) put both
 * environments in one AWS account, with the explicit requirement that moving
 * `shadow` into its own account later is a configuration change, not a
 * refactor (see `design/adr/0001-two-environments-one-account.md` in this
 * package). That requirement is why this type exists as a module of its own
 * rather than a `string` scattered through props: every place that needs to
 * know which environment it is building reaches for the same type, the same
 * validation, and the same naming helpers, so a resource cannot be declared
 * without one and two environments cannot collide on a name by accident.
 *
 * Deliberately free of any `aws-cdk-lib` import, the same reasoning
 * `webhook-url.ts` gives for staying pure: these are string rules, not CDK
 * behavior, and keeping them unit-testable without a `Stack` costs nothing.
 */

export type ClutchEnvironment = 'live' | 'shadow';

/** Every environment this app deploys, in the order `createApp` builds them. */
export const CLUTCH_ENVIRONMENTS: readonly ClutchEnvironment[] = [
  'live',
  'shadow',
];

/**
 * Env var every Lambda in the pipeline receives, naming its own environment.
 *
 * This is the answer to "how do I tell from a log line which environment I'm
 * reading" — a receiver or dispatcher invocation can always say which one it
 * is without inferring it from a queue ARN or a CloudFront domain.
 */
export const CLUTCH_ENVIRONMENT_ENV = 'CLUTCH_ENVIRONMENT';

/**
 * Validate a value as a {@link ClutchEnvironment}, or fail with a message
 * naming the valid set.
 *
 * Every construct that takes an environment runs it through this first,
 * mirroring `webhook-url.ts`'s `requireTenantId`: a typo here is a deployment
 * mistake to catch at synthesis, not a runtime case to tolerate.
 */
export function requireClutchEnvironment(
  environment: ClutchEnvironment
): ClutchEnvironment {
  if (!CLUTCH_ENVIRONMENTS.includes(environment)) {
    throw new Error(
      `Invalid Clutch environment ${JSON.stringify(environment)}; expected ` +
        `one of ${CLUTCH_ENVIRONMENTS.join(', ')}`
    );
  }
  return environment;
}

/**
 * A CloudFormation-logical-id-safe fragment: `live` → `Live`, `shadow` →
 * `Shadow`.
 *
 * Used to build the default stack id (`ClutchWebhooksLive`,
 * `ClutchWebhooksShadow`) so the two stacks cannot default to the same name.
 */
export function environmentLogicalId(environment: ClutchEnvironment): string {
  const value = requireClutchEnvironment(environment);
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * The Secrets Manager path reserved for one environment's Heartland
 * credentials: `clutch/<environment>/heartland`.
 *
 * This is the structural answer to the failure mode #45 named as the
 * dangerous one: "shadow config accidentally naming a live tenant." A
 * misconfigured shadow deployment cannot resolve the live secret by editing
 * one field, because the environment is baked into the path rather than
 * supplied alongside it — the same shape `webhook-url.ts` uses for the tenant
 * id in a registered URL.
 *
 * Nothing reads this secret yet. The stack reserves the name and (for the
 * receiver, which fetches the authoritative record over Heartland's API per
 * [ADR-0006](../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md))
 * grants read access to it; populating it with real credentials and building
 * a `TenantConfig.getToken` from it is additive work for whichever issue
 * wires up the real receiver entry point (#30).
 */
export function heartlandSecretPath(environment: ClutchEnvironment): string {
  return `clutch/${requireClutchEnvironment(environment)}/heartland`;
}
