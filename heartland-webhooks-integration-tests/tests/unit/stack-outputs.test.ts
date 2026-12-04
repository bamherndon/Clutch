import {
  MissingStackOutputError,
  StackOutputs,
  StackTags,
  describeStack,
  requireOutput,
} from '../../src/shadow/stack-outputs';

describe('requireOutput', () => {
  it('returns the value when present', () => {
    expect(requireOutput({ WorkQueueUrl: 'https://sqs.example/q' }, 'WorkQueueUrl', 'x')).toBe(
      'https://sqs.example/q'
    );
  });

  it('throws MissingStackOutputError naming the missing key and what is available instead', () => {
    expect(() =>
      requireOutput({ WorkQueueUrl: 'https://sqs.example/q' }, 'HeartlandSecretArn', 'the shadow secret')
    ).toThrow(MissingStackOutputError);

    try {
      requireOutput(
        { WorkQueueUrl: 'https://sqs.example/q' },
        'HeartlandSecretArn',
        'the shadow secret'
      );
      fail('expected requireOutput to throw');
    } catch (err) {
      expect(String(err)).toContain('"HeartlandSecretArn"');
      expect(String(err)).toContain('the shadow secret');
      expect(String(err)).toContain('WorkQueueUrl');
    }
  });

  it('reports "(none)" rather than an empty list when there are no outputs at all', () => {
    expect(() => requireOutput({}, 'WorkQueueUrl', 'x')).toThrow(/\(none\)/);
  });
});

/**
 * A fake CloudFormation client — just the one method `describeStack` calls
 * — so this exercises the outputs/tags-flattening logic without any network
 * call. The real client is only ever constructed in `src/aws-clients.ts`
 * and injected everywhere else, which is what makes this fake possible.
 */
function fakeCfnClient(stack: {
  Outputs?: { OutputKey?: string; OutputValue?: string }[];
  Tags?: { Key?: string; Value?: string }[];
} | null) {
  return {
    send: jest.fn().mockResolvedValue({ Stacks: stack ? [stack] : [] }),
  } as unknown as Parameters<typeof describeStack>[1];
}

describe('describeStack', () => {
  it('flattens Outputs and Tags into plain string maps', async () => {
    const client = fakeCfnClient({
      Outputs: [{ OutputKey: 'WorkQueueUrl', OutputValue: 'https://sqs.example/q' }],
      Tags: [{ Key: 'clutch:environment', Value: 'shadow' }],
    });

    const result = await describeStack('ClutchWebhooksShadow', client);

    const outputs: StackOutputs = { WorkQueueUrl: 'https://sqs.example/q' };
    const tags: StackTags = { 'clutch:environment': 'shadow' };
    expect(result).toEqual({ outputs, tags });
  });

  it('throws StackNotFoundError when no stack matches', async () => {
    const client = fakeCfnClient(null);
    await expect(describeStack('DoesNotExist', client)).rejects.toThrow(
      /No CloudFormation stack named "DoesNotExist"/
    );
  });

  it('skips an output or tag missing a key', async () => {
    const client = fakeCfnClient({
      Outputs: [{ OutputValue: 'orphaned-value' }],
      Tags: [{ Value: 'orphaned-value' }],
    });

    const result = await describeStack('ClutchWebhooksShadow', client);
    expect(result).toEqual({ outputs: {}, tags: {} });
  });
});
