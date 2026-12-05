# heartland-webhooks-integration-tests — design record

**[00 — Design review: structure, public interface, and flow](00-design-review.md)**
is the primary record here — the public interface, class diagram, and the
shadow-guard sequence diagram a reviewer can read instead of the code. This
file is the rest of what is worth knowing: what this module owns, what it
deliberately does not, and the handful of decisions that do not fit a class
diagram.

## What it owns

- **The shadow guard.** Resolving which CloudFormation stack is under test
  and refusing to proceed unless that stack's own `clutch:environment` tag
  says `"shadow"` — see `src/shadow/guard.ts` and the README's "The shadow
  guard" section. This is the one invariant in this package that is not
  allowed to have an escape hatch, a flag, or a "just this once" override.
- **Reading real AWS state as test input and test assertion.** Stack
  outputs, stack resources (for the two things that are not outputs yet —
  the dispatcher's log group and the receiver's raw Function URL), queue
  contents, CloudWatch log lines.
- **Asynchronous assertion.** `src/polling.ts` is the one place "wait for an
  eventually-consistent effect, with a timeout and a name for what never
  showed up" is implemented. Every integration test goes through it rather
  than rolling its own `setTimeout` loop.
- **Constructing valid and deliberately invalid envelopes** for the tests
  that need to put something directly on a queue rather than going through
  the receiver (`src/envelopes.ts`), built from core's own `QueueMessage`
  type and `buildQueueMessage`/`QUEUE_SCHEMA_VERSION`, never hand-rolled
  JSON.
- **The fixture-capture mechanism** (`src/fixture-capture.ts`) that turns a
  real Heartland response, observed once, into a permanent file under
  `heartland-webhooks-core/tests/fixtures/`.
- **Being hermetically excluded from CI.** No `test` script; `test:unit` and
  `test:integration` are deliberately separate jest configs pointed at
  separate directories, so the AWS-touching half can never be reached by
  `npm run build` — see the README.

## What it deliberately does not own

- **Business logic, transport, or deployment code.** This package reads and
  pokes at a deployed stack; it does not contain a handler, a receiver, a
  dispatcher, or a CDK construct. Everything it imports from
  `heartland-webhooks-core` and `heartland-webhooks-infrastructure` comes
  through their published entrypoints (`index.ts`), never a deep import —
  the same rule every module in this repo follows
  ([02 — Modules](../../design/02-modules.md), step 5).
- **Deploying anything.** It assumes a shadow stack already exists and fails
  loudly, immediately, if it does not. `cdk deploy` remains a human decision
  made somewhere else, same as every other package in this repo.
- **Deciding what "shadow" means.** That both environments live in one AWS
  account, how isolation is enforced, and that `clutch:environment` is a
  stack tag rather than an output are #45/#51's decisions, recorded in
  #45's comments and in `heartland-webhooks-infrastructure/design/`
  (`adr/0001-two-environments-one-account.md`). This package only reads
  what that package produces and refuses to run without it.
- **Guaranteeing the shadow environment is empty or idle.** Tests purge
  queues on a best-effort basis before asserting absence and tolerate the
  purge failing (SQS allows one purge per queue per 60 seconds). A shadow
  environment under simultaneous use by something else can make an absence
  assertion flaky; that is a property of sharing the environment, not a bug
  in this package's cleanup.
- **The `Ticket`/`InventoryItem` type definitions, or deciding when to
  revise them.** This package only captures evidence
  (`src/fixture-capture.ts`); whether and how `heartland-webhooks-core`
  acts on a captured fixture — adding a regression test, changing a type —
  is that package's decision, made in a separate, later PR once a real
  capture exists.

## Decisions worth knowing about

**The shadow guard reads a stack tag, never an environment variable someone
could set.** The only environment variable in this package that names a
deployment target is `CLUTCH_STACK_NAME`, and it is a locator, not an
assertion — see the README. Every other config value this package reads
from the environment is Heartland-side test fixture data
(`SHADOW_TENANT_ID`, a known record id, a Heartland token), which nothing
in AWS could tell us and which carries no risk of silently repointing a
test at production. A tag rather than a `CfnOutput` because that is what
`heartland-webhooks-infrastructure` actually produces
(`Tags.of(stack).add('clutch:environment', …)`, asserted in that package's
own `tests/isolation.test.ts`); this package reads the real contract
instead of inventing a parallel one it would have had to ask infra to add.

**Resource identity is reconstructed, not cached.** `webhookUrl()` rebuilds
the exact output key `WebhookPipeline.addOutputs` produces
(`tenantLogicalId(tenantId)` + capitalized event) rather than accepting a
pre-built URL. If infra ever renames that output, the failure is a named
`MissingStackOutputError` listing the outputs that do exist — not a silently
stale URL.

**Two things this package needs are not `CfnOutput`s yet, and it says so
rather than hardcoding around it.** The dispatcher's CloudWatch log group
and the receiver's raw Function URL are both derived by walking the stack's
resources for a logical id fragment (`src/shadow/lambda-discovery.ts`) and,
for the Function URL, one extra `GetFunctionUrlConfig` call. That is more
code than reading an output would be, and it is still "ask the stack", never
a value typed in by hand — the distinction the whole package exists to
protect.

**One test is deferred for a reason that moved, but did not disappear.**
Test 5 (core DLQ via a bad credential) was blocked on #45 naming where the
shadow tenant's credential lives; #51 did that (`HeartlandSecretArn`), so
the break/restore mechanism (`src/secrets.ts`) is built and unit-tested
now. What is left is #30 — no deployed code reads that secret yet, so
breaking it has nothing to prove against. That is not a gap in this
package's design — it is this package correctly refusing to assert against
a code path that does not exist.
