import { sqsClient } from '../../src/aws-clients';
import { shadowTransactionFixture } from '../../src/config';
import { waitThenAssertAbsent } from '../../src/polling';
import { coreDeadLetterQueueUrl, webhookUrl } from '../../src/shadow/resource-names';
import { findMessage, tryPurgeQueue } from '../../src/sqs';
import { postTriggerBody } from '../../src/trigger';
import { connectToShadow } from './shadow-context';

/**
 * Test 3 of 7. A body `parseTrigger` cannot read at all — not even far
 * enough to find an id — comes back `error`. It is deliberately *not*
 * parked: with no id there is nothing to re-fetch, and a parked entry a
 * human cannot action would just be noise in the one place meant to be
 * actionable (see receiver.ts's comment on the un-parked path).
 */
describe('unparseable trigger: a body with no numeric id', () => {
  it('errors and parks nothing in the core DLQ', async () => {
    const shadow = await connectToShadow();
    const fixture = shadowTransactionFixture();

    const queueUrl = coreDeadLetterQueueUrl(shadow.outputs);
    const client = sqsClient();
    // Best-effort isolation: an empty DLQ is what makes "nothing landed"
    // provable rather than coincidental. SQS allows one purge per 60s per
    // queue, so this can itself fail harmlessly under rapid reruns — see
    // tryPurgeQueue.
    await tryPurgeQueue(queueUrl, client);

    const url = webhookUrl(shadow.outputs, fixture.tenantId, 'transaction');
    // Valid JSON, but no top-level numeric `id` — exactly what
    // `parseTrigger` rejects with "trigger is missing a numeric id".
    const response = await postTriggerBody(url, JSON.stringify({ not_an_id: true }));

    expect(response.httpStatus).toBe(200);
    expect(response.body.status).toBe('error');
    expect(response.body.recordId).toBeUndefined();
    expect(response.body.parked).not.toBe(true);

    await waitThenAssertAbsent(
      () => findMessage(queueUrl, () => true, client),
      {
        description:
          'any core DLQ entry (none expected: an unparseable trigger has no ' +
          'id to park)',
      }
    );
  });
});
