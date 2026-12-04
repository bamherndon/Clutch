import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

/**
 * Break a secret's value for the duration of `run`, then restore it —
 * unconditionally, even if `run` throws.
 *
 * Built for test 5 (core DLQ via a bad credential), the deliberately
 * deferred one: the task names "a deliberately bad shadow credential" as
 * the cheapest lever for provoking a fetch failure honestly, and breaking a
 * credential that is never restored on a crashed test run would break the
 * real shadow deployment until a human noticed. The `finally` is the whole
 * point of this function existing rather than two inline SDK calls at the
 * test's call site.
 *
 * Not yet exercised against a real receiver: see
 * `tests/integration/core-dlq.test.ts` for why this is built but still
 * `it.skip`.
 */
export async function withBrokenSecret<T>(
  secretArn: string,
  client: SecretsManagerClient,
  run: () => Promise<T>
): Promise<T> {
  const original = await client.send(
    new GetSecretValueCommand({ SecretId: secretArn })
  );
  if (original.SecretString === undefined) {
    throw new Error(
      `Secret ${secretArn} has no SecretString to save and restore (binary ` +
        'secrets are not supported by this helper).'
    );
  }

  await client.send(
    new PutSecretValueCommand({
      SecretId: secretArn,
      SecretString: JSON.stringify({
        _note: 'Deliberately broken by heartland-webhooks-integration-tests (test 5).',
        token: 'deliberately-invalid-for-core-dlq-test',
      }),
    })
  );

  try {
    return await run();
  } finally {
    await client.send(
      new PutSecretValueCommand({
        SecretId: secretArn,
        SecretString: original.SecretString,
      })
    );
  }
}
