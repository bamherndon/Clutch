# heartland-webhooks-infrastructure

The deployment side of the Clutch webhook pipeline: the work queue, both dead-letter
queues, the receiver's throttling, the alarms, the SQS-backed `EventPublisher`, and
webhook URL construction.

Implements [ADR-0007 — asynchronous processing with DLQs](../design/adr/0007-asynchronous-processing-with-dlqs.md)
and enforces [ADR-0011 — the tenant id is a required path segment](../heartland-webhooks-core/design/adr/0011-tenant-id-required-in-webhook-url.md).

## Why the name

`heartland-webhooks-*` is the family prefix (`heartland-webhooks-core`), and
`infrastructure` rather than `cdk` because two kinds of thing ship here and only one of
them is CDK:

- **CDK constructs**, which create the AWS resources.
- **Runtime code the receiver loads** — `SqsEventPublisher` and the environment contract
  it reads. That cannot live in core, which has
  [zero runtime dependencies by decision](../heartland-webhooks-core/design/adr/0004-zero-runtime-dependencies.md)
  and must never gain an AWS SDK. `EventPublisher` is the seam; this package is the
  implementation, and it belongs next to the stack that creates the queues it writes to.

## Shape

```
Heartland ──POST──▶ CloudFront + WAF ──SigV4──▶ Receiver Function URL
                     (per-IP rate limit)             │
                                                     ├─▶ work queue ──▶ Dispatcher ──▶ handler
                                                     │                      ╎
                                                     │                      ╎ retries exhausted
                                                     │                      ▼
                                                     │                 handler DLQ
                                                     │                 (SQS redrive policy)
                                                     └─▶ core DLQ
                                                         (written by the receiver)
```

```
src/
  app.ts                        CDK app entry (cdk.json points here)
  webhook-url.ts                tenant-id → URL. No aws-cdk-lib import; pure string rules
  constructs/
    webhook-queues.ts           work queue + both DLQs + the visibility-timeout invariant
    receiver-edge.ts            CloudFront + WAF per-IP rate limiting
    webhook-pipeline.ts         both Lambdas, the event source, the alarms, the outputs
  stacks/
    webhook-pipeline-stack.ts   a stack holding one pipeline
  publishing/
    environment.ts              the queue-URL env var names, written and read from one place
    sqs-event-publisher.ts      the SQS-backed EventPublisher
```

The CDK app entry is `src/app.ts` rather than the conventional `bin/`, so one
`tsconfig.json` with `rootDir: src` typechecks everything the package ships — including
the entry point, which is the file most likely to break a deploy.

## The things most easily got wrong

**The two DLQs are asymmetric.** The handler DLQ is an SQS redrive policy on
`maxReceiveCount`; nothing writes to it. The core DLQ has no redrive policy and cannot
have one — the receiver answers an HTTP request rather than consuming a queue, so there is
no delivery count for SQS to act on. The receiver writes to it explicitly through
`EventPublisher.park`. A core DLQ left unwired is an empty queue and a green alarm, which
reads exactly like "nothing has failed".

**Visibility timeout must exceed the dispatcher's timeout.** `WebhookQueues` takes
`dispatcherTimeout` as a required prop, derives the visibility timeout as 6× it (the
margin AWS recommends), and **fails synthesis** if an explicit value does not clear the
function timeout. Without that, SQS can redeliver while the first attempt is still
running and a non-idempotent handler does its work twice. The construct takes a `Duration`
rather than an `IFunction` precisely because an `IFunction` does not expose its timeout —
a construct that accepted one could not check the invariant it exists to protect.

**Batch size 1.** A larger batch retries the whole batch on one failure, so every other
record in it is handled again. Raising `batchSize` turns `reportBatchItemFailures` on
automatically, and setting it to `false` with a batch above 1 fails synthesis.

**Per-IP rate limiting is the primary defence; reserved concurrency is the backstop.**
This ordering is deliberate and inverts the obvious one. A reserved-concurrency cap
answers HTTP 429 to whoever is over the line and cannot tell who that is — so a flood
from anywhere would start 429ing *Heartland*, and
[Heartland disables endpoints that keep failing](../heartland-webhooks-core/design/adr/0002-always-200.md).
That converts a denial of service into a disabled webhook, which outlasts the attack and
needs a human to undo. A per-IP WAF rule blocks the flooder and leaves Heartland alone.
CloudFront is in the picture only because WAF cannot attach to a Function URL directly.

Two consequences worth knowing:

- The Function URL is created with `AWS_IAM` auth and CloudFront signs its requests with
  origin access control, so the WAF rule cannot be sidestepped by posting to the Function
  URL. `allowDirectFunctionUrlAccess: true` turns signing off for a migration window and
  warns at synthesis; it reopens that bypass for as long as it is set.
