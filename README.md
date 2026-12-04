# Clutch

Multi-tenant operational automation for Heartland Retail.

Clutch separates the **transport** of Heartland webhooks from the **business logic** that
reacts to them. Transport is a reusable package; business logic is a multi-tenant handler
that the calling module injects at Lambda initialization.

## Why this exists

Clutch is the successor to [`OperationalHooks`](../OperationalHooks), where two problems had
become structural:

1. **Webhook plumbing was fused to business logic.** Each handler re-implemented envelope
   logging, JSON parsing, secret loading, and error handling inline, interleaved with the
   checks it actually cared about. None of it could be reused or tested independently.
2. **One Heartland instance was assumed.** Base URL, API token, and GroupMe bot id were
   read from `process.env` deep inside handlers and strategies, so a single deployment
   could only ever serve one store.

A third followed from the second: because configuration was ambient, a handler could not be
written once and reused across stores. Clutch makes handlers multi-tenant by construction —
tenancy arrives as an argument, so there is nowhere for per-store state to hide.

Clutch fixes both: `heartland-webhooks-core` owns the transport and knows nothing about any
particular store, and every tenant-varying value arrives through a `TenantContext` instead
of the environment.

## Packages

| Package | Purpose |
|---|---|
| [`heartland-webhooks-core`](./heartland-webhooks-core) | Reusable, tenant-agnostic webhook receiving, parsing, tenant routing, and the Heartland REST client |
| [`heartland-webhooks-dispatcher`](./heartland-webhooks-dispatcher) | The queue consumer: reads the records the receiver enqueued, attributes each to its tenant, and invokes the handler. Its own Lambda, so its own timeout |
| [`heartland-webhooks-infrastructure`](./heartland-webhooks-infrastructure) | CDK constructs for the deployed pipeline — work queue, both DLQs, receiver throttling, alarms — plus the SQS-backed `EventPublisher` and tenant-safe webhook URL construction |
| [`heartland-webhooks-logging-handler`](./heartland-webhooks-logging-handler) | Permanent diagnostic `TransactionHandler` / `ItemHandler` pair, deployed in live, that logs a record's shape — field names plus an allowlist of safe scalar values — and never the record itself |
| [`heartland-webhooks-integration-tests`](./heartland-webhooks-integration-tests) | Tests that run against the deployed **shadow** environment instead of a mock — the first tests in this repo that can fail for a reason the unit tests cannot see. Never part of `npm run build`; see its README |
| [`design`](./design) | Top-level design record: the BAM ecosystem, module boundaries, invariants, roadmap, and system-wide ADRs. Prose only — nothing to build. Each module documents itself in its own `design/` folder |

## Architecture

```
Heartland (tenant A) ─┐
Heartland (tenant B) ─┼─▶ Lambda Function URL
Heartland (tenant C) ─┘           │
                                  ▼
            ┌───────────────────────────────────────────┐
            │ heartland-webhooks-core — the receiver     │
            │                                           │
            │  1. log envelope                          │
            │  2. resolve tenant   (TenantResolver)     │
            │  3. parse trigger    (→ record id only)   │
            │  4. build context    (TenantRegistry)     │
            │  5. fetch the record (authoritative GET)  │
            │  6. enqueue + answer (no handler invoked) │
            └───────────────────┬───────────────────────┘
                                │ QueueMessage (record + TenantContext)
                                ▼
                        work queue + both DLQs
                                │
                                ▼
            ┌───────────────────────────────────────────┐
            │ heartland-webhooks-dispatcher              │
            │  own Lambda, own timeout                   │
            │  runs supports(), invokes the handler      │
            └───────────────────┬───────────────────────┘
                                ▼
                 one multi-tenant TransactionHandler
                      / ItemHandler — business logic
                   (inventory checks, image sourcing,
                    GroupMe alerts, …)
```

A single deployment serves many tenants, and **a single handler instance serves them all**.
Core resolves which Heartland instance a request came from and hands the handler that
tenant's `TenantContext` — identity, base URL, logger, and an authenticated
`HeartlandApiClient`. The handler stays stateless with respect to tenancy; nothing about a
store is baked into it at construction.

Tokens load lazily on a tenant's first request and are memoized per process, so a
deployment with fifty tenants does not fetch fifty secrets at cold start — only the tenants
that actually receive traffic. Credentials exist purely so core can build that client;
handlers never see a token, and a tenant whose handler never calls Heartland back needs no
credentials at all.

## Development

Node.js v20. The repo uses npm workspaces, so install once at the root:

```bash
npm install          # installs all workspaces
```

**Don't run `npm run build` (or the full root `npm test`) locally.** CI runs `npm ci &&
npm run build` on every pull request and push to `main`
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) and is the real gate; duplicating
it on a developer machine is build *concurrency*, which has repeatedly exhausted this
project's development machine's limited RAM. Instead, every package exposes the same
queued script name, `npm run test:queued -w <package>`, which runs that package's tests
behind an exclusive, repo-wide lock so overlapping agents queue instead of competing for
memory — see [CLAUDE.md](CLAUDE.md#commands) for the full convention and
[ADR-0010](design/adr/0010-serialized-test-runs.md) for why it exists. The root has an
equivalent, `npm run ci:queued`, for "run what CI runs" locally under the same lock.

Per package, once you don't need the queue:

```bash
cd heartland-webhooks-core
npm run build        # lint + test + tsc
npm test             # jest with coverage
npx jest tests/lambda/create-transaction-lambda.test.ts   # single file
```

CI runs `npm ci && npm run build` on Node 20 for every pull request and every push to
`main` ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)); that is the command
`npm run ci:queued` mirrors locally, under the lock, and it is the real gate.

A second, separate CI job, `Design interfaces`, runs on pull requests only and checks every
package's `src/index.ts` exports against its design record's interface section in both
directions — see [CLAUDE.md](CLAUDE.md#design-interface-sections) for the marker, the
authoring convention, and which packages are enforced versus still warning. It needs no
install or build and runs `node scripts/check-design-interfaces.js` directly.

## Status

The async rework ([ADR-0006](./design/adr/0006-webhook-is-a-trigger-api-is-truth.md),
[ADR-0007](./design/adr/0007-asynchronous-processing-with-dlqs.md)) is **code complete and
unverified against a real Heartland instance**. The receiver validates a trigger by
reading the authoritative record and enqueues it; the dispatcher consumes the queue and
runs the handler; the infrastructure package describes the queue, both DLQs, throttling and
alarms.

**Nothing is deployed.** `cdk synth` and assertion tests are the whole verification story
for the infrastructure, neither Lambda entry point is wired to a real function, and no
request has ever been made to Heartland's `GET /api/sales/tickets/{id}` — the endpoint the
receiver depends on for transactions is documented but its response has not been seen.

Still to come:

- A tenant package carrying the Bricks & Minifigs Herndon business logic, ported from
  `OperationalHooks` (transaction strategies, item image sourcing, GroupMe/BrickLink/Toyhouse
  clients).
- The scheduled jobs (`undersold-items`, `receive-open-orders`), which are not webhooks and
  need a separate scheduled-task seam.
- Deployment: wiring the two entry points, registering webhooks, and the operational
  runbook for draining the DLQs.

`OperationalHooks` remains the deployed system and is untouched.

## External APIs

- Heartland Retail: https://dev.retail.heartland.us/
- BrickLink: https://www.bricklink.com/v3/api.page
- GroupMe: https://dev.groupme.com/docs/v3
