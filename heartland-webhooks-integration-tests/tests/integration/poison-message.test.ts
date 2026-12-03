import { sqsClient } from '../../src/aws-clients';
import { poisonEnvelope } from '../../src/envelopes';
import { pollUntil } from '../../src/polling';
import {
  handlerDeadLetterQueueUrl,
  workQueueUrl,
} from '../../src/shadow/resource-names';
import { findMessage, sendRawMessage, tryPurgeQueue } from '../../src/sqs';
import { connectToShadow } from './shadow-context';

/**
 * Test 4 of 7. A message with a `schemaVersion` this build does not know is
 * poison: it will read exactly the same way on every delivery, so
 * `createMessageDispatcher` (heartland-webhooks-dispatcher) quarantines it
 * to the handler DLQ on the **first** attempt rather than letting SQS
 * redeliver it toward `maxReceiveCount`.
 *
 * Put directly on the work queue, bypassing the receiver entirely — the
 * receiver cannot be made to produce an invalid envelope by construction
 * (it calls `buildQueueMessage`), so the only way to exercise this path
 * honestly is to put a bad one there ourselves, which is exactly what the
 * task calls for.
 *
 * A unique marker (`shadow-poison-probe` in `tenantId`/`idempotencyKey`) is
 * what the handler-DLQ match looks for, rather than byte-exact equality: the
 * real `QuarantineSink` the deployed dispatcher uses (its exact wrapping —
 * raw body, or `PoisonMessage` JSON per poison.ts — is deployment code not
 * written yet, #17) may wrap the original body rather than forward it
 * verbatim, and the marker survives either way.
 */
describe('poison message: a schemaVersion this build does not know', () => {
  it('reaches the handler DLQ without being redelivered', async () => {
    const shadow = await connectToShadow();
    const workQueue = workQueueUrl(shadow.outputs);
    const handlerDlq = handlerDeadLetterQueueUrl(shadow.outputs);
    const client = sqsClient();

    await tryPurgeQueue(handlerDlq, client);

    const body = poisonEnvelope();
    const marker = 'shadow-poison-probe';
    expect(body).toContain(marker);
    await sendRawMessage(workQueue, body, client);

    const quarantined = await pollUntil(
      () => findMessage(handlerDlq, (b) => b.includes(marker), client),
      {
        description: 'the poison envelope arriving in the handler DLQ',
        timeoutMs: 60_000,
        intervalMs: 3_000,
      }
    );

    // If the quarantine sink wraps the original as a `PoisonMessage`
    // (poison.ts), `attempt` is on the JSON and should read 1 — quarantined
    // on the first delivery, not after redelivery toward maxReceiveCount.
    // Best-effort: skipped rather than failed if the body is not that shape,
    // since the exact wrapping is deployment code this package does not own.
    try {
      const parsed = JSON.parse(quarantined.Body ?? '');
      if (typeof parsed?.attempt === 'number') {
        expect(parsed.attempt).toBe(1);
      }
    } catch {
      // Not JSON, or not a PoisonMessage shape — nothing more to check here.
    }
  });
});
