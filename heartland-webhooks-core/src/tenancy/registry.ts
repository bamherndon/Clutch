import {
  DefaultHeartlandApiClient,
  HeartlandApiClient,
} from '../clients/heartland-api-client';
import { isUnauthorized } from '../clients/http';
import { Logger, NoopLogger } from '../logging/logger';
import {
  TenantConfig,
  TenantContext,
  TenantId,
  UnknownTenantError,
} from './tenant';

/**
 * Lets tests and non-AWS callers supply their own client instead of the
 * built-in HTTP one.
 */
export type HeartlandClientFactory = (
  baseUrl: string,
  token: string,
  logger: Logger
) => HeartlandApiClient;

const defaultClientFactory: HeartlandClientFactory = (
  baseUrl,
  token,
  logger
) => new DefaultHeartlandApiClient(baseUrl, token, logger);

export interface TenantRegistryOptions {
  logger?: Logger;
  clientFactory?: HeartlandClientFactory;
}

/**
 * Holds every tenant a deployment serves and builds their per-tenant context
 * on demand.
 *
 * Contexts are memoized per tenant for the process lifetime, so a warm Lambda
 * loads each tenant's token exactly once no matter how many tenants it serves.
 * A failed token load is not cached, so a transient Secrets Manager error does
 * not poison the tenant until the next cold start.
 *
 * Memoizing a token for the life of a process means a rotated token would
 * otherwise go unnoticed until the next cold start, so the client handed to a
 * handler is wrapped: a 401 invalidates the context and retries the call once
 * with a freshly loaded token (ADR-0008).
 */
export class TenantRegistry {
  private readonly tenants = new Map<TenantId, TenantConfig>();
  private readonly contexts = new Map<TenantId, Promise<TenantContext>>();
  private readonly logger: Logger;
  private readonly clientFactory: HeartlandClientFactory;

  constructor(tenants: TenantConfig[], options: TenantRegistryOptions = {}) {
    this.logger = options.logger ?? new NoopLogger();
    this.clientFactory = options.clientFactory ?? defaultClientFactory;

    for (const tenant of tenants) {
      if (this.tenants.has(tenant.tenantId)) {
        throw new Error(`Duplicate tenantId "${tenant.tenantId}"`);
      }
      this.tenants.set(tenant.tenantId, tenant);
    }
  }

  get tenantIds(): TenantId[] {
    return Array.from(this.tenants.keys());
  }

  get size(): number {
    return this.tenants.size;
  }

  has(tenantId: TenantId): boolean {
    return this.tenants.has(tenantId);
  }

  /**
   * The only tenant's id, when exactly one is registered.
   *
   * Single-tenant deployments use this to skip tenant resolution entirely.
   */
  get soleTenantId(): TenantId | undefined {
    return this.tenants.size === 1 ? this.tenantIds[0] : undefined;
  }

  /**
   * Build (or return the cached) context for a tenant.
   *
   * @throws UnknownTenantError when `tenantId` is not registered.
   */
  context(tenantId: TenantId | undefined): Promise<TenantContext> {
    const tenant = tenantId ? this.tenants.get(tenantId) : undefined;
    if (!tenant) {
      return Promise.reject(
        new UnknownTenantError(tenantId, this.tenantIds)
      );
    }

    const cached = this.contexts.get(tenant.tenantId);
    if (cached) {
      return cached;
    }

    const logger = this.logger.child(tenant.tenantId);
    const pending = this.buildContext(tenant, logger).catch(
      (err: unknown) => {
        // Do not cache failures: retry on the next invocation.
        this.contexts.delete(tenant.tenantId);
        throw err;
      }
    );

    this.contexts.set(tenant.tenantId, pending);
    return pending;
  }

  /**
   * Drop a tenant's memoized context so the next request re-loads its token.
   *
   * The invalidation signal is a 401 from Heartland, not a TTL: a TTL would
   * guess a rotation interval and still serve the stale token until it expired,
   * and `getToken` returns a bare string with no expiry to schedule from
   * (ADR-0008). Unknown tenant ids are ignored — there is nothing cached to
   * drop, and a caller recovering from an auth failure should not have to
   * handle a second error.
   *
   * This is the only entry point for invalidation. A handler never sees the
   * credential, so it has no business clearing it.
   */
  invalidate(tenantId: TenantId): void {
    this.contexts.delete(tenantId);
  }

  private async buildContext(
    tenant: TenantConfig,
    logger: Logger
  ): Promise<TenantContext> {
    // Note the client is assigned, never awaited: `unavailableClient` is a
    // Proxy, and awaiting a Proxy would consult it for `then`.
    const heartland = tenant.getToken
      ? reloadOnUnauthorized(
          this.clientFactory(
            tenant.baseUrl,
            await this.loadToken(tenant),
            logger
          ),
          {
            tenantId: tenant.tenantId,
            logger,
            reload: () => this.reloadClient(tenant.tenantId),
          }
        )
      : // A tenant with no token cannot have one refused, so this stand-in is
        // left unwrapped.
        unavailableClient(tenant.tenantId);

    return {
      tenantId: tenant.tenantId,
      baseUrl: tenant.baseUrl,
      heartland,
      logger,
    };
  }

