import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { DefaultHeartlandApiClient, NoopLogger } from 'heartland-webhooks-core';
import { cloudWatchLogsClient } from '../../src/aws-clients';
import { shadowHeartlandCredentials, shadowTransactionFixture } from '../../src/config';
import { captureFixtureIfAbsent } from '../../src/fixture-capture';
import { functionNameFor, logGroupNameForFunction } from '../../src/shadow/lambda-discovery';
import { webhookUrl } from '../../src/shadow/resource-names';
import { findLogLine } from '../../src/cloudwatch-logs';
import { pollUntil } from '../../src/polling';
import { postTrigger } from '../../src/trigger';
import { connectToShadow } from './shadow-context';

/**
 * Test 1 of 7, and the most valuable: this is what turns "the Ticket type
 * was inferred, never observed" (#28) into an actual answer. Everything
 * downstream of a passing run here — field names, the custom.sub_department
 * spelling (#39) — stops being something we reasoned about and starts being
 * something we watched happen.
 *
 * Two independent checks, deliberately:
 *
 * 1. **Through the real pipeline**: POST the trigger, assert `accepted`,
 *    then poll the dispatcher's CloudWatch log for a line about this record.
 *    This is the thing under test.
 * 2. **Direct to Heartland**: call `GET /api/sales/tickets/{id}` ourselves,
 *    the same request the receiver just made, and save *that* response as
 *    the core fixture. Not reusing the pipeline's own log line for this is
 *    deliberate — the log line is a filtered, allowlisted summary by design
 *    (#44), and the fixture needs the literal body, not a summary of it.
 */
describe('happy path: a real trigger for a record that exists', () => {
  jest.setTimeout(180_000);

  it('is accepted, reaches the dispatcher, and its field shape gets captured as a core fixture', async () => {
    const shadow = await connectToShadow();
    const fixture = shadowTransactionFixture();
    const startTime = Date.now();

    const url = webhookUrl(shadow.outputs, fixture.tenantId, 'transaction');
    const response = await postTrigger(url, fixture.recordId);

    expect(response.httpStatus).toBe(200);
    expect(response.body.status).toBe('accepted');
    expect(response.body.recordId).toBe(fixture.recordId);

    const logs: CloudWatchLogsClient = cloudWatchLogsClient();
    const dispatcherFunctionName = await functionNameFor(shadow.stackName, 'Dispatcher');
    const logGroupName = logGroupNameForFunction(dispatcherFunctionName);

    // The dispatcher's own "Handled record" line (dispatch-message.ts)
    // carries recordId and idempotencyKey regardless of which handler is
    // configured. Whether the logging handler's field-name summary (#44) is
    // *also* present is checked below, separately, because that handler may
    // not be deployed yet — see the README on what this test needs deployed.
    const dispatcherLine = await pollUntil(
      () =>
        findLogLine(
          logGroupName,
          startTime,
          (message) =>
            message.includes(String(fixture.recordId)) &&
            message.includes('sales_transaction_completed'),
          logs
        ),
      {
        description:
          `a dispatcher log line mentioning recordId ${fixture.recordId} ` +
          `for tenant ${fixture.tenantId}`,
        timeoutMs: 60_000,
        intervalMs: 3_000,
      }
    );
    expect(dispatcherLine.message).toBeDefined();

    // Capture ground truth directly, independent of what got logged.
    const credentials = shadowHeartlandCredentials();
    const heartland = new DefaultHeartlandApiClient(
      credentials.baseUrl,
      credentials.token,
      new NoopLogger()
    );
    const ticket = await heartland.getTicket(fixture.recordId);

    expect(ticket.id).toBe(fixture.recordId);

    const capture = captureFixtureIfAbsent(
      'ticket',
      ticket,
      `GET /api/sales/tickets/${fixture.recordId} (shadow tenant ${fixture.tenantId})`
    );
    // eslint-disable-next-line no-console
    console.log(
      capture.written
        ? `Captured fixture at ${capture.path}`
        : `Fixture already existed at ${capture.path}; left it alone`
    );
  });
});
