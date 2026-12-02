# CLAUDE.md

Guidance for Claude Code (claude.ai/code) when working in this repository.

## Documentation upkeep

Before committing and pushing, update `CLAUDE.md`, the root `README.md`, and the affected
package's `README.md` to reflect any change — new packages, changed public API, new
handler interfaces, new environment variables, updated architecture. These files should
always describe the current state of the codebase.

## Prerequisites

- Node.js v20

## Commands

npm workspaces; install once at the root.

```bash
npm install          # all workspaces
npm run build        # lint + test + tsc, every package
npm test             # tests only
npm run lint         # lint only
```

Per package:

```bash
cd heartland-webhooks-core
npm run build
npm test
npx jest tests/lambda/create-transaction-lambda.test.ts   # single file
```

## CI

`.github/workflows/ci.yml` runs `npm ci && npm run build` on Node 20 for every pull
request and every push to `main`. Because the root `build` fans out with
`--workspaces --if-present`, a new package is covered as soon as it declares a `build`
script — no workflow edit needed.

`npm run build` is the same command CI runs, so a green local build means a green CI run.
Run it before pushing. Note CI uses `npm ci`, which fails if `package-lock.json` is out of
sync with a `package.json`; commit the lockfile alongside any dependency change.

## Architecture

Clutch separates webhook **transport** from tenant **business logic**.

`heartland-webhooks-core` owns the transport and must stay tenant-agnostic. It contains no
business logic and no knowledge of any particular store. Business logic arrives as a
`TransactionHandler` / `ItemHandler` that the calling module constructs and injects at
Lambda initialization.

`heartland-webhooks-dispatcher` is the other half of that transport: core's receiver puts a
validated record on a queue, and the dispatcher reads it and runs the handler in its own
Lambda. Separate package because separate deployable — the receiver must be fast, a handler
must be allowed to be slow. It depends on core through core's published entrypoint, holds
no business logic, and imports no AWS SDK either.

Three invariants hold the design together. Breaking any of them defeats the refactor that
created this repo:

1. **Handlers are multi-tenant.** One handler instance serves every tenant. It receives a
   `TenantContext` per invocation and must hold no per-tenant state. There is no
   handler-per-tenant map anywhere; `TenantConfig` is configuration only and carries no
   business logic.
2. **Nothing reads tenant configuration from `process.env`.** Every tenant-varying value —
   base URL, API token, Heartland client, logger — reaches a handler through
   `TenantContext`. Reading the environment inside a handler or strategy is what made the
   predecessor single-tenant.
3. **Core does not import business logic.** Dependencies point inward: tenant packages
   depend on core, never the reverse.

Credentials are core's concern, not a handler's. `TenantConfig.getToken` exists only so
core can build the authenticated `HeartlandApiClient` exposed as `context.heartland`;
handlers never see a token. It is optional — a tenant whose handler never calls Heartland
back needs none, and `context.heartland` then rejects every call with an explanatory error
rather than failing obscurely.

### Layout

```
heartland-webhooks-core/src/
  model/        Heartland payload types + classification helpers
  parsing/      ParseResult-returning body parsers; typed JSON readers
  handlers/     TransactionHandler / ItemHandler — the handler contract
  publishing/   QueueMessage / ParkedTrigger contract + the EventPublisher seam
  tenancy/      TenantConfig, TenantRegistry, TenantResolver
  lambda/       pipeline.ts (shared plumbing) + the two entrypoint factories
  clients/      requestJson + HeartlandApiClient
  logging/      Logger, ConsoleLogger, NoopLogger

heartland-webhooks-dispatcher/src/
  dispatch/     createDispatcherLambda, the per-message flow, the poison seam
  logging/      the 8 KB bound on WebhookOutcome.details
```

`lambda/pipeline.ts` holds the one shared request flow — envelope logging, tenant
resolution, parsing, context construction, error containment, response shaping. The
transaction and item factories only configure it. New webhook types should add a factory
over the same pipeline rather than a new copy of the flow.

### Conventions

- Webhook endpoints always return HTTP 200; failures are reported in the body's `status`
  field. Heartland disables endpoints that keep returning errors. Tests assert on `status`,
  not `statusCode`.
- Parsers return `ParseResult<T>` and never throw. A malformed webhook body is routine.
- Handler exceptions are contained by the pipeline, logged, and reported as
  `status: "error"`.
- Tenant tokens load lazily via `getToken` and memoize per process; failed loads are not
  cached.
- Handlers take the Heartland **API record** — `snake_case`, verbatim — not a parsed
  webhook body, and they must be idempotent: they run off a queue with at-least-once
  delivery. `supports()` runs in the dispatcher against the full record. Throwing after a
  handler's own retries are exhausted is the correct way to reach the handler DLQ.
- Tests use `NoopLogger` and inject a fake client through `clientFactory`. No test should
  make a network call.
- **No AWS SDK in core.** Putting an event on a queue goes through the injected
  `EventPublisher` (`publishing/`), the same way credentials go through `getToken`. Tests
  use `RecordingPublisher`; the deployment module supplies the SQS-backed implementation.
- `publishing/` is the versioned contract between the receiver and the dispatcher, which
  deploy independently. A reader rejects a `schemaVersion` it does not know
  (`parseQueueMessage`) rather than reading the fields it recognizes and guessing. The
  pipeline does not use these types yet — the receiver rework is still open.

## Relationship to OperationalHooks

`../OperationalHooks` is the predecessor and is still the deployed system. **Do not modify
it.** Clutch is a clean reimplementation; code is ported deliberately, not copied wholesale.

Not yet ported: the Bricks & Minifigs Herndon business logic (transaction strategies, item
image sourcing, GroupMe/BrickLink/Toyhouse clients), the scheduled jobs
(`undersold-items`, `receive-open-orders`), and the CDK app.

Two bugs found in `OperationalHooks` while reading it, worth not reproducing here:

- The item handler read `TOYHOUSE_MASTER_DATA_S3_PATH` while the CDK stack set
  `TOYHOUSE_MASTER_DATA_S3_URI`, so Toyhouse lookups could never work.
- `handlers/underselling-items/` was a no-op stub, unreferenced by the stack and confusingly
  near-identical in name to the real `undersold-items` handler.

## External APIs

- Heartland Retail: https://dev.retail.heartland.us/
- BrickLink: https://www.bricklink.com/v3/api.page
- GroupMe: https://dev.groupme.com/docs/v3