  /**
   * Rebuild a tenant's client against a freshly loaded token.
   *
   * Goes back through `context()` so the new token is memoized for the rest of
   * the process rather than loaded again by the next request — rotation should
   * cost one failed call per warm process, not one per call afterwards. The raw
   * client is returned unwrapped so the retry cannot reload a second time; that
   * is what bounds the reload to once per call rather than per process, so a
   * persistently wrong secret cannot loop.
   */
  private async reloadClient(tenantId: TenantId): Promise<HeartlandApiClient> {
    this.invalidate(tenantId);
    const fresh = await this.context(tenantId);
    return unwrap(fresh.heartland);
  }

  private async loadToken(tenant: TenantConfig): Promise<string> {
    const token = await tenant.getToken?.();
    if (!token) {
      throw new Error(
        `Tenant "${tenant.tenantId}" resolved an empty Heartland token`
      );
    }
    return token;
  }
}

/**
 * Raised when Heartland refuses a credential that was just reloaded.
 *
 * Distinguishing this from an ordinary 401 is the whole point: one says a token
 * rotated and self-healed, the other says the configured secret is wrong and no
 * amount of reloading will fix it.
 */
export class CredentialRefusedError extends Error {
  constructor(
    readonly tenantId: TenantId,
    readonly method: string,
    readonly refusedWith: unknown
  ) {
    super(
      `Tenant "${tenantId}" had its credential refused by Heartland after a ` +
        `token reload, calling ${method}(): ` +
        `${refusedWith instanceof Error ? refusedWith.message : String(refusedWith)}. ` +
        `The configured secret is wrong, not merely stale.`
    );
    this.name = 'CredentialRefusedError';
  }
}

interface ReloadOnUnauthorized {
  tenantId: TenantId;
  logger: Logger;
  /** Returns an unwrapped client built from a freshly loaded token. */
  reload: () => Promise<HeartlandApiClient>;
}

/** Lets a reload hand back the underlying client instead of another wrapper. */
const RAW_CLIENT = Symbol('rawHeartlandClient');

function unwrap(client: HeartlandApiClient): HeartlandApiClient {
  return (
    (client as unknown as Record<symbol, HeartlandApiClient | undefined>)[
      RAW_CLIENT
    ] ?? client
  );
}

/**
 * Wrap a client so a refused credential is reloaded and the call retried once.
 *
 * A Proxy rather than a hand-written delegate for each method: the registry
 * must not grow a line per `HeartlandApiClient` method, or adding a method to
 * the interface would silently leave it unprotected.
 *
 * A write that 401s is retried too, which is safe in a way the general write
 * retry of ADR-0007 is not: a 401 means Heartland rejected the request before
 * applying it.
 */
function reloadOnUnauthorized(
  client: HeartlandApiClient,
  options: ReloadOnUnauthorized
): HeartlandApiClient {
  return new Proxy(client, {
    get(target, property) {
      if (property === RAW_CLIENT) {
        return target;
      }

      // Read from the target rather than the proxy so non-method properties —
      // including the absent `then` that keeps this object non-thenable — pass
      // through exactly as the underlying client reports them.
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== 'function' || typeof property !== 'string') {
        return value;
      }

      return (...args: unknown[]): Promise<unknown> =>
        callWithReload(
          target,
          value as (...args: unknown[]) => Promise<unknown>,
          property,
          args,
          options
        );
    },
  });
}

async function callWithReload(
  client: HeartlandApiClient,
  method: (...args: unknown[]) => Promise<unknown>,
  name: string,
  args: unknown[],
  options: ReloadOnUnauthorized
): Promise<unknown> {
  try {
    return await method.apply(client, args);
  } catch (err) {
    // Only an auth failure is a statement about the credential. A 500 or a
    // timeout says nothing about it, and reloading a secret on every blip
    // would add load and noise for no reason.
    if (!isUnauthorized(err)) {
      throw err;
    }

    options.logger.warn(
      `Heartland refused the credential for tenant "${options.tenantId}" ` +
        `on ${name}(); reloading the token and retrying once`,
      { reason: err instanceof Error ? err.message : String(err) }
    );

    // Two concurrent calls that both 401 may both reload, costing an extra
    // token load. Cheap, and preferable to serializing every call behind a
    // lock for a case that happens once per rotation.
    const fresh = await options.reload();
    try {
      return await (
        Reflect.get(fresh, name) as (...args: unknown[]) => Promise<unknown>
      ).apply(fresh, args);
    } catch (retryErr) {
      if (isUnauthorized(retryErr)) {
        throw new CredentialRefusedError(options.tenantId, name, retryErr);
      }
      throw retryErr;
    }
  }
}

/**
 * Properties a Proxy must not answer, or it becomes indistinguishable from a
 * promise and `await` will try to resolve it.
 */
const THENABLE_PROPERTIES = new Set(['then', 'catch', 'finally']);

/**
 * Stand-in for a tenant configured without `getToken`.
 *
 * Calling Heartland is optional, but failing silently is not: every method
 * rejects naming the tenant and the method, so the misconfiguration is obvious
 * from one log line rather than surfacing later as a confusing auth error.
 */
function unavailableClient(tenantId: TenantId): HeartlandApiClient {
  return new Proxy({} as HeartlandApiClient, {
    get(_target, property) {
      // Stay non-thenable and non-exotic so this object cannot be mistaken for
      // a promise and survives inspection by loggers and test matchers.
      if (
        typeof property !== 'string' ||
        THENABLE_PROPERTIES.has(property)
      ) {
        return undefined;
      }

      return () =>
        Promise.reject(
          new Error(
            `Tenant "${tenantId}" has no getToken configured, so ` +
              `${property}() cannot call the Heartland API`
          )
        );
    },
  });
}
