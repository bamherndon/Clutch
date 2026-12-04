# CLAUDE.md

Guidance for Claude Code (claude.ai/code) when working in this repository.

## Documentation upkeep

Before committing and pushing, update `CLAUDE.md`, the root `README.md`, and the affected
package's `README.md` to reflect any change — new packages, changed public API, new
handler interfaces, new environment variables, updated architecture. These files should
always describe the current state of the codebase.

Design decisions live separately, in the top-level `design/` record and in each package's
own `design/` folder (e.g. `heartland-webhooks-core/design/`). Where a given decision
belongs is a placement rule, not a free choice — see
[`design/02-modules.md`](design/02-modules.md#where-design-records-live): a decision that
constrains more than one module belongs in the top-level record, one that only changes a
module belongs in that module's. Once an ADR is accepted, it is not rewritten — only marked
superseded by a later ADR, or amended in place with a dated update note (see
`design/adr/0007-asynchronous-processing-with-dlqs.md` and
`heartland-webhooks-core/design/adr/0007-outbound-http-timeouts-and-retries.md` for an
example of each).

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

**Every `jest.config.cjs` caps its worker pool at a small fixed number, and the caps are
load-bearing.** Jest sizes its pool by core count while the binding constraint is memory —
each worker holds its own ts-jest compiler — so the default of one-worker-per-core exhausts
a developer machine. Measured on a 12-core / 8 GB laptop, core's build alone peaked at
2183 MiB across 16 processes under `maxWorkers: '50%'`, versus 1234 MiB across 12 under
`maxWorkers: 2`.

A **fixed count, not a fraction**: core count does not predict available memory, and the
fraction is what produced a system-wide OOM — eight node processes holding 6.5 GB of
7.8 GB, after which the kernel killed a browser, because the OOM killer picks the most
killable process rather than the one responsible. `workerIdleMemoryLimit` prevents a worker
accumulating retained heap across suites (exit 137, a bare `Killed`, no failing test
named); `maxWorkers` bounds how many do so at once. Do not remove or raise either to make a
suite faster. `heartland-webhooks-infrastructure` pins `maxWorkers: 1` because every suite
there loads `aws-cdk-lib`.

Prefer building the workspace you changed (`npm run build -w <package>`) over the root
build while iterating; the root build is the pre-push check.

`heartland-webhooks-infrastructure` compiles against core's `dist`, so build it from the
root (npm orders workspace scripts topologically and the declared dependency puts core
first). It also has `npm run synth` — `cdk synth` with placeholder Lambda code. Never
`cdk deploy`.

## CI

`.github/workflows/ci.yml` runs `npm ci && npm run build` on Node 20 for every pull
request and every push to `main`. Because the root `build` fans out with
`--workspaces --if-present`, a new package is covered as soon as it declares a `build`
script — no workflow edit needed.

`npm run build` is the same command CI runs, so a green local build means a green CI run.
Run it before pushing. Note CI uses `npm ci`, which fails if `package-lock.json` is out of
sync with a `package.json`; commit the lockfile alongside any dependency change.

## Packages

- `heartland-webhooks-core` — the transport. Tenant-agnostic, zero runtime dependencies.
- `heartland-webhooks-infrastructure` — the deployment. CDK constructs for the work queue,
  both DLQs, receiver throttling, and the alarms, plus the SQS-backed `EventPublisher` and
  webhook URL construction. **Nothing in this repo is deployed**; `cdk synth` and
  `aws-cdk-lib/assertions` are the whole verification story, and `npm run synth` uses
  placeholder Lambda code because neither entry point exists yet. Its README explains the
  invariants that only hold at synthesis time — visibility timeout versus the dispatcher
  timeout, batch size 1, the asymmetric DLQs, and why the per-IP WAF rule rather than
  reserved concurrency is the primary throttle.
- `heartland-webhooks-logging-handler` — a permanent diagnostic `TransactionHandler` /
  `ItemHandler` pair, deployed in live indefinitely, that logs a record's field names plus
  an allowlist of safe scalar values and never the record itself.
- `heartland-webhooks-integration-tests` — tests that run against the deployed **shadow**
  environment instead of a mock. Has a `test:integration` script but no `test` script, so it
  never joins `npm run build`; see its README for how to run it and what it depends on.

## Scope work by package

**Plan every task against exactly one package, and give each package its own task.** The
package boundary is the unit of work here, not the feature.

This is a cost constraint as much as a design one. A task that spans packages forces whoever
picks it up to read most of the repo before it can make the first edit — and when the work
is delegated, that means paying to load the whole codebase into context for each delegate.
Cutting along package lines keeps each unit's reading list to one `src/`, its tests, and the
published entrypoints of what it depends on.

It also keeps parallel work from colliding, because packages do not share files. The
asynchronous rework is the worked example: it was first sliced by feature, every slice
rewrote the same pipeline file, and nothing could proceed in parallel. Re-cutting it by
component — each owning its own files and publishing an interface — is what let the pieces
land independently.

When a change genuinely spans packages:

1. **Split it, with the shared contract first.** Land the types both sides need as their own
   task, then build each side against real imports rather than a copy. `publishing/` was
   done this way deliberately so the receiver, the dispatcher, and the deployment could
   proceed at once.
2. **Name one owner for the shared files.** Composition and `src/index.ts` belong to a
   single task; everything else stays out of them and lists what it needs exported. A file
   two tasks both edit is a conflict scheduled for later.
3. **Keep cross-package coupling to one adapter module**, so when the other side changes it
   is one file to fix rather than a scattered search.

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
  model/        HeartlandItemCustomFields — the shared custom-field definition
  parsing/      parseTrigger (the record id, nothing else); typed JSON readers
  fetching/     RecordFetcher — the authoritative read that validates a trigger
  handlers/     TransactionHandler / ItemHandler — the handler contract
  publishing/   QueueMessage / ParkedTrigger contract + the EventPublisher seam
  tenancy/      TenantConfig, TenantRegistry, TenantResolver
  lambda/       receiver.ts (the shared flow) + the two receiver factories
  clients/      requestJson + HeartlandApiClient
  logging/      Logger, ConsoleLogger, NoopLogger

heartland-webhooks-dispatcher/src/
  dispatch/     createDispatcherLambda, the per-message flow, the poison seam
  logging/      the 8 KB bound on WebhookOutcome.details
```

`lambda/receiver.ts` holds the one shared request flow — envelope logging, tenant
resolution, trigger parsing, context construction, the authoritative fetch, publishing,
error containment and parking, response shaping. The transaction and item factories only
pass an event type and a fetcher. New webhook types add a factory over the same flow
rather than a new copy of it.

The receiver runs **no business logic and invokes no handler**: it answers `accepted` once
the record is on the queue, and the dispatcher runs the handler from there.

### Conventions

- Webhook endpoints always return HTTP 200; failures are reported in the body's `status`
  field. Heartland disables endpoints that keep returning errors. Tests assert on `status`,
  not `statusCode`.
- Parsers return `ParseResult<T>` and never throw. A malformed webhook body is routine.
- Handler exceptions are contained by the pipeline, logged, and reported as
  `status: "error"`.
- Tenant tokens load lazily via `getToken` and memoize per process; failed loads are not
  cached. A 401 invalidates the memoized context and the call is retried exactly once
  with a freshly loaded token; `TenantRegistry.invalidate` is the only way to do that, and
  a handler — which never sees the credential — must not.
- Handlers take the Heartland **API record** — `snake_case`, verbatim — not a parsed
  webhook body, and they must be idempotent: they run off a queue with at-least-once
  delivery. `supports()` runs in the dispatcher against the full record. Throwing after a
  handler's own retries are exhausted is the correct way to reach the handler DLQ.
- Outbound HTTP is bounded and retries **reads only**. `requestJson` rejects with a typed
  `HttpError` carrying `status`, times out per request, and retries `GET` on timeout, 429,
  and 5xx. Writes are never retried: Heartland's receipt endpoints have no dedupe key. The
  retry budget is a parameter — short on the synchronous webhook path, patient off it.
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
(`undersold-items`, `receive-open-orders`), and the webhook-registration custom resource.
The CDK app is reimplemented rather than ported, in
`heartland-webhooks-infrastructure`.

Two bugs found in `OperationalHooks` while reading it, worth not reproducing here:

- The item handler read `TOYHOUSE_MASTER_DATA_S3_PATH` while the CDK stack set
  `TOYHOUSE_MASTER_DATA_S3_URI`, so Toyhouse lookups could never work.
- `handlers/underselling-items/` was a no-op stub, unreferenced by the stack and confusingly
  near-identical in name to the real `undersold-items` handler.

## External APIs

- Heartland Retail: https://dev.retail.heartland.us/
- BrickLink: https://www.bricklink.com/v3/api.page
- GroupMe: https://dev.groupme.com/docs/v3
