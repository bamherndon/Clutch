import {
  ENVIRONMENT_TAG_KEY,
  ShadowGuardError,
  assertShadowEnvironment,
} from '../../src/shadow/guard';
import { StackTags } from '../../src/shadow/stack-outputs';

/**
 * The refusal path is the point of this whole package, so it is the one
 * thing tested without any AWS call at all — a pure function over the
 * `StackTags` shape `describeStack` would otherwise have returned.
 *
 * Reads a CloudFormation **stack tag**, not a `CfnOutput` — #45/#51 never
 * added an `Environment` output. `WebhookPipelineStack` applies
 * `Tags.of(this).add('clutch:environment', environment)`
 * (heartland-webhooks-infrastructure/src/stacks/webhook-pipeline-stack.ts),
 * which is what this reads.
 */
describe('assertShadowEnvironment', () => {
  it('passes when the stack is tagged shadow', () => {
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_TAG_KEY]: 'shadow' })
    ).not.toThrow();
  });

  it('refuses when the tag is missing entirely', () => {
    const tags: StackTags = { 'aws:cloudformation:stack-name': 'ClutchWebhooksShadow' };
    expect(() => assertShadowEnvironment(tags)).toThrow(ShadowGuardError);
    expect(() => assertShadowEnvironment(tags)).toThrow(/is missing/);
  });

  it('refuses when the stack is tagged live', () => {
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_TAG_KEY]: 'live' })
    ).toThrow(ShadowGuardError);
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_TAG_KEY]: 'live' })
    ).toThrow(/is "live"/);
  });

  it('refuses an unrecognized value rather than treating anything non-"live" as safe', () => {
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_TAG_KEY]: 'staging' })
    ).toThrow(/is "staging"/);
  });

  it('is case-sensitive: "Shadow" is not "shadow"', () => {
    // Guards against a cheap typo passing a string-insensitive check.
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_TAG_KEY]: 'Shadow' })
    ).toThrow(ShadowGuardError);
  });
});
