import { Duration } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

import {
  CLUTCH_ENVIRONMENT_ENV,
  CORE_DLQ_URL_ENV,
  WORK_QUEUE_URL_ENV,
} from '../src';
import { inlineSource, onlyResource, resources, synthPipeline } from './helpers';

describe('the dispatcher event source', () => {
  it('reads one message at a time', () => {
    // A larger batch retries the whole batch when one message fails, so every
    // other record in it is handed to the handler a second time. Batch size 1
    // until partial batch failures are reported.
    const { template } = synthPipeline();
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 1,
    });
    expect(
      onlyResource(template, 'AWS::Lambda::EventSourceMapping')
        .FunctionResponseTypes
    ).toBeUndefined();
  });

  it('turns on partial batch failures when the batch grows', () => {
    const { template } = synthPipeline({ batchSize: 10 });
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 10,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
    });
  });

  it('refuses a large batch with partial failures explicitly off', () => {
    expect(() =>
      synthPipeline({ batchSize: 10, reportBatchItemFailures: false })
    ).toThrow(/redelivers the whole batch/);
  });

  it('points the dispatcher at the work queue, not a DLQ', () => {
    const { template } = synthPipeline();
    const mapping = onlyResource(template, 'AWS::Lambda::EventSourceMapping');
    expect(JSON.stringify(mapping.EventSourceArn)).toContain('WorkQueue');
  });
});

describe('visibility timeout against the dispatcher timeout', () => {
  it('derives it from the dispatcher timeout the construct actually sets', () => {
    const { template } = synthPipeline({
      dispatcher: inlineSource('dispatcher', { timeout: Duration.minutes(5) }),
    });

    const functions = Object.values(
      resources(template, 'AWS::Lambda::Function')
    ).map((fn) => fn.Properties.Timeout);
    expect(functions).toContain(300);

    template.hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: 1800,
      RedrivePolicy: Match.anyValue(),
    });
  });

  it('fails synthesis if a supplied timeout would allow double delivery', () => {
    expect(() =>
      synthPipeline({
        dispatcher: inlineSource('dispatcher', { timeout: Duration.minutes(5) }),
        visibilityTimeout: Duration.minutes(5),
      })
    ).toThrow(/must exceed the dispatcher Lambda's timeout/);
  });
});

