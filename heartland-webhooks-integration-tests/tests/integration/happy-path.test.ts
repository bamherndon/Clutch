import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { DefaultHeartlandApiClient, NoopLogger } from 'heartland-webhooks-core';
import { cloudWatchLogsClient } from '../../src/aws-clients';
import { shadowHeartlandCredentials, shadowTransactionFixture } from '../../src/config';
import { fetchLogMessages } from '../../src/cloudwatch-logs';
import { captureFixtureIfAbsent } from '../../src/fixture-capture';
import { pollUntil } from '../../src/polling';
import { functionNameFor, logGroupNameForFunction } from '../../src/shadow/lambda-discovery';
import { webhookUrl } from '../../src/shadow/resource-names';
import { postTrigger } from '../../src/trigger';
import { connectToShadow } from './shadow-context';

/**
 * Test 1 of 7, and the most valuable: this is what turns "the Ticket type
 * was inferred, never observed" (#28) into an actual answer.
 *
 * Two independent checks, deliberately:
 *
 * 1. **Through the real pipeline**: POST the trigger, assert `accepted`,
 *    then poll the dispatcher's CloudWatch log for the logging handler's
 *    line about this record (#44, `heartland-webhooks-logging-handler`)
 *    and check the field names and presence flags it reports — never a
 *    value it did not log, because it deliberately never logs one. The
 *    handler logs `context.logger.info('transaction record received', {
 *    keys, values, present })` where `values` is allowlisted to
 *    `id`/`type`/`status` and `present` only answers whether
 *    `'completed?'` exists (`logging-transaction-handler.ts`) — this test
 *    reads exactly that shape, nothing richer.
 * 2. **Direct to Heartland**: call `GET /api/sales/tickets/{id}` ourselves,
 *    the same request the receiver just made, and save *that* response as
 *    the core fixture. The pipeline's own log line is deliberately a
 *    filtered summary, not ground truth — the fixture needs the literal
 *    body.
 *
 * Lambda's log forwarding turns a multi-line `console.log` (the pretty-
 * printed JSON `safeStringify` produces) into one CloudWatch event per
 * physical line in practice, so this checks each required substring
 * against the whole set of collected messages rather than against one
 * event — see `fetchLogMessages`.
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

    // Poll only for *arrival* — the header line plus the allowlisted id
    // value, proof this summary is about our trigger and not some other
    // test's traffic. Deliberately not polling for "completed?": true: if
    // the real record does not have that field, this test's job is to
    // reveal that, not to spin until a wrong assumption becomes true. That
    // assertion happens below, once, after arrival — so a failure there
    // reads as "the assumption was wrong" rather than a misleading
    // PollTimeoutError that looks like the message never arrived at all.
    const arrivalMarkers = ['transaction record received', `"id": ${fixture.recordId}`];

    const messages = await pollUntil(
      async () => {
        const seen = await fetchLogMessages(logGroupName, startTime, logs);
        const joined = seen.join('\n');
        const allPresent = arrivalMarkers.every((marker) => joined.includes(marker));
        return allPresent ? seen : undefined;
      },
      {
        description:
          `the logging handler's "transaction record received" summary for ` +
          `recordId ${fixture.recordId} ("id": ${fixture.recordId})`,
        timeoutMs: 90_000,
        intervalMs: 3_000,
      }
    );
    const joined = messages.join('\n');
    expect(joined).toContain('transaction record received');

    // The actual verification this whole test exists for: does
    // 'completed?' really arrive the way the design assumes? A `false`
    // here is not a bug in this test — it is exactly the kind of inference
    // this package exists to turn into an observation.
    expect(joined).toContain('"completed?": true');

    // The field *names* on the real record — the shape of `Ticket` itself.
    // Not asserted strictly beyond `id` (Heartland may add fields over
    // time); this is evidence to read, and the fixture captured below is
    // the permanent record of what else was there.
    const keysLine = messages.find((m) => m.includes('"keys"'));
    if (keysLine) {
      expect(keysLine).toContain('"id"');
    }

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
