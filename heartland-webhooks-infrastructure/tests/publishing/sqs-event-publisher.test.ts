import { SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  buildParkedTrigger,
  buildQueueMessage,
  parseQueueMessage,
} from 'heartland-webhooks-core';

import {
  CORE_DLQ_URL_ENV,
  PublishFailedError,
  SqsEventPublisher,
  WORK_QUEUE_URL_ENV,
  publisherEnvironment,
  publisherUrlsFromEnvironment,
} from '../../src';

const WORK_QUEUE = 'https://sqs.us-east-1.amazonaws.com/123456789012/work';
const CORE_DLQ = 'https://sqs.us-east-1.amazonaws.com/123456789012/core-dlq';

/**
 * A stand-in for `SQSClient` that records commands.
 *
 * No test here touches the network; this is the seam `SqsSendClient` exists
 * for.
 */
class FakeSqs {
  readonly sent: SendMessageCommand[] = [];
  error?: unknown;

  async send(command: SendMessageCommand): Promise<unknown> {
    this.sent.push(command);
    if (this.error !== undefined) {
      throw this.error;
    }
    return { MessageId: 'fake' };
  }

  get only(): SendMessageCommand['input'] {
    if (this.sent.length !== 1) {
      throw new Error(`Expected one send, got ${this.sent.length}`);
    }
    return this.sent[0].input;
  }
}

function message() {
  return buildQueueMessage({
    eventType: 'sales_transaction_completed',
    tenantId: 'bamherndon',
    recordId: 4242,
    record: { id: 4242, total: '19.99' },
    receivedAt: '2026-11-26T12:00:00.000Z',
    fetchedAt: '2026-11-26T12:00:01.000Z',
  });
}

function trigger() {
  return buildParkedTrigger({
    eventType: 'sales_transaction_completed',
    tenantId: 'bamherndon',
    recordId: 4242,
    reason: 'fetch failed after retries: 503 from Heartland',
    receivedAt: '2026-11-26T12:00:00.000Z',
  });
}

function publisher(client: FakeSqs): SqsEventPublisher {
  return new SqsEventPublisher({
    workQueueUrl: WORK_QUEUE,
    coreDlqUrl: CORE_DLQ,
    client,
  });
}

describe('publish', () => {
  it('sends the message to the work queue as JSON', async () => {
    const client = new FakeSqs();
    const published = message();
    await publisher(client).publish(published);

    expect(client.only.QueueUrl).toBe(WORK_QUEUE);
    expect(JSON.parse(client.only.MessageBody as string)).toEqual(published);
  });

  it('sends a body core\'s own parser accepts', async () => {
    // The cross-package contract, asserted against core rather than against a
    // copy of its shape. If the receiver and the dispatcher ever disagree
    // about the envelope, this is where it shows up.
    const client = new FakeSqs();
    await publisher(client).publish(message());

    const parsed = parseQueueMessage(
      JSON.parse(client.only.MessageBody as string)
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.tenantId).toBe('bamherndon');
      expect(parsed.value.idempotencyKey).toBe(
        'bamherndon:sales_transaction_completed:4242'
      );
    }
  });

  it('lifts the routing fields into message attributes', async () => {
    const client = new FakeSqs();
    await publisher(client).publish(message());

    expect(client.only.MessageAttributes).toEqual({
      eventType: {
        DataType: 'String',
        StringValue: 'sales_transaction_completed',
      },
      tenantId: { DataType: 'String', StringValue: 'bamherndon' },
      idempotencyKey: {
        DataType: 'String',
        StringValue: 'bamherndon:sales_transaction_completed:4242',
      },
      schemaVersion: { DataType: 'String', StringValue: '1' },
    });
  });

  it('wraps an SQS failure with the queue and the event', async () => {
    const client = new FakeSqs();
    client.error = new Error('AWS.SimpleQueueService.NonExistentQueue');

    await expect(publisher(client).publish(message())).rejects.toThrow(
      PublishFailedError
    );
    await expect(publisher(client).publish(message())).rejects.toThrow(
      /work queue .* for bamherndon:sales_transaction_completed:4242/
    );
  });
});

describe('park', () => {
  it('writes the trigger to the core DLQ, not the work queue', async () => {
    // The core DLQ is written explicitly because the receiver has no redrive
    // policy to lean on; this is the code that does the writing.
    const client = new FakeSqs();
    const parked = trigger();
    await publisher(client).park(parked);

    expect(client.only.QueueUrl).toBe(CORE_DLQ);
    expect(JSON.parse(client.only.MessageBody as string)).toEqual(parked);
  });

  it('omits the idempotency key a parked trigger does not have', async () => {
    const client = new FakeSqs();
    await publisher(client).park(trigger());
    expect(client.only.MessageAttributes?.idempotencyKey).toBeUndefined();
    expect(client.only.MessageAttributes?.tenantId).toEqual({
      DataType: 'String',
      StringValue: 'bamherndon',
    });
  });

  it('wraps a failed park, which is the one genuinely lossy path', async () => {
    const client = new FakeSqs();
    client.error = new Error('AccessDenied');

    await expect(publisher(client).park(trigger())).rejects.toThrow(
      /core DLQ/
    );
  });
});

describe('construction', () => {
  it.each([
    ['workQueueUrl', { workQueueUrl: '', coreDlqUrl: CORE_DLQ }],
    ['coreDlqUrl', { workQueueUrl: WORK_QUEUE, coreDlqUrl: '  ' }],
  ])('refuses a missing %s', (field, urls) => {
    expect(
      () => new SqsEventPublisher({ ...urls, client: new FakeSqs() })
    ).toThrow(new RegExp(field));
  });
});

describe('the environment contract', () => {
  it('writes and reads the same variable names', () => {
    // The test that would have caught the predecessor's
    // TOYHOUSE_MASTER_DATA_S3_PATH / _S3_URI mismatch: produce the stack's
    // environment block, read it back, and compare.
    const written = publisherEnvironment({
      workQueueUrl: WORK_QUEUE,
      coreDlqUrl: CORE_DLQ,
    });

    expect(Object.keys(written).sort()).toEqual(
      [WORK_QUEUE_URL_ENV, CORE_DLQ_URL_ENV].sort()
    );
    expect(publisherUrlsFromEnvironment(written)).toEqual({
      workQueueUrl: WORK_QUEUE,
      coreDlqUrl: CORE_DLQ,
    });
  });

  it('builds a publisher straight from the environment', async () => {
    const client = new FakeSqs();
    const publisherFromEnv = SqsEventPublisher.fromEnvironment(
      publisherEnvironment({ workQueueUrl: WORK_QUEUE, coreDlqUrl: CORE_DLQ }),
      client
    );

    await publisherFromEnv.publish(message());
    expect(client.only.QueueUrl).toBe(WORK_QUEUE);
  });

  it.each([WORK_QUEUE_URL_ENV, CORE_DLQ_URL_ENV])(
    'fails loudly when %s is missing',
    (missing) => {
      const env = publisherEnvironment({
        workQueueUrl: WORK_QUEUE,
        coreDlqUrl: CORE_DLQ,
      });
      delete env[missing];

      expect(() => publisherUrlsFromEnvironment(env)).toThrow(
        new RegExp(`${missing} is not set`)
      );
    }
  );
});
