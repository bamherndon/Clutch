import { secretsManagerClient, sqsClient } from '../../src/aws-clients';
import { shadowTransactionFixture } from '../../src/config';
import { pollUntil } from '../../src/polling';
import {
  coreDeadLetterQueueUrl,
  heartlandSecretArn,
  webhookUrl,
} from '../../src/shadow/resource-names';
import { withBrokenSecret } from '../../src/secrets';
import { findMessage, tryPurgeQueue } from '../../src/sqs';
import { postTrigger } from '../../src/trigger';
import { connectToShadow } from './shadow-context';

/**
 * Test 5 of 7, deferred — but less far than it was.
 *
 * "Core DLQ holds a replayable trigger when the fetch fails." The task
 * names a deliberately bad shadow credential as the cheapest lever for
 * provoking this honestly, and the mechanism for doing that safely —
 * `withBrokenSecret` (`src/secrets.ts`) — is built and unit-tested: it
 * reads the current secret value, overwrites it, runs the test body, and
 * restores the original value in a `finally` even if the body throws.
 *
 * What unblocked half of this: #51 added `HeartlandSecretArn` as a stack
 * output (`heartlandSecretPath`/`WebhookPipeline.heartlandSecret` in
 * heartland-webhooks-infrastructure), reserving `clutch/<environment>/heartland`
 * per environment. That used to be this test's blocker — there was no way
 * to discover which secret to break.
 *
 * What still blocks it: **#30, the real receiver entry point, does not
 * exist yet.** `heartland-webhooks-infrastructure/src/app.ts` is explicit
 * that both Lambdas run placeholder code today
 * (`-c allowPlaceholderCode=true`) that throws unconditionally, regardless
 * of any credential. Breaking the secret and POSTing a trigger right now
 * would exercise a Lambda invocation error, not the receiver's own
 * `park(...)` path (`heartland-webhooks-core/src/lambda/receiver.ts`) that
 * is supposed to write a `ParkedTrigger` to the core DLQ when
 * `TenantConfig.getToken` or the authoritative fetch fails. There is
 * nothing to assert against yet.
 *
 * Once #30 lands and actually loads a token from this secret, flipping
 * `it.skip` to `it` below is the only change this test needs.
 */
describe('core DLQ holds a replayable trigger when the fetch fails', () => {
  it.skip('deferred: needs #30 (the real receiver) to read the secret this test breaks', async () => {
    const shadow = await connectToShadow();
    const fixture = shadowTransactionFixture();
    const secretArn = heartlandSecretArn(shadow.outputs);
    const queueUrl = coreDeadLetterQueueUrl(shadow.outputs);
    const sqs = sqsClient();
    const secrets = secretsManagerClient();

    await tryPurgeQueue(queueUrl, sqs);

    await withBrokenSecret(secretArn, secrets, async () => {
      const url = webhookUrl(shadow.outputs, fixture.tenantId, 'transaction');
      const response = await postTrigger(url, fixture.recordId);
      expect(response.body.status).toBe('error');

      await pollUntil(
        () =>
          findMessage(
            queueUrl,
            (body) => body.includes(String(fixture.recordId)),
            sqs
          ),
        {
          description: `a core DLQ entry for recordId ${fixture.recordId} after a broken credential`,
          timeoutMs: 60_000,
          intervalMs: 3_000,
        }
      );
    });
  });
});
