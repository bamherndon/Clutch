/**
 * Polling with a timeout and a failure message that names what never
 * arrived.
 *
 * Everything after the receiver answers `accepted` is eventually consistent
 * (the queue, the dispatcher, CloudWatch Logs ingestion all take an unknown
 * amount of time), so every integration test that waits for an effect goes
 * through this one function. A flaky integration suite gets ignored, and an
 * ignored suite is worse than none — so a timeout here is a hard failure
 * with a specific name, never a silent pass and never a hang.
 */

export class PollTimeoutError extends Error {
  constructor(description: string, timeoutMs: number, lastReason?: string) {
    super(
      `Timed out after ${timeoutMs}ms waiting for: ${description}` +
        (lastReason ? `. Last attempt: ${lastReason}` : '')
    );
    this.name = 'PollTimeoutError';
  }
}

export interface PollOptions {
  /** What is being waited for, in plain language — the thing that names
   * itself in a `PollTimeoutError`. Required: a timeout with no description
   * is a debugging session, not a test failure. */
  description: string;
  /** Total time to keep trying. Default 30s. */
  timeoutMs?: number;
  /** Time between attempts. Default 2s. */
  intervalMs?: number;
  /** Injected clock/sleep, so the timeout behaviour itself is unit-testable
   * without a real 30-second wait. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Call `check` until it returns a defined value, or give up.
 *
 * `check` returns `undefined` for "not yet" and may optionally throw — a
 * thrown error is treated the same as "not yet" with that error's message as
 * the last-seen reason, so a transient AWS error (a throttle, a brief
 * network blip) does not fail the whole poll on its own. The final timeout
 * still surfaces it.
 */
export async function pollUntil<T>(
  check: () => Promise<T | undefined>,
  options: PollOptions
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  const deadline = now() + timeoutMs;
  let lastReason: string | undefined;

  for (;;) {
    try {
      const result = await check();
      if (result !== undefined) {
        return result;
      }
    } catch (err) {
      lastReason = `check threw: ${String(err)}`;
    }

    if (now() >= deadline) {
      throw new PollTimeoutError(options.description, timeoutMs, lastReason);
    }

    await sleep(Math.min(intervalMs, Math.max(deadline - now(), 0)));
  }
}

/**
 * The opposite shape: assert something has *not* happened by a fixed point
 * in time.
 *
 * There is no way to "poll for absence" the way `pollUntil` polls for
 * presence — absence never becomes true, it just stays true until the
 * deadline, so this is a single wait-then-check rather than a loop. Used for
 * "nothing landed in the core DLQ" (tests 2 and 3): a fixed settle period is
 * an honest trade-off, named here, rather than a theoretically-correct
 * negative poll that cannot exist.
 */
export async function waitThenAssertAbsent<T>(
  check: () => Promise<T | undefined>,
  options: Pick<PollOptions, 'description' | 'sleep'> & { settleMs?: number }
): Promise<void> {
  const settleMs = options.settleMs ?? 10_000;
  const sleep = options.sleep ?? defaultSleep;

  await sleep(settleMs);
  const found = await check();
  if (found !== undefined) {
    throw new Error(
      `Expected nothing for "${options.description}" after a ${settleMs}ms ` +
        `settle period, but found: ${JSON.stringify(found)}`
    );
  }
}
