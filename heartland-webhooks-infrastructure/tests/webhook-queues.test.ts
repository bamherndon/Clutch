import { App, Duration, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';

import { WebhookQueues, WebhookQueuesProps } from '../src';
import { resources } from './helpers';

function synthQueues(
  props: Partial<WebhookQueuesProps> = {}
): { queues: WebhookQueues; template: Template } {
  const stack = new Stack(new App(), 'QueueStack');
  const queues = new WebhookQueues(stack, 'Queues', {
    dispatcherTimeout: Duration.minutes(2),
    ...props,
  });
  return { queues, template: Template.fromStack(stack) };
}

describe('visibility timeout versus the dispatcher timeout', () => {
  it('derives a visibility timeout that exceeds the dispatcher timeout', () => {
    const { queues, template } = synthQueues({
      dispatcherTimeout: Duration.minutes(2),
    });

    expect(queues.visibilityTimeout.toSeconds()).toBeGreaterThan(120);
    // 6x, the margin AWS recommends for a Lambda-consumed queue.
    expect(queues.visibilityTimeout.toSeconds()).toBe(720);

    template.hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: 720,
      RedrivePolicy: { maxReceiveCount: 5 },
    });
  });

  it.each([
    ['equal to', Duration.minutes(2)],
    ['below', Duration.seconds(30)],
  ])(
    'refuses a visibility timeout %s the dispatcher timeout',
    (_label, visibilityTimeout) => {
      // The invariant this construct exists for: a visibility timeout that
      // does not outlast the invocation lets SQS redeliver while the first
      // attempt is still running, and a non-idempotent handler acts twice.
      expect(() =>
        synthQueues({
          dispatcherTimeout: Duration.minutes(2),
          visibilityTimeout,
        })
      ).toThrow(/must exceed the dispatcher Lambda's timeout/);
    }
  );

  it('accepts an explicit visibility timeout that clears the timeout', () => {
    const { queues } = synthQueues({
      dispatcherTimeout: Duration.minutes(2),
      visibilityTimeout: Duration.minutes(10),
    });
    expect(queues.visibilityTimeout.toSeconds()).toBe(600);
  });

  it('clamps the derived timeout to the 12-hour SQS maximum', () => {
    const { queues } = synthQueues({
      dispatcherTimeout: Duration.minutes(15),
    });
    // 6 x 15 minutes is 90 minutes, which is under the cap; the cap only
    // bites for a timeout SQS could not express. Assert the cap is respected
    // rather than the arithmetic.
    expect(queues.visibilityTimeout.toSeconds()).toBeLessThanOrEqual(43200);
    expect(queues.visibilityTimeout.toSeconds()).toBeGreaterThan(900);
  });

  it('scales the derived timeout with the dispatcher timeout', () => {
    const { queues } = synthQueues({ dispatcherTimeout: Duration.seconds(30) });
    expect(queues.visibilityTimeout.toSeconds()).toBe(180);
  });
});

describe('the two dead-letter queues', () => {
  it('creates three queues: work, handler DLQ, core DLQ', () => {
    const { template } = synthQueues();
    template.resourceCountIs('AWS::SQS::Queue', 3);
  });

  it('gives exactly one queue a redrive policy, pointing at the handler DLQ', () => {
    const { template } = synthQueues();
    const all = resources(template, 'AWS::SQS::Queue');

    const withRedrive = Object.entries(all).filter(
      ([, queue]) => queue.Properties.RedrivePolicy !== undefined
    );
    expect(withRedrive).toHaveLength(1);

    const [logicalId, queue] = withRedrive[0];
    expect(logicalId).toContain('WorkQueue');
    expect(JSON.stringify(queue.Properties.RedrivePolicy)).toContain(
      'HandlerDeadLetterQueue'
    );
  });

  it('leaves the core DLQ without a redrive policy', () => {
    // Not an omission. The receiver answers an HTTP request rather than
    // consuming a queue, so there is no delivery count for SQS to act on; the
    // receiver writes to this queue itself through EventPublisher.park. A
    // reader who "fixes" this by adding a redrive policy has misread the
    // asymmetry.
    const { queues, template } = synthQueues();
    const coreDlq = Object.entries(
      resources(template, 'AWS::SQS::Queue')
    ).filter(([logicalId]) => logicalId.includes('CoreDeadLetterQueue'));

    expect(coreDlq).toHaveLength(1);
    expect(coreDlq[0][1].Properties.RedrivePolicy).toBeUndefined();
    expect(queues.coreDeadLetterQueue.queueArn).toBeDefined();
  });

  it('retains dead-lettered messages for the 14-day maximum', () => {
    const { template } = synthQueues();
    const retentions = Object.values(resources(template, 'AWS::SQS::Queue'))
      .map((queue) => queue.Properties.MessageRetentionPeriod)
      .sort();
    // Both DLQs at 14 days; the work queue at the 4-day default.
    expect(retentions).toEqual([1209600, 1209600, 345600].sort());
  });

  it('honours a custom maxReceiveCount and rejects a nonsensical one', () => {
    const { template } = synthQueues({ maxReceiveCount: 3 });
    template.hasResourceProperties('AWS::SQS::Queue', {
      RedrivePolicy: { maxReceiveCount: 3 },
    });

    expect(() => synthQueues({ maxReceiveCount: 0 })).toThrow(
      /maxReceiveCount must be at least 1/
    );
  });

  it('encrypts every queue and requires TLS in transit', () => {
    const { template } = synthQueues();
    for (const queue of Object.values(resources(template, 'AWS::SQS::Queue'))) {
      expect(queue.Properties.SqsManagedSseEnabled).toBe(true);
    }
    // enforceSSL renders as a queue policy denying requests over plain HTTP.
    template.resourceCountIs('AWS::SQS::QueuePolicy', 3);
  });
});
