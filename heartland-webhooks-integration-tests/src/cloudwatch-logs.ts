import {
  CloudWatchLogsClient,
  FilteredLogEvent,
  FilterLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';

/**
 * One poll attempt against a log group for a line matching `predicate`.
 *
 * `startTime` scopes the search to "since this test started" so an assertion
 * cannot pass by matching a line a previous, unrelated run left behind — the
 * same reasoning as purging queues between tests, applied to a sink this
 * suite cannot purge.
 */
/**
 * Count log lines matching `predicate` since `startTime`.
 *
 * Used where "it happened" is not enough and "it happened twice" is the
 * actual assertion — the idempotency test (6), which delivers the same
 * message twice and needs to tell "ran twice" apart from "ran once and the
 * second delivery vanished" or "deduplicated, which this design does not
 * promise".
 */
export async function countLogLines(
  logGroupName: string,
  startTime: number,
  predicate: (message: string) => boolean,
  client: CloudWatchLogsClient
): Promise<number> {
  let nextToken: string | undefined;
  let count = 0;

  do {
    const response = await client.send(
      new FilterLogEventsCommand({
        logGroupName,
        startTime,
        nextToken,
      })
    );
    for (const event of response.events ?? []) {
      if (event.message && predicate(event.message)) {
        count += 1;
      }
    }
    nextToken = response.nextToken;
  } while (nextToken);

  return count;
}

export async function findLogLine(
  logGroupName: string,
  startTime: number,
  predicate: (message: string) => boolean,
  client: CloudWatchLogsClient
): Promise<FilteredLogEvent | undefined> {
  let nextToken: string | undefined;

  do {
    const response = await client.send(
      new FilterLogEventsCommand({
        logGroupName,
        startTime,
        nextToken,
      })
    );
    for (const event of response.events ?? []) {
      if (event.message && predicate(event.message)) {
        return event;
      }
    }
    nextToken = response.nextToken;
  } while (nextToken);

  return undefined;
}
