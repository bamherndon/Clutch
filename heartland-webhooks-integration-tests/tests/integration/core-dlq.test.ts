/**
 * Test 5 of 7, deferred.
 *
 * "Core DLQ holds a replayable trigger when the fetch fails." The task
 * names a deliberately bad shadow credential as the cheapest lever for
 * provoking this honestly — a real trigger whose Heartland fetch fails for
 * a reason that is *our* fault, not a 404.
 *
 * Why this is not implemented yet, rather than merely slow to implement:
 *
 * 1. **No known secret to break.** #45 (shadow environment) is still in
 *    flight and has not settled where the shadow tenant's Heartland token
 *    lives — a Secrets Manager secret, SSM parameter, or something else —
 *    or exposed its name/ARN as a stack output. Breaking "a deliberately
 *    bad shadow credential" requires knowing what to mutate.
 * 2. **It has to be restored even if the test crashes.** A credential left
 *    broken by a failed test run breaks every other integration test and,
 *    worse, the real shadow deployment, until a human notices. That needs a
 *    `try/finally` around a real secret mutation, which is worth writing
 *    once the target exists rather than against a guess.
 *
 * What unblocks this: #45 adding a stack output naming the shadow tenant's
 * credential storage (e.g. `ShadowHeartlandSecretArn`). Once that exists,
 * this test:
 *   1. reads and saves the current secret value,
 *   2. overwrites it with garbage,
 *   3. POSTs a trigger for a real record id,
 *   4. polls the core DLQ for a `ParkedTrigger` naming that record,
 *   5. restores the original value in a `finally`, unconditionally.
 *
 * The plumbing this needs already exists in this package — `pollUntil` for
 * step 4, `findMessage` against `coreDeadLetterQueueUrl` — so landing the
 * secret discovery is the only remaining piece.
 */
describe('core DLQ holds a replayable trigger when the fetch fails', () => {
  it.skip('deferred: needs #45 to expose the shadow Heartland credential as a stack output', () => {
    // Intentionally empty. See the file comment for exactly what unblocks
    // this and what it will do once it is written.
  });
});