describe('the receiver', () => {
  it('is throttled by reserved concurrency', () => {
    const { template } = synthPipeline();
    const receiver = receiverFunction(template);
    expect(receiver.ReservedConcurrentExecutions).toBe(10);
  });

  it('accepts a custom reserved concurrency', () => {
    const { template } = synthPipeline({ receiverReservedConcurrency: 25 });
    expect(receiverFunction(template).ReservedConcurrentExecutions).toBe(25);
  });

  it('accepts zero as the emergency off switch', () => {
    // Zero reserved concurrency stops the receiver dead. It has to be
    // expressible — it is the lever during an attack — and it has to render as
    // the literal 0 rather than being dropped as falsy, or the "off switch"
    // would quietly leave the default in place.
    const { template } = synthPipeline({ receiverReservedConcurrency: 0 });
    expect(receiverFunction(template).ReservedConcurrentExecutions).toBe(0);
  });

  it('is handed both queue URLs under the names the publisher reads', () => {
    // The predecessor set TOYHOUSE_MASTER_DATA_S3_URI while its handler read
    // TOYHOUSE_MASTER_DATA_S3_PATH. These names come from the same constants
    // the publisher reads, and this asserts the stack really uses them.
    const { template } = synthPipeline();
    const environment = receiverFunction(template).Environment as {
      Variables: Record<string, unknown>;
    };

    expect(Object.keys(environment.Variables).sort()).toEqual(
      [WORK_QUEUE_URL_ENV, CORE_DLQ_URL_ENV, CLUTCH_ENVIRONMENT_ENV].sort()
    );
    expect(JSON.stringify(environment.Variables[WORK_QUEUE_URL_ENV])).toContain(
      'WorkQueue'
    );
    expect(JSON.stringify(environment.Variables[CORE_DLQ_URL_ENV])).toContain(
      'CoreDeadLetterQueue'
    );
  });

  it('tells the receiver and the dispatcher which environment they are', () => {
    // The answer to "how do I tell from a log line which environment I'm
    // reading" — every Lambda carries its own environment rather than
    // leaving it to be inferred from a queue ARN.
    const { template } = synthPipeline({ environment: 'shadow' });
    const receiverEnv = receiverFunction(template).Environment as {
      Variables: Record<string, unknown>;
    };
    expect(receiverEnv.Variables[CLUTCH_ENVIRONMENT_ENV]).toBe('shadow');

    const dispatcherFn = Object.entries(
      resources(template, 'AWS::Lambda::Function')
    ).find(([logicalId]) => logicalId.includes('Dispatcher'));
    const dispatcherEnv = dispatcherFn?.[1].Properties.Environment as {
      Variables: Record<string, unknown>;
    };
    expect(dispatcherEnv.Variables[CLUTCH_ENVIRONMENT_ENV]).toBe('shadow');
  });

  it('keeps caller-supplied environment variables', () => {
    const { template } = synthPipeline({
      receiver: inlineSource('receiver', {
        environment: { CLUTCH_TENANTS: 'bamherndon' },
      }),
    });
    const environment = receiverFunction(template).Environment as {
      Variables: Record<string, unknown>;
    };
    expect(environment.Variables.CLUTCH_TENANTS).toBe('bamherndon');
    expect(environment.Variables[WORK_QUEUE_URL_ENV]).toBeDefined();
  });

  it('can send to both the work queue and the core DLQ', () => {
    // Two grants, not one. A receiver that can write the work queue but not
    // the core DLQ throws while parking and drops the event entirely — the
    // one path where an event is genuinely lost.
    const { stack, template } = synthPipeline();
    const policies = Object.values(resources(template, 'AWS::IAM::Policy'));
    const receiverPolicy = policies.find((policy) =>
      JSON.stringify(policy.Properties).includes('WorkQueue')
    );

    expect(receiverPolicy).toBeDefined();
    const rendered = JSON.stringify(receiverPolicy?.Properties);
    expect(rendered).toContain('sqs:SendMessage');
    expect(rendered).toContain('CoreDeadLetterQueue');
    expect(stack.pipeline.receiver).toBeDefined();
  });

  it('does not grant the receiver any read access to the work queue', () => {
    // The receiver is a producer. Consuming is the dispatcher's job, and a
    // receiver that could receive messages is a receiver that could be made
    // to.
    const { template } = synthPipeline();
    const policies = Object.values(resources(template, 'AWS::IAM::Policy'));
    const receiverPolicy = policies.find((policy) =>
      JSON.stringify(policy.Properties).includes('sqs:SendMessage')
    );
    expect(JSON.stringify(receiverPolicy?.Properties)).not.toContain(
      'sqs:ReceiveMessage'
    );
  });
});

describe('the Function URL', () => {
  it('requires AWS_IAM when CloudFront fronts it', () => {
    // Otherwise the Function URL stays publicly reachable and the WAF per-IP
    // rule is decorative — anyone can post straight past it.
    const { template } = synthPipeline();
    template.hasResourceProperties('AWS::Lambda::Url', {
      AuthType: 'AWS_IAM',
    });
  });

  it('is public when there is no edge, because Heartland has to reach it', () => {
    const { template } = synthPipeline({ edge: { enabled: false } });
    template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' });
    template.resourceCountIs('AWS::CloudFront::Distribution', 0);
    template.resourceCountIs('AWS::WAFv2::WebACL', 0);
  });

  it('warns rather than silently allowing a WAF bypass', () => {
    const { stack } = synthPipeline({ allowDirectFunctionUrlAccess: true });
    const warnings = stack.node.metadata
      .concat(stack.pipeline.node.metadata)
      .map((entry) => String(entry.data));
    expect(warnings.join(' ')).toContain('can be bypassed');
  });
});

