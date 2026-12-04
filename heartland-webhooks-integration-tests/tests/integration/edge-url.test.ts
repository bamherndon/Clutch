import { shadowTransactionFixture } from '../../src/config';
import { receiverFunctionUrl } from '../../src/shadow/lambda-discovery';
import { webhookUrl } from '../../src/shadow/resource-names';
import { postTrigger, triggerBody } from '../../src/trigger';
import { connectToShadow } from './shadow-context';

/**
 * Test 7 of 7. #19's whole premise — that CloudFront + WAF actually fronts
 * the receiver and the raw `AWS_IAM` Function URL cannot be posted to
 * directly — has never been checked against a real deployment.
 *
 * The CloudFront URL is one of the `WebhookUrl*` stack outputs; the raw
 * Function URL has none (`lambda-discovery.ts` explains why), so it is read
 * from the Lambda itself via `GetFunctionUrlConfig`, still stack-derived
 * rather than typed in by hand.
 */
describe('edge: the raw Function URL is unreachable; the CloudFront URL works', () => {
  it('rejects a direct POST to the Function URL', async () => {
    const shadow = await connectToShadow();
    const functionUrl = await receiverFunctionUrl(shadow.stackName);

    // No SigV4 signing: a plain POST is what any outsider — or a
    // misconfigured Heartland registration — would send. AWS_IAM auth
    // should answer 403 before the receiver's own code ever runs.
    const response = await fetch(functionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: triggerBody(1),
    });

    expect(response.status).toBe(403);
  });

  it('accepts the same trigger through the CloudFront URL', async () => {
    const shadow = await connectToShadow();
    const fixture = shadowTransactionFixture();
    const url = webhookUrl(shadow.outputs, fixture.tenantId, 'transaction');

    const response = await postTrigger(url, fixture.recordId);

    expect(response.httpStatus).toBe(200);
    // Any of the receiver's own statuses proves the request reached the
    // receiver at all — which the direct-URL case above must not.
    expect(['accepted', 'rejected', 'ignored', 'error']).toContain(
      response.body.status
    );
  });
});
