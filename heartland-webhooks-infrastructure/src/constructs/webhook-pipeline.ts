import { Annotations, CfnOutput, Duration, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

import {
  CLUTCH_ENVIRONMENT_ENV,
  ClutchEnvironment,
  heartlandSecretPath,
  requireClutchEnvironment,
} from '../clutch-environment';
import { publisherEnvironment } from '../publishing/environment';
import {
  WEBHOOK_EVENTS,
  WebhookEndpoint,
  WebhookEvent,
  tenantLogicalId,
  webhookEndpointsFrom,
  webhookPath,
} from '../webhook-url';
import { ReceiverEdge } from './receiver-edge';
import { WebhookQueues } from './webhook-queues';

/**
 * The whole deployed pipeline: receiver, queue, dispatcher, edge, alarms, and
 * the registered webhook URLs
 * ([ADR-0007](../../../design/adr/0007-asynchronous-processing-with-dlqs.md)).
 *
 * Both Lambdas are described rather than passed in. Neither the receiver's
 * entry point nor the dispatcher package exists yet, so this construct takes
 * the code asset and handler string as parameters — but it builds the
 * `Function`s itself, because it has to know the dispatcher's timeout to
 * derive and check the queue's visibility timeout, and an `IFunction` does not
 * expose one.
 *
 * `environment` ([#45](https://github.com/bamherndon/Clutch/issues/45)) is a
 * required prop, not a stack-level convention: it is threaded directly into
 * the webhook URL, the reserved Heartland secret path, and both Lambdas'
 * environment variables, so every environment-scoped name in this construct
 * traces back to the same value rather than to a prefix someone remembered to
 * apply. `WebhookPipelineStack` instantiates this construct once per
 * environment; this construct itself knows nothing about the other
 * environment and holds no reference to any of its resources.
 */

/**
 * The runtime both Lambdas get unless told otherwise.
 *
 * Node 22, not the Node 20 the repo builds on: `nodejs20.x` is already past
 * its Lambda deprecation date, so `cdk synth` flags it and AWS will refuse to
 * create new functions on it in 2027. Nothing here depends on the runtime
 * matching the build toolchain's major version — the output is ES2020 with no
 * native dependencies.
 */
export const DEFAULT_LAMBDA_RUNTIME = lambda.Runtime.NODEJS_22_X;

/** Enough to build a Lambda without knowing whose code it is. */
export interface LambdaSource {
  /** Where the bundle comes from. */
  code: lambda.Code;
  /** Handler path within the bundle, e.g. `receiver.handler`. */
  handler: string;
  /** Defaults to {@link DEFAULT_LAMBDA_RUNTIME}. */
  runtime?: lambda.Runtime;
  timeout?: Duration;
  memorySize?: number;
  /** Merged with whatever this construct needs to inject. */
  environment?: Record<string, string>;
  description?: string;
}

export interface WebhookPipelineAlarmOptions {
  /** Alarms publish here. One is created if none is supplied. */
  topic?: sns.ITopic;
  /** Visible messages on the work queue that mean the dispatcher is behind. Default 100. */
  queueDepthThreshold?: number;
  /** Age of the oldest work-queue message that means the same thing. Default 15 minutes. */
  oldestMessageAge?: Duration;
  /** WAF blocks in 5 minutes worth waking someone for. Default 100. */
  blockedRequestsThreshold?: number;
}

export interface WebhookPipelineProps {
  /**
   * Which deployment this is: `live` or `shadow`.
   *
   * Required, with no default — see
   * [issue #45](https://github.com/bamherndon/Clutch/issues/45) and
   * `design/adr/0001-two-environments-one-account.md` in this package. It is
   * threaded into the webhook URL, the reserved Heartland secret path, and
   * every Lambda's environment, so a resource in this construct cannot be
   * declared without knowing which deployment it belongs to.
   */
  environment: ClutchEnvironment;

  /**
   * Tenants with a registered endpoint.
   *
   * Required and validated. Webhook URLs are built from these ids, never
   * accepted as text ([ADR-0011](../../../heartland-webhooks-core/design/adr/0011-tenant-id-required-in-webhook-url.md)).
   */
  tenantIds: readonly string[];

  /** Defaults to every event in {@link WEBHOOK_EVENTS}. */
  events?: readonly WebhookEvent[];

  receiver: LambdaSource;
  dispatcher: LambdaSource;

  /**
   * Reserved concurrency on the receiver. Default 10; `0` is the off switch.
   *
   * The effective request ceiling is roughly 10x this number because a
   * receiver invocation is short-lived, and requests above it get an HTTP 429.
   * Deliberately generous: this is the backstop, and the per-IP WAF rule is
   * the defence that is supposed to fire first. See {@link ReceiverEdge} for
   * why that ordering matters — a 429 to Heartland is how a flood becomes a
   * disabled endpoint.
   *
   * `0` throttles the receiver to nothing. That is an emergency switch, not a
   * configuration: it drops every event until it is raised again, and #20
   * covers recovering what was missed.
   */
  receiverReservedConcurrency?: number;

  /**
   * Messages per dispatcher invocation. Default 1.
   *
   * Above 1, `reportBatchItemFailures` becomes mandatory and synthesis fails
   * without it: a batch of 10 where one message fails redelivers all 10, so
   * nine already-handled records are handed to the handler again.
   */
  batchSize?: number;

  /** Report partial batch failures. Forced on when `batchSize` > 1. */
  reportBatchItemFailures?: boolean;

  /** Overrides the derived queue visibility timeout. Must exceed the dispatcher timeout. */
  visibilityTimeout?: Duration;

  /** Deliveries before a message goes to the handler DLQ. Default 5. */
  maxReceiveCount?: number;

  /** CloudFront + WAF in front of the receiver. On by default. */
  edge?: {
    enabled?: boolean;
    rateLimit?: number;
    rateLimitWindow?: number;
  };

  /**
   * Leave the receiver's Function URL publicly callable even behind
   * CloudFront. Default false.
   *
   * Setting it true means the WAF rule can be bypassed by posting to the
   * Function URL, which is the one hole that makes the whole edge decorative.
   * It exists for a migration window — registering the CloudFront URL with
   * Heartland while the old Function URL is still live — and warns at synth.
   */
  allowDirectFunctionUrlAccess?: boolean;

  alarms?: WebhookPipelineAlarmOptions;
}

export class WebhookPipeline extends Construct {
  readonly environment: ClutchEnvironment;
  readonly queues: WebhookQueues;
  readonly receiver: lambda.Function;
  readonly receiverFunctionUrl: lambda.FunctionUrl;
  readonly dispatcher: lambda.Function;
  readonly edge?: ReceiverEdge;
  readonly alarmTopic: sns.ITopic;
  readonly alarms: cloudwatch.Alarm[] = [];

  /** Reserved path for this environment's Heartland credentials. Unpopulated
   * until the real receiver entry point (#30) loads them. */
  readonly heartlandSecret: secretsmanager.Secret;

  /** The URLs to register with Heartland, one per tenant per event. */
  readonly endpoints: WebhookEndpoint[];

  constructor(scope: Construct, id: string, props: WebhookPipelineProps) {
    super(scope, id);

    const environment = requireClutchEnvironment(props.environment);
    this.environment = environment;

    const events = props.events ?? WEBHOOK_EVENTS;
    const dispatcherTimeout = props.dispatcher.timeout ?? Duration.minutes(2);
    const receiverTimeout = props.receiver.timeout ?? Duration.seconds(10);
    const batchSize = props.batchSize ?? 1;
    const reservedConcurrency = props.receiverReservedConcurrency ?? 10;
    const edgeEnabled = props.edge?.enabled ?? true;

    if (batchSize > 1 && props.reportBatchItemFailures === false) {
      throw new Error(
        `batchSize is ${batchSize} with reportBatchItemFailures explicitly ` +
          'disabled. One failure in that batch redelivers the whole batch, ' +
          'so every other record in it is handled twice. Either keep ' +
          'batchSize at 1 or let partial batch failures be reported.'
      );
    }

    this.queues = new WebhookQueues(this, 'Queues', {
      dispatcherTimeout,
      visibilityTimeout: props.visibilityTimeout,
      maxReceiveCount: props.maxReceiveCount,
    });

    // Reserves this environment's Heartland secret path
    // (`clutch/<environment>/heartland`) so a misconfigured deployment cannot
    // default to another environment's credentials — the "shadow config
    // accidentally naming a live tenant" failure mode #45 calls out as the
    // dangerous one. Nothing populates it here; that is additive work for
    // whichever issue wires up the real receiver entry point (#30).
    this.heartlandSecret = new secretsmanager.Secret(this, 'HeartlandSecret', {
      secretName: heartlandSecretPath(environment),
      description:
        `Heartland credentials for Clutch's ${environment} environment. ` +
        'Populated out of band — this stack only reserves the name and ' +
        "grants the receiver's role read access to it.",
    });

    this.receiver = new lambda.Function(this, 'Receiver', {
      runtime: props.receiver.runtime ?? DEFAULT_LAMBDA_RUNTIME,
      handler: props.receiver.handler,
      code: props.receiver.code,
      description:
        props.receiver.description ??
        `Receives a Heartland webhook trigger (${environment}), fetches ` +
          'the authoritative record, and enqueues it',
      // Short on purpose: the fetch is on the synchronous path, so the
      // receiver's retry budget has to stay small (ADR-0007). Durability
      // comes from the queue and the core DLQ, not from retrying harder.
      timeout: receiverTimeout,
      memorySize: props.receiver.memorySize ?? 256,
      reservedConcurrentExecutions: reservedConcurrency,
      environment: {
        ...props.receiver.environment,
        ...publisherEnvironment({
          workQueueUrl: this.queues.workQueue.queueUrl,
          coreDlqUrl: this.queues.coreDeadLetterQueue.queueUrl,
        }),
        [CLUTCH_ENVIRONMENT_ENV]: environment,
      },
    });

    // Both grants, and they are not symmetric in intent: the work queue is
    // the happy path, the core DLQ is the receiver parking a trigger it could
    // not resolve. A receiver that can write only the first silently drops
    // every failure.
    this.queues.workQueue.grantSendMessages(this.receiver);
    this.queues.coreDeadLetterQueue.grantSendMessages(this.receiver);

    // Scoped to this environment's own secret (CDK's grantRead uses the
    // secret's own ARN, never a wildcard) — the receiver can never end up
    // reading another environment's Heartland credentials through this
    // grant, because there is no other secret in scope to grant.
    this.heartlandSecret.grantRead(this.receiver);

    this.dispatcher = new lambda.Function(this, 'Dispatcher', {
      runtime: props.dispatcher.runtime ?? DEFAULT_LAMBDA_RUNTIME,
      handler: props.dispatcher.handler,
      code: props.dispatcher.code,
      description:
        props.dispatcher.description ??
        `Consumes the work queue and runs the tenant handler (${environment})`,
      timeout: dispatcherTimeout,
      memorySize: props.dispatcher.memorySize ?? 512,
      environment: {
        ...props.dispatcher.environment,
        [CLUTCH_ENVIRONMENT_ENV]: environment,
      },
    });

    this.dispatcher.addEventSource(
      new SqsEventSource(this.queues.workQueue, {
        batchSize,
        reportBatchItemFailures:
          props.reportBatchItemFailures ?? batchSize > 1,
      })
    );

    this.receiverFunctionUrl = this.receiver.addFunctionUrl({
      authType: this.receiverAuthType(
        edgeEnabled,
        props.allowDirectFunctionUrlAccess ?? false
      ),
    });

    if (edgeEnabled) {
      this.edge = new ReceiverEdge(this, 'Edge', {
        functionUrl: this.receiverFunctionUrl,
        rateLimit: props.edge?.rateLimit,
        rateLimitWindow: props.edge?.rateLimitWindow,
        comment: `Clutch Heartland webhook receiver — ${environment} ` +
          '(WAF per-IP rate limiting)',
        // Signed requests and a publicly callable Function URL are mutually
        // exclusive: origin access control signs with SigV4, which only
        // verifies against an AWS_IAM Function URL.
        signRequests: !(props.allowDirectFunctionUrlAccess ?? false),
      });
    }

    this.endpoints = this.buildEndpoints(props.tenantIds, events, environment);
    this.alarmTopic =
      props.alarms?.topic ??
      new sns.Topic(this, 'AlarmTopic', {
        displayName: `Clutch webhook pipeline alarms (${environment})`,
      });
    this.addAlarms(props.alarms ?? {});
    this.addOutputs();
  }

  /**
   * `AWS_IAM` behind CloudFront, `NONE` without it.
   *
   * `NONE` is what lets Heartland post directly when there is no edge. With an
   * edge, `AWS_IAM` plus origin access control is what makes CloudFront the
   * only route in — otherwise the Function URL stays publicly reachable and
   * the per-IP rate limit is advisory.
   */
  private receiverAuthType(
    edgeEnabled: boolean,
    allowDirect: boolean
  ): lambda.FunctionUrlAuthType {
    if (!edgeEnabled) {
      return lambda.FunctionUrlAuthType.NONE;
    }
    if (allowDirect) {
      Annotations.of(this).addWarning(
        'allowDirectFunctionUrlAccess leaves the receiver Function URL on ' +
          'authType NONE while CloudFront fronts it. The WAF per-IP rate ' +
          'limit can be bypassed by posting to the Function URL directly. ' +
          'Intended only for a migration window.'
      );
      return lambda.FunctionUrlAuthType.NONE;
    }
    return lambda.FunctionUrlAuthType.AWS_IAM;
  }

  /**
   * Webhook URLs, built from tenant ids.
   *
   * The host is a CloudFormation token either way, so `webhookPath` does the
   * validating and the join happens here. Note the Function URL case: `url`
   * ends in a slash, so the path's leading slash is dropped rather than
   * producing `//tenant/event`. Core's `fromPathSegment` filters empty
   * segments and would have coped, but a registered URL with a doubled slash
   * is the kind of thing someone later "fixes" into a broken one.
   */
  private buildEndpoints(
    tenantIds: readonly string[],
    events: readonly WebhookEvent[],
    environment: ClutchEnvironment
  ): WebhookEndpoint[] {
    const edge = this.edge;
    return webhookEndpointsFrom(tenantIds, events, environment, (tenantId, event) => {
      const path = webhookPath(tenantId, event, environment);
      return edge
        ? `https://${edge.domainName}${path}`
        : `${this.receiverFunctionUrl.url}${path.slice(1)}`;
    });
  }

  private addAlarms(options: WebhookPipelineAlarmOptions): void {
    const action = new actions.SnsAction(this.alarmTopic);
    const add = (alarm: cloudwatch.Alarm): void => {
      alarm.addAlarmAction(action);
      this.alarms.push(alarm);
    };

    // The dispatcher is not keeping up. Depth is the signal ADR-0007 named,
    // because a receiver answering `accepted` says nothing about whether the
    // work happened.
    add(
      new cloudwatch.Alarm(this, 'WorkQueueDepthAlarm', {
        alarmName: `${Stack.of(this).stackName}-work-queue-depth`,
        alarmDescription:
          'Messages are piling up on the webhook work queue: the dispatcher ' +
          'is failing or too slow. Events are not lost yet, but they are not ' +
          'being acted on.',
        metric: this.queues.workQueue.metricApproximateNumberOfMessagesVisible(
          { period: Duration.minutes(5), statistic: 'Maximum' }
        ),
        threshold: options.queueDepthThreshold ?? 100,
        evaluationPeriods: 2,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    );

    // Depth alone misses the shallow-but-stuck case: three messages that have
    // been failing for an hour never cross a depth threshold.
    add(
      new cloudwatch.Alarm(this, 'WorkQueueAgeAlarm', {
        alarmName: `${Stack.of(this).stackName}-work-queue-oldest-message`,
        alarmDescription:
          'The oldest message on the webhook work queue is too old. A small ' +
          'number of messages that never drain does not raise the depth ' +
          'alarm, but it is the same outage.',
        metric: this.queues.workQueue.metricApproximateAgeOfOldestMessage({
          period: Duration.minutes(5),
          statistic: 'Maximum',
        }),
        threshold: (options.oldestMessageAge ?? Duration.minutes(15))
          .toSeconds(),
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    );

    // Any message in either DLQ is actionable, so both thresholds are zero.
    // They are separate alarms because the remedies differ — re-fetch versus
    // re-run — and a single alarm would make every page start with "which
    // kind?".
    add(
      this.dlqAlarm(
        'CoreDeadLetterQueueAlarm',
        'core-dlq-depth',
        this.queues.coreDeadLetterQueue.metricApproximateNumberOfMessagesVisible(
          { period: Duration.minutes(5), statistic: 'Maximum' }
        ),
        'A trigger is parked in the core DLQ: the record could not be read ' +
          'from Heartland. Replay by re-fetching.'
      )
    );

    add(
      this.dlqAlarm(
        'HandlerDeadLetterQueueAlarm',
        'handler-dlq-depth',
        this.queues.handlerDeadLetterQueue.metricApproximateNumberOfMessagesVisible(
          { period: Duration.minutes(5), statistic: 'Maximum' }
        ),
        'A record is in the handler DLQ: it was read but the handler could ' +
          'not act on it. Replay by re-running the handler.'
      )
    );

    // Receiver 429s. Either an attack or a legitimate flood, and both need a
    // human — a throttled receiver is dropping webhooks Heartland will not
    // redeliver, and repeated failures are how Heartland decides to disable
    // the endpoint.
    add(
      new cloudwatch.Alarm(this, 'ReceiverThrottleAlarm', {
        alarmName: `${Stack.of(this).stackName}-receiver-throttles`,
        alarmDescription:
          'The receiver is returning HTTP 429: reserved concurrency is ' +
          'exhausted. Those webhooks are gone — Heartland does not ' +
          'redeliver — and sustained failures risk Heartland disabling the ' +
          'endpoint.',
        metric: this.receiver.metricThrottles({
          period: Duration.minutes(5),
          statistic: 'Sum',
        }),
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    );

    if (this.edge) {
      add(
        new cloudwatch.Alarm(this, 'EdgeBlockedRequestsAlarm', {
          alarmName: `${Stack.of(this).stackName}-waf-blocked-requests`,
          alarmDescription:
            'WAF is blocking requests to the receiver at a rate worth ' +
            'looking at. This is the alarm that should fire instead of the ' +
            'receiver-throttle one during a flood.',
          metric: this.edge.metricBlockedRequests().with({
            period: Duration.minutes(5),
          }),
          threshold: options.blockedRequestsThreshold ?? 100,
          evaluationPeriods: 1,
          comparisonOperator:
            cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        })
      );
    }
  }

  private dlqAlarm(
    id: string,
    nameSuffix: string,
    metric: cloudwatch.Metric,
    description: string
  ): cloudwatch.Alarm {
    return new cloudwatch.Alarm(this, id, {
      alarmName: `${Stack.of(this).stackName}-${nameSuffix}`,
      alarmDescription: description,
      metric,
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }

  private addOutputs(): void {
    for (const endpoint of this.endpoints) {
      this.output(
        `WebhookUrl${tenantLogicalId(endpoint.tenantId)}${capitalize(
          endpoint.event
        )}`,
        endpoint.url,
        'Register this URL with Heartland for ' +
          `${endpoint.heartlandEventName} on tenant ${endpoint.tenantId}`
      );
    }

    this.output(
      'WorkQueueUrl',
      this.queues.workQueue.queueUrl,
      'Webhook work queue'
    );
    this.output(
      'CoreDeadLetterQueueUrl',
      this.queues.coreDeadLetterQueue.queueUrl,
      'Core DLQ — parked triggers, replayed by re-fetching'
    );
    this.output(
      'HandlerDeadLetterQueueUrl',
      this.queues.handlerDeadLetterQueue.queueUrl,
      'Handler DLQ — records the handler could not act on, replayed by ' +
        're-running'
    );
    this.output(
      'AlarmTopicArn',
      this.alarmTopic.topicArn,
      'Subscribe here to be told when the pipeline is unhealthy'
    );
    this.output(
      'HeartlandSecretArn',
      this.heartlandSecret.secretArn,
      `Populate this with the ${this.environment} tenant's Heartland ` +
        'credentials; nothing reads it yet'
    );
  }

  /**
   * An output with the logical id spelled out.
   *
   * CDK derives an output's logical id from its construct path plus a hash, so
   * nesting this construct in a stack would turn `WebhookUrlBamherndonItem`
   * into `PipelineWebhookUrlBamherndonItemA4935A34`. These names are read by
   * people and by whatever registers the webhook, so they are fixed here —
   * which also means moving the construct does not rename them.
   */
  private output(name: string, value: string, description: string): void {
    const output = new CfnOutput(this, name, { value, description });
    output.overrideLogicalId(name);
  }
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
