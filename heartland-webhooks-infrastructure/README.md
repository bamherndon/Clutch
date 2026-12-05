# heartland-webhooks-infrastructure

**[Design review: structure, public interface, and flow](design/00-design-review.md)**
— the public interface, class diagram, and synthesis-time sequence diagram that a
reviewer can read instead of the code.

The deployment side of the Clutch webhook pipeline: the work queue, both dead-letter
queues, the receiver's throttling, the alarms, the SQS-backed `EventPublisher`, and
webhook URL construction — deployed as **two fully isolated environments, `live` and
`shadow`, in one AWS account** ([#45](https://github.com/bamherndon/Clutch/issues/45),
[design/adr/0001](design/adr/0001-two-environments-one-account.md)).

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
  app.ts                        CDK app entry (cdk.json points here); builds live + shadow
  clutch-environment.ts         the ClutchEnvironment type and every environment-qualified name
  webhook-url.ts                tenant-id + event + environment → URL. Pure string rules
  constructs/
    webhook-queues.ts           work queue + both DLQs + the visibility-timeout invariant
    receiver-edge.ts            CloudFront + WAF per-IP rate limiting
    webhook-pipeline.ts         both Lambdas, the event source, the Heartland secret, the alarms
  stacks/
    webhook-pipeline-stack.ts   a stack holding one environment's pipeline
  publishing/
    environment.ts              the queue-URL env var names, written and read from one place
    sqs-event-publisher.ts      the SQS-backed EventPublisher
```

The CDK app entry is `src/app.ts` rather than the conventional `bin/`, so one
`tsconfig.json` with `rootDir: src` typechecks everything the package ships — including
the entry point, which is the file most likely to break a deploy.

## Two environments, one account

`createApp` builds two stacks, `ClutchWebhooksLive` and `ClutchWebhooksShadow`, from the
same construct definitions — never two copies of the wiring. Both deploy to the same AWS
account today (whatever `CDK_DEFAULT_ACCOUNT` resolves to, or a `-c
liveAccountId=…`/`-c shadowAccountId=…` override per environment), and both run the same
Lambda bundle: #45 is explicit that `live` and `shadow` must not diverge in handler code,
only in isolation. The full reasoning, including why one account rather than two, and what
moving `shadow` to its own account later actually requires, is
[design/adr/0001](design/adr/0001-two-environments-one-account.md).

**Every environment-qualified name lives in `src/clutch-environment.ts`.**
`ClutchEnvironment` is `'live' | 'shadow'`, and `environment` is a required prop on
`WebhookPipelineProps` with no default — a resource cannot be declared in this construct
without knowing which environment it belongs to. Where a name can be left CDK-generated
(the queues, both DLQs, the Lambda functions themselves) it is, because a generated name is
already stack-scoped and therefore unique per environment for free. Only names a human or
an external system reads literally carry the environment explicitly:

| What | Where the environment appears |
| --- | --- |
| Webhook URL | `/<tenantId>/<event>/<environment>` — trailing, not leading, so core's `fromPathSegment(0)` resolver still reads the tenant id from segment 0 |
| Heartland secret | `clutch/<environment>/heartland` (`heartlandSecretPath`) |
| Web ACL | `<stackName>-receiver`, and the stack name is `ClutchWebhooks<Live\|Shadow>` |
| Every alarm | `<stackName>-<alarm>`, same reasoning |
| Both Lambdas | a `CLUTCH_ENVIRONMENT` environment variable — **this is how you tell from a log line which environment you are reading** |
| Every resource | a `clutch:environment` stack tag, visible in the console without reading a name |

**How isolation is actually verified, not just named.** `tests/isolation.test.ts`
synthesizes both stacks in one `App` — the only test file in this package that does — and
asserts: no IAM policy in either stack grants a resource whose ARN carries the other
environment's identity; no `sqs:`/`secretsmanager:` grant has a wildcard `Resource`;
neither stack has a CloudFormation dependency on the other and neither template contains
`Fn::ImportValue`; and the secret path, Web ACL name, every alarm name, and the webhook URL
for the same tenant and event all differ between the two. What it cannot verify: anything
outside CloudFormation's model, such as a human with console access or a role created by
hand.

**Deploying either one.** Neither Lambda bundle exists yet (see below), so there is nothing
to `cdk deploy` today. Once both exist:

```bash
npx cdk deploy ClutchWebhooksLive \
  -c receiverAssetPath=../path/to/receiver/dist -c dispatcherAssetPath=../path/to/dispatcher/dist

npx cdk deploy ClutchWebhooksShadow \
  -c receiverAssetPath=../path/to/receiver/dist -c dispatcherAssetPath=../path/to/dispatcher/dist
```

Each deploy's `HeartlandSecretArn` output names the secret to populate with that
environment's Heartland credentials — `shadow`'s with a non-production Heartland instance
or at minimum a distinct tenant id, never `live`'s. Nothing in this stack can do that
population for you; it is deliberately out of band (see "Assumptions" below).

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

**Webhook URLs are built from tenant ids and environments, never accepted as text.** There
is no function here that takes a finished webhook URL. `webhookPath(tenantId, event,
environment)` validates both the tenant and the environment and returns
`/<tenantId>/<event>/<environment>`; `webhookUrl(base, …)` additionally requires the base
to be a bare `https://host`, because a path on the base would push the tenant off segment 0
where core's default `fromPathSegment(0)` resolver reads it. All three segments reject a
missing, empty, uppercased, slash-bearing, or otherwise malformed value — the environment
has no default, for the same reason the tenant id never did: a webhook registration cannot
be pointed at the wrong environment by editing one other segment, because this one is
always there.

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
new WebhookPipelineStack(app, 'ClutchWebhooksLive', {
  env: { account, region: 'us-east-1' },
  environment: 'live',
  tenantIds: ['bamherndon'],
  receiver: { code: lambda.Code.fromAsset(receiverDist), handler: 'receiver.handler' },
  dispatcher: { code: lambda.Code.fromAsset(dispatcherDist), handler: 'dispatcher.handler' },
});
```

`createApp()` does this twice — once per `ClutchEnvironment` — which is what `src/app.ts`
actually runs. `environment` has no default on purpose; see "Two environments, one
account" above.

And in the receiver's Lambda entry point, at module scope:

```ts
const publisher = SqsEventPublisher.fromEnvironment();
```

## Assumptions about code that does not exist yet

The receiver's entry point is issue #30 and the dispatcher is #17 — neither exists, so
`LambdaSource` takes the code asset and handler string as parameters and this package never
reaches into either. (The first real *handler* does exist now —
[`heartland-webhooks-logging-handler`](../heartland-webhooks-logging-handler/), closing
#44 — but it is invoked by the dispatcher bundle, which this package still only references
by asset path; nothing here imports it.) What this package assumes once both bundles exist:

- A **receiver** handler behind a Function URL that reads `CLUTCH_WORK_QUEUE_URL` and
  `CLUTCH_CORE_DLQ_URL` — in practice by calling `SqsEventPublisher.fromEnvironment()` —
  and needs no other IAM permission from this stack than `sqs:SendMessage` on those two
  queues plus `secretsmanager:GetSecretValue` on its own environment's Heartland secret
  (`HeartlandSecretArn`, already granted). Nothing populates that secret with real
  credentials yet, and nothing builds a `TenantConfig.getToken` from it — that is
  additive work for whichever change wires up the real receiver.
- A **dispatcher** handler invoked by an SQS event source with `batchSize: 1`, which
  **throws** to fail a message so the redrive policy can move it to the handler DLQ.
  Returning normally on failure would silently acknowledge it.
- Both Lambdas read `CLUTCH_ENVIRONMENT` if they want to say which environment they are
  running in — in a log line, say. Nothing requires it; it is set so the option exists.

The URL path segments are `transaction` and `item`, mapped to the Heartland event names
`sales_transaction_completed` and `item_created` in `HEARTLAND_EVENT_NAMES`, followed by
the environment segment. Registering the URLs with Heartland is not done here — the
predecessor used a CloudFormation custom resource for that and it is not ported yet.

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
`cdk deploy` refuses rather than putting a stub in front of Heartland. It produces **two**
stacks, `ClutchWebhooksLive` and `ClutchWebhooksShadow`; pass a stack name
(`npx cdk synth ClutchWebhooksLive -c allowPlaceholderCode=true`) to see one template
without the other.

Jest runs with `maxWorkers: 1`. Every suite loads `aws-cdk-lib`, which is large enough
that parallel workers exhaust memory and fail with a bare `Killed` and no failing test.
Unlike every other package in this repo, that `1` is hardcoded rather than read from
`CLUTCH_JEST_WORKERS` — measured: one extra worker here costs roughly 450 MiB, versus
60-140 MiB elsewhere, because each worker pays the `aws-cdk-lib` cost again. See
[ADR-0010](../design/adr/0010-serialized-test-runs.md).

### Testing this package

Prefer the queued form over a bare `npm test`:

```bash
npm run test:queued -w heartland-webhooks-infrastructure    # from the repo root
# or, from this directory:
npm run test:queued
```

It submits `npm test` to `scripts/test-runner.sh`, which takes an exclusive, repo-wide lock
first — so it queues behind another agent's build instead of competing with it for memory
(see [ADR-0010](../design/adr/0010-serialized-test-runs.md)). Every package in this repo
exposes `test:queued` under the same name for the same reason.
