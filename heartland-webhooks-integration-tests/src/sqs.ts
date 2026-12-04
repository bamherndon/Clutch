import {
  DeleteMessageCommand,
  Message,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

/**
 * Thin wrappers over the SQS calls this suite needs. No business logic here
 * — `src/envelopes.ts` builds the message bodies, this just moves them.
 */

/**
 * Best-effort purge. Clean up, and tolerate failing to: SQS only allows one
 * purge per queue per 60 seconds, so a test run that purges twice in a row
 * gets `PurgeQueueInProgress` — that must not fail the test that asked for
 * the cleanup, only the thing that would have made the *next* test flaky if
 * we didn't try at all.
 */
export async function tryPurgeQueue(
  queueUrl: string,
  client: SQSClient
): Promise<void> {
  try {
    await client.send(new PurgeQueueCommand({ QueueUrl: queueUrl }));
  } catch (err) {
    console.warn(
      `Could not purge queue ${queueUrl} (continuing anyway): ${String(err)}`
    );
  }
}

export async function sendRawMessage(
  queueUrl: string,
  body: string,
  client: SQSClient
): Promise<void> {
  await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
}

/**
 * One poll attempt for a message matching `predicate`, deleting it on match
 * so a test does not re-observe its own message on a later unrelated check.
 * Non-matching messages are left alone — they are either another test's or
 * will be matched on a later attempt — up to SQS's own visibility timeout.
 *
 * Returns the parsed body, or `undefined` for "nothing yet", which is the
 * shape `pollUntil` wants.
 */
export async function findMessage(
  queueUrl: string,
  predicate: (body: string) => boolean,
  client: SQSClient
): Promise<Message | undefined> {
  const response = await client.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 1,
      // MessageSystemAttributeNames, not the deprecated AttributeNames: the
      // latter is typed to QueueAttributeName (queue-level settings like
      // VisibilityTimeout), not the per-message system attributes this
      // actually needs. The response field is still `Message.Attributes`
      // either way.
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    })
  );

  for (const message of response.Messages ?? []) {
    if (message.Body && predicate(message.Body)) {
      if (message.ReceiptHandle) {
        await client.send(
          new DeleteMessageCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
          })
        );
      }
      return message;
    }
  }
  return undefined;
}
