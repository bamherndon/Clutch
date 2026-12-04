import { PollTimeoutError, pollUntil, waitThenAssertAbsent } from '../../src/polling';

/**
 * A fake clock + fake sleep so these run in milliseconds of real wall time
 * while exercising the same timeout math `pollUntil` would do with real
 * timers.
 */
function fakeClock(startMs = 0) {
  let now = startMs;
  const sleep = async (ms: number) => {
    now += ms;
  };
  return { now: () => now, sleep };
}

describe('pollUntil', () => {
  it('returns as soon as check stops returning undefined', async () => {
    let calls = 0;
    const { now, sleep } = fakeClock();

    const result = await pollUntil(
      async () => {
        calls += 1;
        return calls >= 3 ? 'found-it' : undefined;
      },
      { description: 'three calls', now, sleep, intervalMs: 1_000, timeoutMs: 60_000 }
    );

    expect(result).toBe('found-it');
    expect(calls).toBe(3);
  });

  it('throws PollTimeoutError naming the thing it was waiting for, after the deadline', async () => {
    const { now, sleep } = fakeClock();

    await expect(
      pollUntil(async () => undefined, {
        description: 'a message with recordId 42',
        now,
        sleep,
        intervalMs: 1_000,
        timeoutMs: 5_000,
      })
    ).rejects.toThrow(PollTimeoutError);

    await expect(
      pollUntil(async () => undefined, {
        description: 'a message with recordId 42',
        now,
        sleep,
        intervalMs: 1_000,
        timeoutMs: 5_000,
      })
    ).rejects.toThrow(/a message with recordId 42/);
  });

  it('includes the last thrown error in the timeout message', async () => {
    const { now, sleep } = fakeClock();

    await expect(
      pollUntil(
        async () => {
          throw new Error('AWS said no');
        },
        { description: 'anything', now, sleep, intervalMs: 1_000, timeoutMs: 2_000 }
      )
    ).rejects.toThrow(/AWS said no/);
  });

  it('does not treat a thrown error on one attempt as fatal if a later attempt succeeds', async () => {
    let calls = 0;
    const { now, sleep } = fakeClock();

    const result = await pollUntil(
      async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('transient');
        }
        return 'ok';
      },
      { description: 'eventually ok', now, sleep, intervalMs: 1_000, timeoutMs: 10_000 }
    );

    expect(result).toBe('ok');
  });
});

describe('waitThenAssertAbsent', () => {
  it('passes when check finds nothing after the settle period', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    await expect(
      waitThenAssertAbsent(async () => undefined, {
        description: 'the core DLQ',
        sleep,
        settleMs: 123,
      })
    ).resolves.toBeUndefined();
    expect(sleep).toHaveBeenCalledWith(123);
  });

  it('fails, naming what was found, when check finds something', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    await expect(
      waitThenAssertAbsent(async () => ({ messageId: 'abc' }), {
        description: 'the core DLQ',
        sleep,
      })
    ).rejects.toThrow(/the core DLQ/);
  });
});