describe('alarms', () => {
  it('alarms on queue depth, both DLQ depths, and receiver 429s', () => {
    const { template } = synthPipeline();
    const alarms = Object.values(resources(template, 'AWS::CloudWatch::Alarm'));
    const named = alarms.map((alarm) => String(alarm.Properties.AlarmName));

    expect(named).toEqual(
      expect.arrayContaining([
        'TestStack-work-queue-depth',
        'TestStack-work-queue-oldest-message',
        'TestStack-core-dlq-depth',
        'TestStack-handler-dlq-depth',
        'TestStack-receiver-throttles',
        'TestStack-waf-blocked-requests',
      ])
    );
  });

  it('alarms on the first message in either DLQ', () => {
    const { template } = synthPipeline();
    for (const name of ['TestStack-core-dlq-depth', 'TestStack-handler-dlq-depth']) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: name,
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Threshold: 0,
        ComparisonOperator: 'GreaterThanThreshold',
        EvaluationPeriods: 1,
      });
    }
  });

  it('alarms on receiver throttles, which is what a 429 looks like', () => {
    const { template } = synthPipeline();
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'TestStack-receiver-throttles',
      Namespace: 'AWS/Lambda',
      MetricName: 'Throttles',
      Threshold: 0,
    });
  });

  it('alarms on WAF blocks against the named Web ACL', () => {
    // The dimension has to be the real ACL name. An auto-generated name would
    // leave this alarm in INSUFFICIENT_DATA forever, which reads like calm.
    const { template } = synthPipeline();
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'TestStack-waf-blocked-requests',
      Namespace: 'AWS/WAFV2',
      MetricName: 'BlockedRequests',
      // arrayWith matches an ordered subsequence, so these are in the order
      // CloudFormation renders them (alphabetical by dimension name).
      Dimensions: Match.arrayWith([
        { Name: 'Region', Value: 'Global' },
        { Name: 'WebACL', Value: 'TestStack-receiver' },
      ]),
    });
  });

  it('sends every alarm somewhere', () => {
    const { stack, template } = synthPipeline();
    template.resourceCountIs('AWS::SNS::Topic', 1);
    for (const alarm of Object.values(
      resources(template, 'AWS::CloudWatch::Alarm')
    )) {
      expect(alarm.Properties.AlarmActions).toBeDefined();
    }
    expect(stack.pipeline.alarms.length).toBeGreaterThanOrEqual(6);
  });

  it('respects custom thresholds', () => {
    const { template } = synthPipeline({
      alarms: {
        queueDepthThreshold: 5,
        oldestMessageAge: Duration.minutes(30),
        blockedRequestsThreshold: 10,
      },
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'TestStack-work-queue-depth',
      Threshold: 5,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'TestStack-work-queue-oldest-message',
      Threshold: 1800,
    });
  });
});

