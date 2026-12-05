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

### Design interface sections

Part of making a package's design record something a reviewer can approve *instead of*
reading the code (issue #56): each package's design folder carries an **interface
section** listing every symbol its `src/index.ts` exports, and CI checks the two against
each other in both directions — a new export nobody documented, and a documented symbol
that no longer exists. The second direction is the one that matters most, because it is
how a design record silently turns into fiction.

- **The marker is an HTML comment fence**, not a heading: `<!-- interfaces:start -->` /
  `<!-- interfaces:end -->`. A heading is easy to rename or re-level by accident during an
  edit; the fence is exact text the check can find without grepping a whole document.
  It can live in any file under `<pkg>/design/` — most naturally `design/README.md` — the
  check scans every markdown file in that folder and fails loudly if more than one carries
  the fence.
- **Inside the fence, document each exported symbol with its real TypeScript
  declaration, in a fenced ` ```ts ` block.** This is the preferred form — a reviewer
  approving the record *instead of* reading the code needs the signature, not just the
  name, which is the whole reason the section exists:

  ````markdown
  <!-- interfaces:start -->
  ## Interface

  ```ts
  interface Foo { x: number }
  function bar(x: Foo): string;
  ```
  <!-- interfaces:end -->
  ````

  The check anchors on the declaration keyword (`interface` / `type` / `class` /
  `function` / `const` / `enum`, optionally preceded by `export`) at the start of a line,
  so only the name being declared counts — not a type a signature merely mentions. In
  `class LoggingTransactionHandler implements TransactionHandler`, only
  `LoggingTransactionHandler` is extracted: `TransactionHandler` is core's export, not
  this package's, and counting it would make the check pass on a symbol the package does
  not export. Likewise `function f(x: X): Y` documents `f`, not `X` or `Y`. A declaration
  sitting outside a ` ```ts ` fence (plain text, or a fence in another language) does not
  count.
  - **The markdown-bullet form is still accepted as shorthand**: a bullet whose first
    inline-code span is the symbol's name, e.g. `- \`Foo\` — one line on what it is.` The
    check only reads the backtick span that leads a bullet line, so prose elsewhere in the
    section can mention other `identifiers` in backticks without being misread as a
    documented export. Prefer the signature form above when there is a real declaration to
    show; the bullet form is for cases that don't have one.
- **Warn, don't fail, for a package with no section yet.** No package has one as of this
  writing; `scripts/check-design-interfaces.js` warns rather than fails when a package's
  `design/` has no fence, so the switch from warn to fail happens deliberately, per
  package, as that package's own interface-section task lands. Today every checked package
  (`heartland-webhooks-core`, `heartland-webhooks-dispatcher`,
  `heartland-webhooks-logging-handler`) warns; none fail yet.
- **`heartland-webhooks-infrastructure` and `heartland-webhooks-integration-tests` are
  opted out entirely** — their exports are not a consumer-facing contract in the same
  sense (nothing in this repo imports infrastructure's entrypoint; integration-tests is a
  test harness, not a library, and its `index.ts` is `export *` wildcards rather than the
  flat re-export list the check parses). The opt-out is one list, commented with why, in
  `scripts/check-design-interfaces.js` — not a scattered conditional.
- Runs as its own `Design interfaces` CI job (`.github/workflows/ci.yml`), separate from
  `Build and test`, on pull requests only. It is diff-free — no install, no build, no
  `node_modules` — so it runs in seconds.

## Prerequisites

- Node.js v20

## Commands

npm workspaces; install once at the root.

```bash
npm install          # all workspaces
```

**Do not run `npm run build` (or the full `npm test`) at the root on this machine.**
CI (`.github/workflows/ci.yml`) runs `npm ci && npm run build` on every pull request and
every push to `main`, and CI is the real gate. Duplicating that command locally is build
*concurrency* — several heavy builds resident at once — and that is exactly what has
repeatedly exhausted this machine's 12 cores / 7.8 GB of RAM. See
[ADR-0010](design/adr/0010-serialized-test-runs.md) for the incident this guidance exists
to prevent a repeat of, and read it before "simplifying" any of what follows.

### Queued scripts — the normal way to run anything heavy

Every workspace exposes the **same script name**, `test:queued`, so the command to test a
package is derivable without opening that package's `package.json`:

```bash
npm run test:queued -w <package>     # from the root
# or, from inside the package directory:
npm run test:queued
```

It hands the package's own test command to `scripts/test-runner.sh`, which takes an
exclusive lock before running it and releases it after. The lock lives at
`$(git rev-parse --git-common-dir)/clutch-test-runner.lock`, which resolves to the main
checkout's `.git` from inside any linked worktree — so every agent working this repo,
regardless of which worktree it's in, queues behind the same lock, while a separate clone
gets its own. A silent wait is indistinguishable from a hang, so the runner announces who
holds the lock and for how long, polls a progress line, and times out rather than waiting
forever (`CLUTCH_TEST_RUNNER_TIMEOUT`, default 900s) — it never no-ops the lock just because
`flock` might be missing; that would silently reintroduce the thrashing it exists to
prevent. It no-ops *only* under CI (`CI` is set), because a fresh CI runner already has the
machine to itself.

**Name matches everywhere except what it submits.** Five workspaces have `test:queued` —
`heartland-webhooks-core`, `heartland-webhooks-dispatcher`, `heartland-webhooks-infrastructure`,
`heartland-webhooks-logging-handler`, and `heartland-webhooks-integration-tests`. The last
is the one exception worth knowing before you go looking at its `package.json`: its
`test:queued` submits `test:unit`, **never** `test:integration` — the integration suite
makes real AWS and Heartland calls and must never be reachable from an automatic path. See
that package's README.

The root has its own queued script for "run what CI runs," locally, under the same lock:

```bash
npm run ci:queued    # scripts/test-runner.sh npm run ci:local  (npm ci && npm run build)
```

**Why the queue exists:** build concurrency, not build speed, is what took this machine
down. Several agents each running a build at once once produced eight node processes
holding 6.5 GB of 7.8 GB, and the kernel killed a browser — not any of the builds —
because the OOM killer picks the most killable process, not the one responsible. Shrinking
every run (`maxWorkers: '50%'`, then a fixed `2` — #50, #52) treated the symptom: it made
every run slower to survive a case that only arises when runs overlap, and "one agent at a
time" was a convention nothing enforced. The queue inverts the trade: overlap becomes
waiting instead of thrashing, and *because* a queued run is exclusive, it can then afford
more workers than the unqueued default — see "Jest worker pools" below. The queue is easy
to mistake for unnecessary ceremony around what looks like a single shell script; it is the
only thing standing between "an agent's build is slow" and "the OOM killer picks what dies
next." Full design and alternatives considered: [ADR-0010](design/adr/0010-serialized-test-runs.md).

Once you don't need the queue — nothing else is running, or you're iterating quickly and
accept the risk — the plain per-package commands still work:

```bash
cd heartland-webhooks-core
npm run build
npm test
npx jest tests/lambda/create-transaction-lambda.test.ts   # single file
```

### Jest worker pools

**Every `jest.config.cjs` caps its worker pool, and the caps are load-bearing.** Jest sizes
its pool by core count while the binding constraint is memory — each worker holds its own
ts-jest compiler — so the default of one-worker-per-core exhausts a developer machine.
Measured on this 12-core / 7.8 GB machine, core's suite alone peaked at 2183 MiB across 16
processes under the old `maxWorkers: '50%'`, versus 1234 MiB across 12 under a fixed `2`.

Four of the five packages (core, dispatcher, logging-handler, integration-tests' unit
config) read a single env var with the conservative value kept as the default:

```js
maxWorkers: Number(process.env.CLUTCH_JEST_WORKERS) || 2,
```

A bare, unqueued `npm test` always gets `2` — that path has no exclusion and must stay
conservative. `scripts/test-runner.sh` sets `CLUTCH_JEST_WORKERS=4` only because it holds
the lock first, so nothing else is testing or building at the same time. Raising the
literal default instead of gating it behind the env var would raise it for the unqueued
path too, which is the one case that can't afford it.

`heartland-webhooks-infrastructure` is the deliberate exception: it stays hardcoded at
`maxWorkers: 1` and does **not** read the env var. Measured: going from 1 to 2 workers there
costs about 450 MiB for one additional worker, versus roughly 60-140 MiB per worker in the
other packages, because every suite in that package loads `aws-cdk-lib` and each worker
pays that cost again. Don't wire it to `CLUTCH_JEST_WORKERS` without re-measuring.

`workerIdleMemoryLimit: '512MB'` stays on every config regardless of `maxWorkers` — it
prevents a single worker accumulating retained heap across suites (exit 137, a bare
`Killed`, no failing test named), which `maxWorkers` alone does not fix.

`heartland-webhooks-infrastructure` compiles against core's `dist`, so build it from the
root (npm orders workspace scripts topologically and the declared dependency puts core
first). It also has `npm run synth` — `cdk synth` with placeholder Lambda code. Never
`cdk deploy`.

## CI

`.github/workflows/ci.yml` runs `npm ci && npm run build` on Node 20 for every pull
request and every push to `main`. Because the root `build` fans out with
`--workspaces --if-present`, a new package is covered as soon as it declares a `build`
script — no workflow edit needed. CI does not use the queue (`CI` is set, so
`scripts/test-runner.sh` no-ops the lock) and does not need to — a fresh runner has the
machine to itself, which is exactly the condition the lock exists to approximate locally.

`npm run ci:queued` runs the same command locally, under the lock, if you want to mirror CI
before pushing. It is optional, not a required ritual — CI is the actual gate. Note CI uses
`npm ci`, which fails if `package-lock.json` is out of sync with a `package.json`; commit
the lockfile alongside any dependency change.

A separate `Design interfaces` job runs `node scripts/check-design-interfaces.js` on pull
requests only — see "Design interface sections" above for what it checks and why it is its
own job rather than a step in `build`.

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
  never joins `npm run build`; see its README for how to run it and what it depends on. Its
  `test:queued` submits `test:unit`, never `test:integration` — see "Queued scripts" above.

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

### The top-level design record is the one shared file everyone may edit

A package-scoped task **may and should update the top-level `design/` record** when its
change alters a cross-module dependency, a cross-module interaction, or what is current
versus target. It is the exception to rule 2 above.

The constraint being protected is context size, and the top-level record is small: the
module graph, the cross-boundary flows, the status table. Reading it costs little and is
usually necessary to know where a package sits. What must **not** happen is a task reading
or editing *another package's* `design/` — those are the detailed records, they are where
the bulk is, and loading several of them is the cost this rule exists to avoid.

So: your own package's `design/` plus the top-level record, never a sibling's. If a
sibling's record is wrong, say so in the pull request instead of fixing it.

Without this exception the top-level record would go stale by construction — every task
would be forbidden from touching the only document describing how the packages fit
together.

### Whoever splits the work owns the interface question

Interface changes are the one thing a package-scoped task cannot discover on its own: a
task looking at one package cannot see that its consumer needs a new export, and adding a
line to `src/index.ts` does not feel like a design change to the person doing it.

So when work is divided, the split itself must settle this and say it out loud in the task:

- **Which package owns the interface**, and whether this task is allowed to change it.
- **What exactly changes** — the symbol, the signature, the direction of the dependency.
- **Who consumes it**, so the task knows whether landing it alone breaks a sibling.
- If the contract is new, **land it as its own task first** (rule 1) rather than having two
  tasks invent it in parallel.

A task handed out without that stated will either stop and ask, or guess — and guessing is
how two packages end up with near-identical types that drift apart.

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
