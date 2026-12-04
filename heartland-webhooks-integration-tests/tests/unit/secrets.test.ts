import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { withBrokenSecret } from '../../src/secrets';

/**
 * The one property that matters: the original value comes back, even when
 * `run` throws. Exercised against a fake client — just enough of
 * `SecretsManagerClient.send` to drive the logic — so this is a unit test,
 * not an integration test; no real secret is ever touched here.
 */
function fakeSecretsClient(initialValue: string) {
  let current = initialValue;
  const puts: string[] = [];

  const send = jest.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    if (command.constructor.name === 'GetSecretValueCommand') {
      return { SecretString: current };
    }
    if (command.constructor.name === 'PutSecretValueCommand') {
      current = command.input.SecretString as string;
      puts.push(current);
      return {};
    }
    throw new Error(`fakeSecretsClient: unexpected command ${command.constructor.name}`);
  });

  return {
    client: { send } as unknown as SecretsManagerClient,
    puts,
    currentValue: () => current,
  };
}

describe('withBrokenSecret', () => {
  it('restores the original value after run succeeds', async () => {
    const { client, puts, currentValue } = fakeSecretsClient('the-real-token');

    const result = await withBrokenSecret('arn:secret', client, async () => {
      // While run() executes, the secret should already be broken.
      expect(currentValue()).not.toBe('the-real-token');
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(currentValue()).toBe('the-real-token');
    expect(puts).toHaveLength(2); // broken, then restored
  });

  it('restores the original value even when run throws', async () => {
    const { client, currentValue } = fakeSecretsClient('the-real-token');

    await expect(
      withBrokenSecret('arn:secret', client, async () => {
        throw new Error('the receiver call failed, as intended');
      })
    ).rejects.toThrow('the receiver call failed, as intended');

    expect(currentValue()).toBe('the-real-token');
  });

  it('refuses a binary secret rather than silently skipping the restore guarantee', async () => {
    const client = {
      send: jest.fn().mockResolvedValue({ SecretString: undefined }),
    } as unknown as SecretsManagerClient;

    await expect(
      withBrokenSecret('arn:secret', client, async () => 'unreachable')
    ).rejects.toThrow(/no SecretString/);
  });
});