describe('webhook URLs', () => {
  it('outputs one tenant-scoped URL per tenant per event', () => {
    const { stack, template } = synthPipeline({
      tenantIds: ['bamherndon', 'other-store'],
    });

    expect(stack.pipeline.endpoints).toHaveLength(4);
    for (const endpoint of stack.pipeline.endpoints) {
      expect(endpoint.url).toContain(`/${endpoint.tenantId}/${endpoint.event}`);
    }

    const outputs = template.findOutputs('*');
    expect(Object.keys(outputs)).toEqual(
      expect.arrayContaining([
        'WebhookUrlBamherndonTransaction',
        'WebhookUrlBamherndonItem',
        'WebhookUrlOtherStoreTransaction',
        'WebhookUrlOtherStoreItem',
      ])
    );
  });

  it('refuses to synthesize a deployment with no tenants', () => {
    expect(() => synthPipeline({ tenantIds: [] })).toThrow(
      /at least one tenant id is required/
    );
  });

  it('refuses a tenant id that would not survive a URL', () => {
    expect(() => synthPipeline({ tenantIds: ['Bricks & Minifigs'] })).toThrow(
      /not usable as a URL path segment/
    );
  });

  it('builds the URL on the CloudFront domain when there is an edge', () => {
    const { stack } = synthPipeline();
    expect(stack.pipeline.endpoints[0].url).toContain('/bamherndon/transaction');
    expect(stack.pipeline.endpoints[0].url.startsWith('https://')).toBe(true);
  });

  it('does not double the slash on a Function URL, which ends in one', () => {
    const { stack } = synthPipeline({ edge: { enabled: false } });
    for (const endpoint of stack.pipeline.endpoints) {
      expect(endpoint.url).not.toContain('//bamherndon');
    }
  });

  it('outputs the queue URLs an operator needs to drain a DLQ', () => {
    const { template } = synthPipeline();
    expect(Object.keys(template.findOutputs('*'))).toEqual(
      expect.arrayContaining([
        'WorkQueueUrl',
        'CoreDeadLetterQueueUrl',
        'HandlerDeadLetterQueueUrl',
        'AlarmTopicArn',
        'HeartlandSecretArn',
      ])
    );
  });

  it('appends the environment, not the tenant or event, as the third segment', () => {
    const { stack: live } = synthPipeline({ environment: 'live' });
    const { stack: shadow } = synthPipeline({ environment: 'shadow' });

    expect(live.pipeline.endpoints[0].url).toMatch(/\/bamherndon\/transaction\/live$/);
    expect(shadow.pipeline.endpoints[0].url).toMatch(
      /\/bamherndon\/transaction\/shadow$/
    );
  });
});

describe('the Heartland secret', () => {
  it('reserves a path with the environment in it', () => {
    const { template } = synthPipeline({ environment: 'shadow' });
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'clutch/shadow/heartland',
    });
  });

  it('differs between environments', () => {
    const { template: live } = synthPipeline({ environment: 'live' });
    const { template: shadow } = synthPipeline({ environment: 'shadow' });
    expect(onlyResource(live, 'AWS::SecretsManager::Secret').Name).toBe(
      'clutch/live/heartland'
    );
    expect(onlyResource(shadow, 'AWS::SecretsManager::Secret').Name).toBe(
      'clutch/shadow/heartland'
    );
  });

  it('grants the receiver read access on a specific ARN, never a wildcard', () => {
    const { template } = synthPipeline();
    const policies = Object.values(resources(template, 'AWS::IAM::Policy'));
    const secretPolicy = policies.find((policy) =>
      JSON.stringify(policy.Properties).includes('secretsmanager:GetSecretValue')
    );
    expect(secretPolicy).toBeDefined();
    const rendered = JSON.stringify(secretPolicy?.Properties);
    expect(rendered).toContain('HeartlandSecret');
    // A wildcard resource on a secret grant is exactly the hole #45 warns
    // about: it would widen silently to cover a secret created later,
    // including one belonging to the other environment.
    expect(rendered).not.toMatch(/"Resource":\s*"\*"/);
  });
});

describe('isolation markers visible outside the stack contents', () => {
  it('tags every resource with its environment', () => {
    const { stack } = synthPipeline({ environment: 'shadow' });
    expect(stack.tags.tagValues()['clutch:environment']).toBe('shadow');
  });
});

function receiverFunction(template: Template): Record<string, unknown> {
  const functions = Object.entries(
    resources(template, 'AWS::Lambda::Function')
  ).filter(([logicalId]) => logicalId.includes('Receiver'));
  if (functions.length !== 1) {
    throw new Error(
      `Expected one receiver function, found ${functions.length}`
    );
  }
  return functions[0][1].Properties;
}