- The stack must be deployed in **us-east-1**: a `CLOUDFRONT`-scoped Web ACL is a global
  resource that only exists there. Checked at synthesis, because the CloudFormation error
  for this is opaque and arrives minutes into a deploy.

**Webhook URLs are built from tenant ids, never accepted as text.** There is no function
here that takes a finished webhook URL. `webhookPath(tenantId, event)` validates the
tenant and returns `/<tenantId>/<event>`; `webhookUrl(base, …)` additionally requires the
base to be a bare `https://host`, because a path on the base would push the tenant off
segment 0 where core's default `fromPathSegment(0)` resolver reads it. Both reject an
empty, uppercased, slash-bearing, or whitespace tenant id.

**One env var name, not two spellings.** `publisherEnvironment()` builds the stack's
`environment` block and `publisherUrlsFromEnvironment()` reads it, both from the same
exported constants. That is the structural fix for the predecessor's
`TOYHOUSE_MASTER_DATA_S3_PATH` / `..._S3_URI` mismatch: a rename is a compile error
rather than a deployment that half-works. Reading these from `process.env` does not
violate core's "nothing reads configuration from the environment" invariant — a queue URL
is not tenant configuration, it is the identity of a resource in this deployment, and it
is read once in the receiver's entry point rather than inside a handler.

## Alarms

A receiver answering `accepted` says nothing about whether the work happened, so these are
the signals that matter. All of them publish to one SNS topic (`AlarmTopicArn` output).

| Alarm | Means |
|---|---|
| `work-queue-depth` | the dispatcher is behind |
| `work-queue-oldest-message` | a small number of messages that never drain — the same outage, invisible to a depth threshold |
| `core-dlq-depth` | a trigger could not be turned into a record. Replay by re-fetching |
| `handler-dlq-depth` | a record was read but the handler could not act on it. Replay by re-running |
| `receiver-throttles` | the receiver is answering 429. Those webhooks are gone, and sustained failures risk Heartland disabling the endpoint |
| `waf-blocked-requests` | per-IP rate limiting is firing. This is the alarm that should trip *instead of* `receiver-throttles` during a flood |

## Usage

```ts
new WebhookPipelineStack(app, 'ClutchWebhooks', {
  env: { account, region: 'us-east-1' },
  tenantIds: ['bamherndon'],
  receiver: { code: lambda.Code.fromAsset(receiverDist), handler: 'receiver.handler' },
  dispatcher: { code: lambda.Code.fromAsset(dispatcherDist), handler: 'dispatcher.handler' },
});
```

And in the receiver's Lambda entry point, at module scope:

```ts
const publisher = SqsEventPublisher.fromEnvironment();
```

## Assumptions about code that does not exist yet

Neither Lambda bundle exists: the receiver's entry point is issue #30 and the dispatcher
is #17. So `LambdaSource` takes the code asset and handler string as parameters and this
package never reaches into either. What it assumes:

- A **receiver** handler behind a Function URL that reads `CLUTCH_WORK_QUEUE_URL` and
  `CLUTCH_CORE_DLQ_URL` — in practice by calling `SqsEventPublisher.fromEnvironment()` —
  and needs no other IAM permission from this stack than `sqs:SendMessage` on those two
  queues. A tenant's Heartland credentials are its own concern; when secret loading
  lands, the receiver's role will need a `grantRead`, and that is an additive change here.
- A **dispatcher** handler invoked by an SQS event source with `batchSize: 1`, which
  **throws** to fail a message so the redrive policy can move it to the handler DLQ.
  Returning normally on failure would silently acknowledge it.

The URL path segments are `transaction` and `item`, mapped to the Heartland event names
`sales_transaction_completed` and `item_created` in `HEARTLAND_EVENT_NAMES`. Registering
the URLs with Heartland is not done here — the predecessor used a CloudFormation custom
resource for that and it is not ported yet.

## Development

```bash
npm install                    # at the repo root; workspaces hoist node_modules
npm run build                  # at the repo root — lint + test + tsc, every package
```

This package compiles against `heartland-webhooks-core`'s `dist`, so build from the repo
root: npm orders workspace scripts topologically and the declared dependency puts core
first.

```bash
cd heartland-webhooks-infrastructure
npm run build                  # lint + test + tsc (needs core's dist to exist)
npm test                       # jest with coverage
npm run synth                  # cdk synth with placeholder Lambda code
npx jest tests/webhook-queues.test.ts
```

**Nothing here deploys or calls AWS.** `cdk synth` and `aws-cdk-lib/assertions` are the
whole verification story, which is why the assertions are as specific as they are: a
stack has no other way to be tested. `npm run synth` passes
`-c allowPlaceholderCode=true`, which substitutes inline code that throws; a bare
`cdk deploy` refuses rather than putting a stub in front of Heartland.

Jest runs with `maxWorkers: 1`. Every suite loads `aws-cdk-lib`, which is large enough
that parallel workers exhaust memory and fail with a bare `Killed` and no failing test.
