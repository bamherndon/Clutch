import { Duration } from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/**
 * The work queue and both dead-letter queues
 * ([ADR-0007](../../../design/adr/0007-asynchronous-processing-with-dlqs.md)).
 *
 * The two DLQs are asymmetric, and that asymmetry is the thing to understand
 * before changing anything here:
 *
 * - The **handler DLQ** is a redrive policy. SQS moves a message there once
 *   `maxReceiveCount` deliveries have failed; no code writes to it.
 * - The **core DLQ** has no redrive policy and cannot have one. The receiver is
 *   not consuming a queue — it is answering an HTTP request — so there is
 *   nothing for SQS to count receives against. The receiver writes to it
 *   explicitly through `EventPublisher.park`.
 *
 * It is easy to assume both are configuration. Only one is. A core DLQ left
 * unwired is an empty queue and a green alarm, which reads exactly like
 * "nothing has failed".
 */

/** AWS caps SQS visibility timeout at 12 hours. */
const MAX_VISIBILITY_TIMEOUT = Duration.hours(12);

/**
 * The multiplier AWS recommends between a consuming function's timeout and the
 * queue's visibility timeout.
 *
 * Six, not one-plus-epsilon. The timeout has to cover the invocation *plus*
 * the time a message spends waiting in a batch and being retried by the event
 * source mapping, and a margin that small makes redelivery-during-execution a
 * matter of scheduling luck.
 */
const VISIBILITY_TIMEOUT_FACTOR = 6;

export interface WebhookQueuesProps {
  /**
   * The dispatcher Lambda's timeout.
   *
   * Required, because the visibility timeout is derived from it and validated
   * against it. Taking the timeout rather than a `Function` is deliberate: an
   * `IFunction` does not expose its timeout, so a construct that accepted one
   * could not check the invariant it exists to protect.
   */
  dispatcherTimeout: Duration;

  /**
   * Overrides the derived visibility timeout.
   *
   * Must exceed `dispatcherTimeout`, and synthesis fails if it does not.
   */
  visibilityTimeout?: Duration;

  /**
   * Deliveries before a message goes to the handler DLQ. Default 5.
   *
   * Counts deliveries, not handler-internal retries — the handler's own
   * backoff happens inside one delivery.
   */
  maxReceiveCount?: number;

  /** How long the work queue holds a message. Default 4 days (the SQS default). */
  retentionPeriod?: Duration;

  /**
   * How long either DLQ holds a message. Default 14 days, the maximum.
   *
   * A DLQ message is a thing a human has to look at, and the maximum is the
   * difference between "failed over a long weekend" and "failed over a long
   * weekend and then expired".
   */
  deadLetterRetentionPeriod?: Duration;
}

export class WebhookQueues extends Construct {
  /** Validated records, consumed by the dispatcher. */
  readonly workQueue: sqs.Queue;

  /** Records read but not acted on. Replayed by re-running the handler. */
  readonly handlerDeadLetterQueue: sqs.Queue;

  /** Triggers never turned into records. Replayed by re-fetching. */
  readonly coreDeadLetterQueue: sqs.Queue;

  /** The effective visibility timeout, derived or supplied. */
  readonly visibilityTimeout: Duration;

  readonly maxReceiveCount: number;

  constructor(scope: Construct, id: string, props: WebhookQueuesProps) {
    super(scope, id);

    this.visibilityTimeout = resolveVisibilityTimeout(props);
    this.maxReceiveCount = props.maxReceiveCount ?? 5;

    if (this.maxReceiveCount < 1) {
      throw new Error(
        `maxReceiveCount must be at least 1; got ${this.maxReceiveCount}`
      );
    }

    const deadLetterRetention =
      props.deadLetterRetentionPeriod ?? Duration.days(14);

    this.coreDeadLetterQueue = new sqs.Queue(this, 'CoreDeadLetterQueue', {
      // No redrive policy by design: nothing consumes from the receiver's
      // side of the pipeline, so there is no delivery count to trigger one.
      // The receiver writes here itself.
      retentionPeriod: deadLetterRetention,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    this.handlerDeadLetterQueue = new sqs.Queue(
      this,
      'HandlerDeadLetterQueue',
      {
        retentionPeriod: deadLetterRetention,
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
        // Deliberately matches the work queue's. A message redriven back from
        // here is consumed by the same dispatcher under the same timeout.
        visibilityTimeout: this.visibilityTimeout,
      }
    );

    this.workQueue = new sqs.Queue(this, 'WorkQueue', {
      visibilityTimeout: this.visibilityTimeout,
      retentionPeriod: props.retentionPeriod ?? Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: {
        queue: this.handlerDeadLetterQueue,
        maxReceiveCount: this.maxReceiveCount,
      },
    });
  }
}

function resolveVisibilityTimeout(props: WebhookQueuesProps): Duration {
  const dispatcherSeconds = props.dispatcherTimeout.toSeconds();

  if (props.visibilityTimeout) {
    const suppliedSeconds = props.visibilityTimeout.toSeconds();
    if (suppliedSeconds <= dispatcherSeconds) {
      // The whole reason this construct takes the dispatcher's timeout.
      // Without the check, a visibility timeout at or under the function
      // timeout lets SQS redeliver a message while the first attempt is still
      // running, and a handler that is not idempotent does its work twice —
      // a double GroupMe post, or worse, a double write back to Heartland.
      throw new Error(
        `visibilityTimeout (${suppliedSeconds}s) must exceed the dispatcher ` +
          `Lambda's timeout (${dispatcherSeconds}s), or SQS will redeliver a ` +
          'message while the first attempt is still running. AWS recommends ' +
          `${VISIBILITY_TIMEOUT_FACTOR}x the function timeout; omit ` +
          'visibilityTimeout to get that.'
      );
    }
    return props.visibilityTimeout;
  }

  const derived = Duration.seconds(
    dispatcherSeconds * VISIBILITY_TIMEOUT_FACTOR
  );
  return derived.toSeconds() > MAX_VISIBILITY_TIMEOUT.toSeconds()
    ? MAX_VISIBILITY_TIMEOUT
    : derived;
}
