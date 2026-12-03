import { MissingStackOutputError, requireOutput } from '../../src/shadow/stack-outputs';

describe('requireOutput', () => {
  it('returns the value when present', () => {
    expect(requireOutput({ WorkQueueUrl: 'https://sqs.example/q' }, 'WorkQueueUrl', 'x')).toBe(
      'https://sqs.example/q'
    );
  });

  it('throws MissingStackOutputError naming the missing key and what is available instead', () => {
    expect(() =>
      requireOutput({ WorkQueueUrl: 'https://sqs.example/q' }, 'Environment', 'the environment tag')
    ).toThrow(MissingStackOutputError);

    try {
      requireOutput({ WorkQueueUrl: 'https://sqs.example/q' }, 'Environment', 'the environment tag');
      fail('expected requireOutput to throw');
    } catch (err) {
      expect(String(err)).toContain('"Environment"');
      expect(String(err)).toContain('the environment tag');
      expect(String(err)).toContain('WorkQueueUrl');
    }
  });

  it('reports "(none)" rather than an empty list when there are no outputs at all', () => {
    expect(() => requireOutput({}, 'Environment', 'x')).toThrow(/\(none\)/);
  });
});
