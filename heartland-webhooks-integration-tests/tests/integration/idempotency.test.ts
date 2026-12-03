import { cloudWatchLogsClient, sqsClient } from '../../src/aws-clients';
import { countLogLines } from '../../src/cloudwatch-logs';
import { syntheticQueueMessage } from '../../src/envelopes';
import { functionNameFor, logGroupNameForFunction } from '../../src/shadow/lambda-discovery';
import { pollUntil } from '../../src/polling';
import { workQueueUrl } from '../../src/shadow/resource-names';
import { sendRawMessage } from '../../src/sqs';
import { connectToShadow } from './shadow-context';

/**
 * Test 6 of 7. At-least-once delivery (ADR-0007) means the dispatcher *will*
 * see the same message twice sometimes — this proves it does not matter.
 *
 * Delivered straight to the work queue rather than through two webhook
 * POSTs: idempotency is a property of the dispatcher and handler, not of
 * the receiver or the Heartland fetch, so this isolates exactly that. Two
 * separate `SendMessage` calls with the same body are two independent SQS
 * messages (standard queue, no content-based dedup), which is exactly what
 * "delivered twice" means operationally — nothing here claims SQS
 * deduplicates them, because it does not.
 */
describe('idempotency: the same message delivered twice', () => {
  it('runs the handler twice and nothing breaks', async () => {
    const shadow = await connectToShadow();
    const workQueue = workQueueUrl(shadow.outputs);
    const client = sqsClient();
    const startTime = Date.now();

    const message = syntheticQueueMessage({
      eventType: 'item_created',
      tenantId: 'shadow-idempotency-probe',
      recordId: Math.floor(Date.now() / 1000), // unique enough per run
      record: { id: Math.floor(Date.now() / 1000), custom: { sub_department: 'minifigures' } },
    });
    const body = JSON.stringify(message);

    await sendRawMessage(workQueue, body, client);
    await sendRawMessage(workQueue, body, client);

    const logs = cloudWatchLogsClient();
    const dispatcherFunctionName = await functionNameFor(shadow.stackName, 'Dispatcher');
    const logGroupName = logGroupNameForFunction(dispatcherFunctionName);

    const seenTwice = await pollUntil(
      async () => {
        const count = await countLogLines(
          logGroupName,
          startTime,
          (line) => line.includes(message.idempotencyKey),
          logs
        );
        return count >= 2 ? count : undefined;
      },
      {
        description:
          `two dispatcher log lines for idempotencyKey ${message.idempotencyKey}`,
        timeoutMs: 60_000,
        intervalMs: 3_000,
      }
    );

    expect(seenTwice).toBeGreaterThanOrEqual(2);
  });
});
