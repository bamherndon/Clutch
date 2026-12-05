# heartland-webhooks-infrastructure — Design

Design record for **this package only**: the CDK stacks and deployment-side
runtime for the Clutch webhook pipeline.

For what Clutch is as a whole, start at the top-level
[design record](../../design/). For the pipeline shape this package deploys —
receiver, queue, both DLQs, dispatcher — see
[heartland-webhooks-core/design/02-webhook-pipeline.md](../../heartland-webhooks-core/design/02-webhook-pipeline.md);
this package implements that shape, it does not re-describe it.

## Contents

| Document | What it answers |
| --- | --- |
| [00 — Design review](00-design-review.md) | The review surface for this package: public interface, class diagram, and the synthesis-time sequence diagram |

## Decisions

| # | Decision |
| --- | --- |
| [0001](adr/0001-two-environments-one-account.md) | Two environments (`live`, `shadow`), one AWS account, structured so a split is a one-line change |

The system-wide decisions this package exists to carry out — asynchronous
processing with two DLQs, a webhook as a trigger rather than data — are
[ADR-0007](../../design/adr/0007-asynchronous-processing-with-dlqs.md) and
[ADR-0006](../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md) at the
top level. The requirement that a webhook URL cannot be registered without a
tenant id is
[core's ADR-0011](../../heartland-webhooks-core/design/adr/0011-tenant-id-required-in-webhook-url.md);
0001 above extends the same shape to the environment segment.

## What it owns

- **The CDK constructs** that create the work queue, both DLQs, the two
  Lambdas, the CloudFront/WAF edge, the alarms, and — as of #45 — the
  per-environment Heartland secret path.
- **Which AWS account and region each environment deploys to**, resolved in
  `src/app.ts` and reversible per environment without touching the
  constructs (ADR-0001).
- **Webhook URL construction** (`src/webhook-url.ts`), including the
  requirement that a tenant id and an environment are both present — never
  accepted as free text.
- **Runtime code the receiver loads**: the SQS-backed `EventPublisher` and
  the environment-variable contract it reads
  (`src/publishing/`). This cannot live in core, which has
  [zero runtime dependencies by decision](../../heartland-webhooks-core/design/adr/0004-zero-runtime-dependencies.md),
  and it belongs next to the stack that creates the queues it writes to.

## What it deliberately does not own

- **Handler code.** Both environments run whatever Lambda bundle `-c
  receiverAssetPath`/`-c dispatcherAssetPath` point at — today, placeholder
  code; eventually the same real bundle for both, per #45's explicit
  requirement that `live` and `shadow` not diverge in behavior. This package
  never reaches into `heartland-webhooks-logging-handler` or any future
  handler package; it takes a `LambdaSource` (code asset + handler string)
  and builds the `Function` around it.
- **Populating the Heartland secret.** `heartlandSecretPath(environment)`
  reserves `clutch/<environment>/heartland` and the receiver's role can read
  it, but nothing writes real credentials there and nothing builds a
  `TenantConfig.getToken` from it yet — that is additive work for whichever
  issue wires up the real receiver entry point (#30).
- **Deploying anything.** `cdk synth` plus `aws-cdk-lib/assertions` are the
  whole verification story. `cdk deploy` is a human decision, and `npm run
  synth` passes `-c allowPlaceholderCode=true` precisely so that decision is
  never made by accident.

## Decisions worth knowing about, beyond the ADR

**`webhookPath`/`webhookUrl` take tenant, event, *and* environment, with no
default for any of them.** The ordering is `/<tenantId>/<event>/<environment>`
— environment trails rather than leads so core's `fromPathSegment(0)`
resolver keeps reading the tenant id from segment 0, undisturbed by #45.

**The isolation tests live in their own file, not scattered across the
per-construct suites.** `tests/isolation.test.ts` is the one place that
synthesizes both `live` and `shadow` in a single `App`, because the risk
ADR-0001 names — a grant or a wildcard ARN reaching across environments — can
only be observed by looking at both stacks together. Every other test file
in this package tests one stack at a time, which is correct for everything
*except* that risk.

**`createApp` still builds without argv.** `createApp(context?)` takes a
context object so a test can drive it exactly as the CLI's `-c` flags would,
unchanged since before #45 — it now just builds two stacks instead of one.

## Keeping it honest

Where this record states a behavior, it is implemented in `src/` and covered
in `tests/`. Where documentation and code disagree, the code wins and the
document is a bug.
