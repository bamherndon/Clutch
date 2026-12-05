# heartland-webhooks-integration-tests

**[Design review: structure, public interface, and flow](design/00-design-review.md)**
— the public interface, class diagram, and shadow-guard sequence diagram that a
reviewer can read instead of the code.

Tests that run against the **deployed shadow environment** (#45) instead of a
mock. Every other package in this repo is thoroughly unit-tested, and every
one of those tests stubs the thing most likely to be wrong — this is the
first package whose tests can fail for a reason a unit test cannot see: a
real Heartland response shaped differently than we inferred, a visibility
timeout that does not actually prevent double delivery, a WAF rule that is
not really in front of the receiver.

Named `heartland-webhooks-integration-tests` rather than something shorter
(`…-e2e`, `…-shadow-tests`) because "integration" is the one word that also
explains why it is not part of `npm run build`: these tests integrate with
real AWS and a real (non-production) Heartland tenant, which is precisely
what the rest of this repo's test suites refuse to do.

## This package is never part of `npm run build`

**There is no `test` script.** CI (`npm run build` → `npm run build
--workspaces --if-present`) must stay hermetic — no network, no AWS, no
credentials — and every other package in this repo gets that for free
because its `build` script chains `lint && test && tsc` using mocks only.
This package cannot make that same promise about a plain `test`, so it does
not define one. Running `npm test` here does nothing but print "Missing
script"; that is intentional, not an oversight.

- `npm run test:unit` — pure-logic tests (the shadow guard's refusal path,
  stack-output lookups, the polling helper's timeout behaviour, envelope
  construction). No AWS, no network. **This is the only test script `npm run
  build` ever touches** (it is step one of this package's own `build`
  script).
- `npm run test:integration` — the real thing. Talks to AWS and to a real
  Heartland tenant. Never run by CI, never run by `npm run build` at the
  root or in this package. Run it yourself, deliberately, as below.

If you are adding a test here: a test that touches AWS belongs under
`tests/integration/`, full stop. `jest.unit.config.cjs` only looks under
`tests/unit/`, so a misplaced file is caught by it simply never running —
but lint and `tsc` still see it, so review for the AWS import is the real
backstop. Don't add a root `jest.config.cjs`; its absence is what keeps a
bare `npx jest` (which would pick up both directories) from being the thing
someone reaches for by habit.

### Testing this package

Prefer the queued form over a bare `npm run test:unit`:

```bash
npm run test:queued -w heartland-webhooks-integration-tests    # from the repo root
# or, from this directory:
npm run test:queued
```

It submits `npm run test:unit` to `scripts/test-runner.sh`, which takes an exclusive,
repo-wide lock first — so it queues behind another agent's build instead of competing with
it for memory (see [ADR-0010](../design/adr/0010-serialized-test-runs.md)). Every package
in this repo exposes `test:queued` under the same name for the same reason. This package's
`test:queued` is the one place that name needs a caveat: it submits `test:unit`, **never**
`test:integration` — the latter makes real AWS and Heartland calls and must stay off any
automatic path, which is the whole point of the split above.

## Running it

### Credentials

Two independent sets, for two independent systems:

- **AWS.** The default credential provider chain (a profile, an assumed
  role, whatever `aws-sdk` would otherwise find) for an identity with
  read access to the shadow stack's CloudFormation outputs/resources, SQS
  send/receive/purge on its three queues, CloudWatch Logs read on its
  Lambda log groups, and `lambda:GetFunctionUrlConfig` on its receiver.
  No access key is ever passed as a literal — this package never accepts
  one.
- **Heartland.** A token for the shadow tenant, used only by the
  fixture-capture step of the happy-path test to call
  `GET /api/sales/tickets/{id}` directly (see `src/fixture-capture.ts`).

### Environment variables

| Variable | What it is |
|---|---|
| `CLUTCH_STACK_NAME` | The CloudFormation stack to run against. **Required, no default** — see "The shadow guard" below for why. |
| `AWS_REGION` | Defaults to `us-east-1`, matching the CDK app's own default. |
| `SHADOW_TENANT_ID` | The tenant id the shadow Heartland tenant is registered under. |
| `SHADOW_TRANSACTION_RECORD_ID` | The id of a real ticket in the shadow Heartland instance, for the happy-path test to trigger. |
| `SHADOW_HEARTLAND_BASE_URL`, `SHADOW_HEARTLAND_TOKEN` | Credentials for the direct Heartland call the fixture-capture step makes. |

```bash
export CLUTCH_STACK_NAME=ClutchWebhooksShadow
export SHADOW_TENANT_ID=bamherndon
export SHADOW_TRANSACTION_RECORD_ID=4821
export SHADOW_HEARTLAND_BASE_URL=https://bamherndon-shadow.retail.heartland.us
export SHADOW_HEARTLAND_TOKEN=...

npm install --no-audit --no-fund   # from the repo root, once
cd heartland-webhooks-integration-tests
npm run test:integration
```

### What happens when the shadow environment does not exist

A clear, immediate failure — never a hang, never a cryptic AWS SDK stack
trace:

- `CLUTCH_STACK_NAME` unset → `MissingConfigError` naming the variable,
  before any AWS call is made.
- The named stack does not exist → `StackNotFoundError`, naming the stack
  and the region, from the very first `DescribeStacks` call every
  integration test file makes in its `beforeAll` (`tests/integration/shadow-context.ts`).
- The stack exists but is tagged `live` (or anything other than `shadow`),
  or carries no `clutch:environment` tag at all → `ShadowGuardError` — see
  below. Also from that same first call, before anything is purged, sent,
  or broken.

## The shadow guard

**The single most important piece of this package.** Both environments live
in **one AWS account** (#45/#51). With separate accounts, credentials alone
would keep this suite off production. Here they do not — so the guard is
enforced in code, against something nobody can set wrong by typing the
wrong thing into an env var.

`CLUTCH_STACK_NAME` is a *locator*, not a trust decision. It says which
stack to look at; it never says what that stack is allowed to be. Every
integration test resolves the named stack's own CloudFormation tags and
requires `clutch:environment` to read exactly `"shadow"`
(`src/shadow/guard.ts`) — *before* purging a queue, sending a message, or
(in the one deliberately deferred test) breaking a credential. Pointing
`CLUTCH_STACK_NAME` at the live stack by mistake does not make the guard
pass: it makes the guard read the live stack's own `clutch:environment`
tag, see `"live"`, and refuse with a named error.

A **tag**, not an output — `#51` landed the two-environment split with
`WebhookPipelineStack` applying `Tags.of(this).add('clutch:environment',
environment)`
(`heartland-webhooks-infrastructure/src/stacks/webhook-pipeline-stack.ts`),
asserted in that package's own `tests/isolation.test.ts`. There is no
`Environment` `CfnOutput`; this package reads the real contract rather than
inventing a parallel one.

There is no code path in this package that accepts a queue URL, a log group
name, or any other resource identifier as a hand-typed string or an
environment variable. Every one of them is read off the stack's own outputs
(`src/shadow/resource-names.ts`) or, where no output exists, off the stack's
resources by CDK construct id (`src/shadow/lambda-discovery.ts`) — never
hardcoded, because a hardcoded ARN that is briefly correct is the thing that
breaks silently on the next redeploy and tempts someone into pasting a live
one "just this once". This matters in particular for the three queues: #51
made their physical names **CDK-generated**, specifically so nothing outside
the stack's own outputs could construct one.

### The default stack names, per #51

`CLUTCH_STACK_NAME=ClutchWebhooksShadow` is the default a plain `createApp()`
produces (`ClutchWebhooksLive` for the other one), overridable at deploy time
via `-c shadowStackName=`/`-c liveStackName=`. If a deployment used an
override, point `CLUTCH_STACK_NAME` at whatever that override was — the
guard does not care what the stack is *named*, only what it is *tagged*.

## What each test needs deployed, and what is deferred

All seven tests from the issue are written. Not all of them can run yet,
because several of the things they exercise are themselves mid-flight in
sibling issues:

1. **Happy path** (`tests/integration/happy-path.test.ts`) — needs the
   receiver, the dispatcher, and `heartland-webhooks-logging-handler` (#44,
   merged) all deployed to shadow, plus a real ticket id. Asserts the exact
   shape that package logs — `keys`/`values`/`present` from
   `summarizeRecord`, allowlisted to `id`/`type`/`status` plus a
   `'completed?'` presence flag — never a value it does not log. Captures a
   core fixture on success — see below.
2. **Forged trigger → `rejected`** (`rejected-trigger.test.ts`) — needs the
   receiver only.
3. **Unparseable trigger → `error`** (`unparseable-trigger.test.ts`) — needs
   the receiver only.
4. **Poison message → handler DLQ** (`poison-message.test.ts`) — needs the
   dispatcher and its quarantine wiring (#17), which is not written yet;
   the test matches on a marker string so it survives whatever wrapping the
   real `QuarantineSink` ends up using.
5. **Core DLQ on a fetch failure** (`core-dlq.test.ts`) — **deferred**,
   `it.skip`, but less far than it was: #51 added `HeartlandSecretArn` as a
   stack output, so the break/restore mechanism (`src/secrets.ts`,
   `withBrokenSecret`) is built and unit-tested against a fake client. What
   still blocks running it for real is #30 — the real receiver entry point
   does not exist yet, so there is no code that reads this secret or parks
   a trigger when it fails. See the file for exactly what unblocks it.
6. **Idempotency** (`idempotency.test.ts`) — needs the dispatcher and *some*
   handler registered for `item_created` (the logging handler, per #44's
   decision that it is permanent and shared by both environments).
7. **Edge: Function URL unreachable, CloudFront works**
   (`edge-url.test.ts`) — needs the receiver and the CloudFront/WAF edge.

None of this is blocked on code in this package — only on deployment, and
(for test 5) on #30.

## Stack outputs this package depends on

All read through `src/shadow/resource-names.ts`, never hardcoded:

| Output | Used by |
|---|---|
| `WorkQueueUrl` | poison-message, idempotency |
| `CoreDeadLetterQueueUrl` | rejected-trigger, unparseable-trigger, core-dlq (deferred) |
| `HandlerDeadLetterQueueUrl` | poison-message |
| `WebhookUrl<Tenant><Event>` | happy-path, rejected-trigger, unparseable-trigger, edge-url, core-dlq (deferred) |
| `HeartlandSecretArn` | core-dlq (deferred) |

Plus the `clutch:environment` **stack tag** (not an output — see "The shadow
guard" above), and two things with no output at all, discovered by walking
the stack's resources instead (`src/shadow/lambda-discovery.ts`): the
dispatcher's CloudWatch log group (via its Lambda function name) and the
receiver's raw Function URL (via `GetFunctionUrlConfig`).

Nothing this package needs is missing from the stack as of #51. `#30`'s
receiver entry point not existing yet is a *code* gap, not a stack-output
gap — see test 5 above.

## The fixture-capture payoff

When the happy-path test (1) sees a real ticket, `src/fixture-capture.ts`
saves it to `heartland-webhooks-core/tests/fixtures/ticket.sample.json` —
*if* that file does not already exist, so a rerun never clobbers a fixture a
human has since trimmed or annotated.

**This package does not modify `heartland-webhooks-core` as part of this
PR.** Nothing is deployed yet, so the happy-path test has never run, so no
fixture has ever been written — the mechanism is built and unit-tested
(`tests/unit/fixture-capture.test.ts`), but it is inert until the first real
`npm run test:integration` run against a real shadow stack produces the
file. That first successful run is the one that should also add a short
README under `heartland-webhooks-core/tests/fixtures/` recording where the
fixture came from, in the PR that lands it.

## What this package deliberately does not do

See `design/README.md`.
