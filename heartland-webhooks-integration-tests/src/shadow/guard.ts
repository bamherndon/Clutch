import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { DescribedStack, StackTags, describeStack } from './stack-outputs';

/**
 * The single most important line in this package.
 *
 * Both environments live in **one AWS account** (#45). With separate
 * accounts, credentials alone would keep this suite off production; here
 * they do not, so the guard has to be enforced in code against something
 * that cannot be set wrong — the stack's own declaration of what it is.
 *
 * `CLUTCH_STACK_NAME` only says *which* stack to look at; it is a locator,
 * not a trust decision (see `src/config.ts`). The authority is this tag,
 * read fresh off the real stack on every run. Pointing the env var at the
 * live stack by mistake does not make this guard pass — it makes the guard
 * read the live stack's own `clutch:environment` tag, see `"live"`, and
 * refuse.
 *
 * Why a **tag**, not an output: `WebhookPipelineStack` applies
 * `Tags.of(this).add('clutch:environment', environment)`
 * (heartland-webhooks-infrastructure/src/stacks/webhook-pipeline-stack.ts),
 * a stack-level CloudFormation tag asserted by `tests/isolation.test.ts` in
 * that package. #45/#51 never added an `Environment` `CfnOutput` — this is
 * the real contract, not a convention this package invented.
 */
export const ENVIRONMENT_TAG_KEY = 'clutch:environment';
export const REQUIRED_ENVIRONMENT = 'shadow';

export class ShadowGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShadowGuardError';
  }
}

/**
 * Assert that a stack's own tags declare it `shadow`.
 *
 * Pure, and deliberately so: the AWS call lives in `resolveShadowStack`
 * below, and this function is what a unit test exercises without touching
 * AWS — the refusal path is exactly as important to test as the happy path,
 * and it is the one thing in this package that must never be allowed to
 * regress silently.
 */
export function assertShadowEnvironment(tags: StackTags): void {
  const declared = tags[ENVIRONMENT_TAG_KEY];

  if (declared === undefined) {
    throw new ShadowGuardError(
      `Stack tag "${ENVIRONMENT_TAG_KEY}" is missing. This package refuses ` +
        'to run against a stack that does not declare its own environment ' +
        '— in a single shared AWS account, a stack name typo is otherwise ' +
        'indistinguishable from a deliberate target, and the cost of being ' +
        'wrong is mutating production. heartland-webhooks-infrastructure ' +
        'applies this tag to every stack it synthesizes ' +
        '(WebhookPipelineStack); if it is missing, either the stack predates ' +
        'that change or this is not a Clutch webhook pipeline stack at all.'
    );
  }

  if (declared !== REQUIRED_ENVIRONMENT) {
    throw new ShadowGuardError(
      `Stack tag "${ENVIRONMENT_TAG_KEY}" is "${declared}", not ` +
        `"${REQUIRED_ENVIRONMENT}". Refusing to run. This suite purges ` +
        'queues, sends poison messages, and (deliberately, in one deferred ' +
        'test) breaks a credential — every one of those against the real ' +
        "resource the stack's own tag named, not an environment you typed. " +
        'Point CLUTCH_STACK_NAME at the shadow stack ' +
        '(ClutchWebhooksShadow by default).'
    );
  }
}

/**
 * Fetch a stack's outputs and tags and assert the tags say `shadow`, in one
 * call so every integration test does this exactly the same way and cannot
 * skip it by accident.
 *
 * Returns everything `describeStack` read so callers do not pay for a
 * second `DescribeStacks` call just to read `WorkQueueUrl` et al.
 */
export async function resolveShadowStack(
  name: string,
  client: CloudFormationClient = new CloudFormationClient({})
): Promise<DescribedStack> {
  const described = await describeStack(name, client);
  assertShadowEnvironment(described.tags);
  return described;
}
