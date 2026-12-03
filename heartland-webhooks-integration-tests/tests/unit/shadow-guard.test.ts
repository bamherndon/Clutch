import {
  ENVIRONMENT_OUTPUT_KEY,
  ShadowGuardError,
  assertShadowEnvironment,
} from '../../src/shadow/guard';
import { StackOutputs } from '../../src/shadow/stack-outputs';

/**
 * The refusal path is the point of this whole package, so it is the one
 * thing tested without any AWS call at all — a pure function over the
 * `StackOutputs` shape `fetchStackOutputs` would otherwise have returned.
 */
describe('assertShadowEnvironment', () => {
  it('passes when the stack declares itself shadow', () => {
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_OUTPUT_KEY]: 'shadow' })
    ).not.toThrow();
  });

  it('refuses when the output is missing entirely', () => {
    const outputs: StackOutputs = { WorkQueueUrl: 'https://sqs.example/q' };
    expect(() => assertShadowEnvironment(outputs)).toThrow(ShadowGuardError);
    expect(() => assertShadowEnvironment(outputs)).toThrow(/is missing/);
  });

  it('refuses when the stack declares itself live', () => {
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_OUTPUT_KEY]: 'live' })
    ).toThrow(ShadowGuardError);
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_OUTPUT_KEY]: 'live' })
    ).toThrow(/declares environment "live"/);
  });

  it('refuses an unrecognized value rather than treating anything non-"live" as safe', () => {
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_OUTPUT_KEY]: 'staging' })
    ).toThrow(/declares environment "staging"/);
  });

  it('is case-sensitive: "Shadow" is not "shadow"', () => {
    // Guards against a cheap typo passing a string-insensitive check.
    expect(() =>
      assertShadowEnvironment({ [ENVIRONMENT_OUTPUT_KEY]: 'Shadow' })
    ).toThrow(ShadowGuardError);
  });
});
