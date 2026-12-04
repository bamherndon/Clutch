import { sqsClient } from '../../src/aws-clients';
import { shadowTransactionFixture } from '../../src/config';
import { waitThenAssertAbsent } from '../../src/polling';
import { coreDeadLetterQueueUrl, webhookUrl } from '../../src/shadow/resource-names';
import { findMessage } from '../../src/sqs';
import { postTrigger } from '../../src/trigger';
import { connectToShadow } from './shadow-context';

/**
 * Test 2 of 7. A forged or stale trigger — an id Heartland's own 404
 * answers for — must come back `rejected`, not `error`, and must not be
 * parked in the core DLQ. #30 argued the distinction matters: `rejected`
 * means "this was never real" and needs no human; `error`/parked means "we
 * could not tell" and does. Conflating them either floods the DLQ with
 * forged traffic or silently drops real outages.
 */
describe('forged trigger: an id that does not exist', () => {
  it('is rejected, not errored, and never reaches the core DLQ', async () => {
    const shadow = await connectToShadow();
    const fixture = shadowTransactionFixture();

    // Comfortably past any real id in a test tenant, and specific enough
    // that a false-positive match against unrelated DLQ traffic is very
    // unlikely.
    const forgedRecordId = 999_999_937;

    const url = webhookUrl(shadow.outputs, fixture.tenantId, 'transaction');
    const response = await postTrigger(url, forgedRecordId);

    expect(response.httpStatus).toBe(200);
    expect(response.body.status).toBe('rejected');
    expect(response.body.recordId).toBe(forgedRecordId);

    const queueUrl = coreDeadLetterQueueUrl(shadow.outputs);
    const client = sqsClient();
    await waitThenAssertAbsent(
      () =>
        findMessage(
          queueUrl,
          (body) => body.includes(String(forgedRecordId)),
          client
        ),
      { description: `a core DLQ entry for forged recordId ${forgedRecordId}` }
    );
  });
});
