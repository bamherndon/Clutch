import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type {
  EventPublisher,
  ParkedTrigger,
  QueueMessage,
} from 'heartland-webhooks-core';
import {
  PublisherQueueUrls,
  publisherUrlsFromEnvironment,
} from './environment';

/**
 * The SQS-backed {@link EventPublisher}.
 *
 * It lives in this package and not in core on purpose. Core has zero runtime
 * dependencies by decision
 * (`heartland-webhooks-core/design/adr/0004-zero-runtime-dependencies.md`), and
 * `EventPublisher` exists precisely so that the AWS SDK stays on the
 * deployment side of that line. Core defines the shape; the module that owns
 * the queues owns the code that talks to them.
 */

/**
 * The slice of `SQSClient` this uses.
 *
 * Narrow on purpose: it is the seam tests inject through, and no test in this
 * repo makes a network call.
 */
export interface SqsSendClient {
  send(command: SendMessageCommand): Promise<unknown>;
}

export interface SqsEventPublisherOptions extends PublisherQueueUrls {
  /** Defaults to a real `SQSClient` built from the ambient Lambda config. */
  client?: SqsSendClient;
}

/**
 * Thrown when SQS rejects a send, naming which queue and which event.
 *
 * A bare SDK error says `AWS.SimpleQueueService.NonExistentQueue` and nothing
 * about what was lost. The receiver logs this and — for a failed `publish` —
 * parks the trigger, so the message is the only record a human gets of what
 * went into the DLQ and why.
 */
export class PublishFailedError extends Error {
  /**
   * Declared rather than inherited: the package targets ES2020, where
   * `Error.cause` is not in the standard library yet.
   */
  readonly cause: unknown;

  constructor(
    readonly queueUrl: string,
    readonly target: 'work queue' | 'core DLQ',
    readonly idempotencyKey: string | undefined,
    cause: unknown
  ) {
    super(
      `failed to send to the ${target} (${queueUrl})` +
        (idempotencyKey ? ` for ${idempotencyKey}` : '') +
        `: ${describe(cause)}`
    );
    this.name = 'PublishFailedError';
    this.cause = cause;
  }
}

export class SqsEventPublisher implements EventPublisher {
  private readonly client: SqsSendClient;
  private readonly workQueueUrl: string;
  private readonly coreDlqUrl: string;

  constructor(options: SqsEventPublisherOptions) {
    this.workQueueUrl = requireUrl(options.workQueueUrl, 'workQueueUrl');
    this.coreDlqUrl = requireUrl(options.coreDlqUrl, 'coreDlqUrl');
    this.client = options.client ?? new SQSClient({});
  }

  /**
   * Build one from the environment the stack set.
   *
   * The call a receiver's Lambda entry point makes at module scope, so the
   * client and its connection pool are reused across invocations.
   */
  static fromEnvironment(
    env?: NodeJS.ProcessEnv,
    client?: SqsSendClient
  ): SqsEventPublisher {
    return new SqsEventPublisher({
      ...publisherUrlsFromEnvironment(env),
      client,
    });
  }

  async publish(message: QueueMessage): Promise<void> {
    await this.send(this.workQueueUrl, 'work queue', message, {
      eventType: message.eventType,
      tenantId: message.tenantId,
      idempotencyKey: message.idempotencyKey,
    });
  }

  async park(trigger: ParkedTrigger): Promise<void> {
    await this.send(this.coreDlqUrl, 'core DLQ', trigger, {
      eventType: trigger.eventType,
      tenantId: trigger.tenantId,
    });
  }

  /**
   * One send, with the message body as JSON and a few fields lifted into
   * message attributes.
   *
   * The attributes duplicate what is already in the body. That is worth the
   * bytes: the console shows attributes without a receive, so "how many of
   * these 400 parked triggers are tenant X's?" is answerable from a DLQ
   * listing rather than by draining it.
   */
  private async send(
    queueUrl: string,
    target: 'work queue' | 'core DLQ',
    body: QueueMessage | ParkedTrigger,
    attributes: Record<string, string | undefined>
  ): Promise<void> {
    const command = new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(body),
      MessageAttributes: stringAttributes({
        ...attributes,
        schemaVersion: String(body.schemaVersion),
      }),
    });

    try {
      await this.client.send(command);
    } catch (cause) {
      throw new PublishFailedError(
        queueUrl,
        target,
        'idempotencyKey' in body ? body.idempotencyKey : undefined,
        cause
      );
    }
  }
}

function stringAttributes(
  values: Record<string, string | undefined>
): Record<string, { DataType: string; StringValue: string }> {
  const attributes: Record<
    string,
    { DataType: string; StringValue: string }
  > = {};
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') {
      attributes[name] = { DataType: 'String', StringValue: value };
    }
  }
  return attributes;
}

function requireUrl(url: string, field: string): string {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new TypeError(
      `SqsEventPublisher: ${field} is required; got ${JSON.stringify(url)}`
    );
  }
  return url;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
