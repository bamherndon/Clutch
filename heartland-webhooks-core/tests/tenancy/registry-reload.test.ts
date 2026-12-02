import { HeartlandApiClient } from '../../src/clients/heartland-api-client';
import { HttpError } from '../../src/clients/http';
import {
  CredentialRefusedError,
  TenantRegistry,
} from '../../src/tenancy/registry';
import { TenantConfig } from '../../src/tenancy/tenant';

/**
 * The token-rotation path (ADR-0008): a warm process memoizes a token, so a
 * 401 is the only signal that it has gone stale.
 */

const ok = { results: [], total: 0 };

function tenant(
  tenantId: string,
  getToken: () => Promise<string>
): TenantConfig {
  return {
    tenantId,
    baseUrl: `https://${tenantId}.retail.heartland.us`,
    getToken,
  };
}

/**
 * A client that records its calls and can be configured to refuse them, so a
 * test can tell which token a call actually went out with.
 */
class RecordingClient {
  readonly calls: string[] = [];

  constructor(
    readonly token: string,
    private readonly failWith?: unknown
  ) {}

  async getTicketLines(ticketId: number): Promise<unknown> {
    return this.record(`getTicketLines(${ticketId})`);
  }

  async updateInventoryItem(itemId: number): Promise<unknown> {
    return this.record(`updateInventoryItem(${itemId})`);
  }

  private async record(call: string): Promise<unknown> {
    this.calls.push(call);
    if (this.failWith) {
      throw this.failWith;
    }
    return ok;
  }
}

const unauthorized = (): HttpError =>
  new HttpError(401, '{"error":"unauthorized"}', 'Heartland API');

const asClient = (client: RecordingClient): HeartlandApiClient =>
  client as unknown as HeartlandApiClient;

/**
 * A registry handing out `tokens` in order, whose clients refuse every call
 * made with a token `refuse` rejects — which is what a rotation looks like
 * from inside a process still holding the old secret.
 */
function rotatingRegistry(
  tokens: string[],
  refuse: (token: string) => boolean
): {
  registry: TenantRegistry;
  clients: RecordingClient[];
  getToken: jest.Mock<Promise<string>, []>;
} {
  const clients: RecordingClient[] = [];
  let loaded = 0;
  const getToken = jest.fn<Promise<string>, []>(async () => {
    const token = tokens[Math.min(loaded, tokens.length - 1)];
    loaded += 1;
    return token;
  });

  const registry = new TenantRegistry([tenant('a', getToken)], {
    clientFactory: (_baseUrl, token) => {
      const client = new RecordingClient(
        token,
        refuse(token) ? unauthorized() : undefined
      );
      clients.push(client);
      return asClient(client);
    },
  });

  return { registry, clients, getToken };
}

describe('TenantRegistry.invalidate', () => {
  it('drops the memoized context so the next request re-loads the token', async () => {
    const getToken = jest.fn(async () => 'token');
    const registry = new TenantRegistry([tenant('a', getToken)], {
      clientFactory: () => asClient(new RecordingClient('token')),
    });

    await registry.context('a');
    registry.invalidate('a');
    await registry.context('a');

    expect(getToken).toHaveBeenCalledTimes(2);
  });

  // A caller invalidating after an auth failure should not have to handle a
  // second error for a tenant that was never cached.
  it('ignores an unknown tenant id', () => {
    const registry = new TenantRegistry([tenant('a', async () => 't')], {
      clientFactory: () => asClient(new RecordingClient('t')),
    });
    expect(() => registry.invalidate('nope')).not.toThrow();
  });
});

describe('TenantRegistry — reload on 401', () => {
  it('reloads the token and retries the call once', async () => {
    const { registry, clients, getToken } = rotatingRegistry(
      ['stale', 'rotated'],
      (token) => token === 'stale'
    );

    const { heartland } = await registry.context('a');
    await expect(heartland.getTicketLines(7)).resolves.toEqual(ok);

    expect(getToken).toHaveBeenCalledTimes(2);
    expect(clients.map((client) => client.token)).toEqual([
      'stale',
      'rotated',
    ]);
    expect(clients[1].calls).toEqual(['getTicketLines(7)']);
  });

  // Rotation should cost one failed call per warm process, not one per call
  // from then on.
  it('memoizes the reloaded context for later requests', async () => {
    const { registry, clients, getToken } = rotatingRegistry(
      ['stale', 'rotated'],
      (token) => token === 'stale'
    );

    const first = await registry.context('a');
    await first.heartland.getTicketLines(1);

    const second = await registry.context('a');
    await second.heartland.getTicketLines(2);

    expect(getToken).toHaveBeenCalledTimes(2);
    expect(clients).toHaveLength(2);
    expect(clients[1].calls).toEqual([
      'getTicketLines(1)',
      'getTicketLines(2)',
    ]);
  });

  // A 401 means Heartland rejected the request before applying it, so this is
  // safe in a way the general write retry of ADR-0007 is not.
  it('retries a write as well as a read', async () => {
    const { registry, clients } = rotatingRegistry(
      ['stale', 'rotated'],
      (token) => token === 'stale'
    );

    const { heartland } = await registry.context('a');
    await expect(heartland.updateInventoryItem(4, {})).resolves.toEqual(ok);
    expect(clients[1].calls).toEqual(['updateInventoryItem(4)']);
  });

  it('reports a credential refused after a reload, and does not loop', async () => {
    const { registry, clients, getToken } = rotatingRegistry(
      ['wrong'],
      () => true
    );

    const { heartland } = await registry.context('a');
    const err = (await heartland
      .getTicketLines(7)
      .catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(CredentialRefusedError);
    expect(err.message).toContain('after a token reload');
    expect(err.message).toContain('getTicketLines()');
    expect(err.message).toContain('HTTP 401 from Heartland API');
    // Exactly two attempts and two token loads: the reload is tracked per
    // call, so a persistently wrong secret cannot spin.
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(clients).toHaveLength(2);
    expect(clients[1].calls).toEqual(['getTicketLines(7)']);
  });

  it.each([500, 404, 429])(
    'does not reload on an HTTP %s, which says nothing about the credential',
    async (status) => {
      const getToken = jest.fn(async () => 'token');
      const client = new RecordingClient(
        'token',
        new HttpError(status, 'boom', 'Heartland API')
      );
      const registry = new TenantRegistry([tenant('a', getToken)], {
        clientFactory: () => asClient(client),
      });

      const { heartland } = await registry.context('a');
      await expect(heartland.getTicketLines(7)).rejects.toThrow(
        `HTTP ${status}`
      );
      expect(getToken).toHaveBeenCalledTimes(1);
      expect(client.calls).toEqual(['getTicketLines(7)']);
    }
  );

  it('propagates a non-auth failure from the retried call', async () => {
    const clients: RecordingClient[] = [];
    const registry = new TenantRegistry([tenant('a', async () => 'token')], {
      clientFactory: (_baseUrl, token) => {
        const client = new RecordingClient(
          token,
          clients.length === 0
            ? unauthorized()
            : new HttpError(503, 'unavailable', 'Heartland API')
        );
        clients.push(client);
        return asClient(client);
      },
    });

    const { heartland } = await registry.context('a');
    await expect(heartland.getTicketLines(7)).rejects.toThrow('HTTP 503');
    expect(clients).toHaveLength(2);
  });

  // The wrapper is a Proxy. If it answered `then`, `await`ing the context
  // would try to resolve the client instead of yielding it.
  it('leaves the wrapped client non-thenable', async () => {
    const registry = new TenantRegistry([tenant('a', async () => 't')], {
      clientFactory: () => asClient(new RecordingClient('t')),
    });
    const { heartland } = await registry.context('a');

    expect((heartland as unknown as { then?: unknown }).then).toBeUndefined();
    await expect(Promise.resolve(heartland)).resolves.toBe(heartland);
  });

  it('passes non-method properties through to the client', async () => {
    const registry = new TenantRegistry([tenant('a', async () => 'tok')], {
      clientFactory: (_baseUrl, token) => asClient(new RecordingClient(token)),
    });

    const { heartland } = await registry.context('a');
    expect((heartland as unknown as RecordingClient).token).toBe('tok');
  });
});
