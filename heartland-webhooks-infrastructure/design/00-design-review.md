# 00 — Design review: structure, public interface, and flow

## a) Introduction

`heartland-webhooks-infrastructure` is the deployment side of the Clutch
webhook pipeline. Two kinds of thing ship in one package because they are two
halves of one decision: **CDK constructs** that synthesize the work queue,
both dead-letter queues, the receiver and dispatcher Lambdas, the
CloudFront/WAF edge in front of the receiver, and the alarms; and **runtime
code the receiver loads** — the SQS-backed `EventPublisher` and the
environment-variable contract it reads. The runtime half cannot live in
`heartland-webhooks-core`, which has zero runtime dependencies by decision,
and it belongs next to the stack that creates the queues it writes to.

`createApp` ([ADR-0001](adr/0001-two-environments-one-account.md)) builds two
stacks, `live` and `shadow`, from the same construct definitions, both in
whatever AWS account `CDK_DEFAULT_ACCOUNT` resolves to today. `environment` is
a required prop with no default on `WebhookPipelineProps` and
`WebhookPipelineStackProps`, threaded into the webhook URL, the reserved
Heartland secret path, and both Lambdas' environment variables — see ADR-0001
for the full reasoning and `design/README.md` for what this package does and
does not own.

**Nothing in this package has ever been deployed.** `cdk synth` plus
`aws-cdk-lib/assertions` are the entire verification story; `npm run synth`
only works with placeholder Lambda code because neither the receiver's entry
point nor the dispatcher package exists yet, and `cdk deploy` refuses a
placeholder bundle rather than putting a stub in front of Heartland.

## b) Public interfaces

<!-- interfaces:start -->

Everything exported from `src/index.ts`, split by role: enumerations and
plain data that flow through the system (**models**); the classes and
functions a caller invokes to get the pipeline built (**contract of the
component**); and the configuration a caller must supply before any of that
contract can run (**incoming interfaces**).

### b.a) Models

The environment enumeration, the webhook-event enumeration, and the data a
caller reads back out — none of these carry behavior of their own:

```ts
type ClutchEnvironment = 'live' | 'shadow';
const CLUTCH_ENVIRONMENTS: readonly ClutchEnvironment[]; // ['live', 'shadow']
const CLUTCH_ENVIRONMENT_ENV: string; // 'CLUTCH_ENVIRONMENT' — the env var both Lambdas receive

type WebhookEvent = 'transaction' | 'item';
const WEBHOOK_EVENTS: readonly WebhookEvent[]; // ['transaction', 'item']
const HEARTLAND_EVENT_NAMES: Record<WebhookEvent, string>;
// { transaction: 'sales_transaction_completed', item: 'item_created' }

interface WebhookEndpoint {
  tenantId: string;
  event: WebhookEvent;
  environment: ClutchEnvironment;
  heartlandEventName: string;
  path: string; // /<tenantId>/<event>/<environment>
  url: string;  // the full URL to register with Heartland
}
```

Thrown across the publishing boundary rather than returned:

```ts
class PublishFailedError extends Error {
  readonly queueUrl: string;
  readonly target: 'work queue' | 'core DLQ';
  readonly idempotencyKey: string | undefined;
  readonly cause: unknown;
}
```

### b.b) Contract of the component

The constructs a caller assembles the pipeline from, and the stack that holds
one environment's worth of them:

```ts
class WebhookPipelineStack extends Stack {
  readonly pipeline: WebhookPipeline;
  constructor(scope: Construct, id: string, props: WebhookPipelineStackProps);
}

class WebhookPipeline extends Construct {
  readonly environment: ClutchEnvironment;
  readonly queues: WebhookQueues;
  readonly receiver: lambda.Function;
  readonly receiverFunctionUrl: lambda.FunctionUrl;
  readonly dispatcher: lambda.Function;
  readonly edge?: ReceiverEdge;
  readonly alarmTopic: sns.ITopic;
  readonly alarms: cloudwatch.Alarm[];
  readonly heartlandSecret: secretsmanager.Secret;
  readonly endpoints: WebhookEndpoint[];
  constructor(scope: Construct, id: string, props: WebhookPipelineProps);
}

class WebhookQueues extends Construct {
  readonly workQueue: sqs.Queue;
  readonly handlerDeadLetterQueue: sqs.Queue;
  readonly coreDeadLetterQueue: sqs.Queue;
  readonly visibilityTimeout: Duration;
  readonly maxReceiveCount: number;
  constructor(scope: Construct, id: string, props: WebhookQueuesProps);
}

class ReceiverEdge extends Construct {
  readonly distribution: cloudfront.Distribution;
  readonly webAcl: wafv2.CfnWebACL;
  readonly webAclName: string;
  readonly rateLimit: number;
  readonly domainName: string;
  constructor(scope: Construct, id: string, props: ReceiverEdgeProps);
  metricBlockedRequests(): cloudwatch.Metric;
}
```

Webhook URL construction — pure string rules, free of any `aws-cdk-lib`
import, usable by anything that needs to build or validate a registered URL
without a `Stack`:

```ts
function webhookPath(tenantId: string, event: WebhookEvent, environment: ClutchEnvironment): string;
function webhookUrl(baseUrl: string, tenantId: string, event: WebhookEvent, environment: ClutchEnvironment): string;
function webhookEndpoints(
  baseUrl: string,
  tenantIds: readonly string[],
  environment: ClutchEnvironment,
  events?: readonly WebhookEvent[]
): WebhookEndpoint[];
function webhookEndpointsFrom(
  tenantIds: readonly string[],
  events: readonly WebhookEvent[],
  environment: ClutchEnvironment,
  urlFor: (tenantId: string, event: WebhookEvent) => string
): WebhookEndpoint[];
function tenantLogicalId(tenantId: string): string;
```

The environment helpers `webhookPath`/`webhookUrl` and the constructs above
build against:

```ts
function requireClutchEnvironment(environment: ClutchEnvironment): ClutchEnvironment;
function environmentLogicalId(environment: ClutchEnvironment): string; // 'live' -> 'Live'
function heartlandSecretPath(environment: ClutchEnvironment): string; // clutch/<environment>/heartland
```

The runtime half — the SQS-backed `EventPublisher` the receiver's entry point
loads at module scope, and the env-var contract that connects it to the queues
this package's constructs create:

```ts
class SqsEventPublisher implements EventPublisher { // EventPublisher from heartland-webhooks-core
  constructor(options: SqsEventPublisherOptions);
  static fromEnvironment(env?: NodeJS.ProcessEnv, client?: SqsSendClient): SqsEventPublisher;
  publish(message: QueueMessage): Promise<void>; // QueueMessage from heartland-webhooks-core
  park(trigger: ParkedTrigger): Promise<void>;   // ParkedTrigger from heartland-webhooks-core
}

const WORK_QUEUE_URL_ENV: string; // 'CLUTCH_WORK_QUEUE_URL'
const CORE_DLQ_URL_ENV: string;   // 'CLUTCH_CORE_DLQ_URL'
function publisherEnvironment(urls: PublisherQueueUrls): Record<string, string>;
function publisherUrlsFromEnvironment(env?: NodeJS.ProcessEnv): PublisherQueueUrls; // throws if either var is unset
```

### b.c) Incoming interfaces

What a caller must supply before any of the contract above can run. Every one
of these is a configuration object except `SqsSendClient`, which is the one
behavioral seam in the package — the slice of the AWS SDK's `SQSClient` that
`SqsEventPublisher` calls through, so a test can inject a fake and no test in
this repo makes a network call.

```ts
interface SqsSendClient {
  send(command: SendMessageCommand): Promise<unknown>; // SendMessageCommand from @aws-sdk/client-sqs
}

interface SqsEventPublisherOptions extends PublisherQueueUrls {
  client?: SqsSendClient; // defaults to a real SQSClient built from the ambient Lambda config
}

interface PublisherQueueUrls {
  workQueueUrl: string;
  coreDlqUrl: string;
}
```

What `WebhookPipeline` needs — `environment` and `tenantIds` have no default;
`receiver`/`dispatcher` describe a Lambda bundle this package does not own:

```ts
interface LambdaSource {
  code: lambda.Code;
  handler: string;
  runtime?: lambda.Runtime;      // defaults to Node 22
  timeout?: Duration;
  memorySize?: number;
  environment?: Record<string, string>; // merged with what this package injects
  description?: string;
}

interface WebhookPipelineAlarmOptions {
  topic?: sns.ITopic;             // one is created if none is supplied
  queueDepthThreshold?: number;   // default 100
  oldestMessageAge?: Duration;    // default 15 minutes
  blockedRequestsThreshold?: number; // default 100
}

interface WebhookPipelineProps {
  environment: ClutchEnvironment;        // required, no default
  tenantIds: readonly string[];          // required, validated
  events?: readonly WebhookEvent[];      // default: every WEBHOOK_EVENTS entry
  receiver: LambdaSource;
  dispatcher: LambdaSource;
  receiverReservedConcurrency?: number;  // default 10; 0 is the off switch
  batchSize?: number;                    // default 1
  reportBatchItemFailures?: boolean;     // forced on when batchSize > 1
  visibilityTimeout?: Duration;          // must exceed the dispatcher timeout
  maxReceiveCount?: number;              // default 5
  edge?: { enabled?: boolean; rateLimit?: number; rateLimitWindow?: number };
  allowDirectFunctionUrlAccess?: boolean; // default false — migration-only hole
  alarms?: WebhookPipelineAlarmOptions;
}

interface WebhookPipelineStackProps extends StackProps, WebhookPipelineProps {}

interface WebhookQueuesProps {
  dispatcherTimeout: Duration;            // required — the invariant this construct protects
  visibilityTimeout?: Duration;           // must exceed dispatcherTimeout
  maxReceiveCount?: number;               // default 5
  retentionPeriod?: Duration;             // default 4 days
  deadLetterRetentionPeriod?: Duration;   // default 14 days
}

interface ReceiverEdgeProps {
  functionUrl: lambda.IFunctionUrl;       // must be AWS_IAM-authenticated
  signRequests?: boolean;                 // default true
  rateLimit?: number;                     // default 300, floor 100
  rateLimitWindow?: number;               // default 300; one of 60, 120, 300, 600
  comment?: string;
  webAclName?: string;                    // default '<stackName>-receiver'
}
```

<!-- interfaces:end -->

## c) Class diagram

```mermaid
classDiagram
    class ClutchEnvironment {
        <<type>>
        live
        shadow
    }

    class WebhookPipelineStack {
        +pipeline WebhookPipeline
    }
    class WebhookPipeline {
        +environment ClutchEnvironment
        +queues WebhookQueues
        +receiver Receiver
        +receiverFunctionUrl FunctionUrl
        +dispatcher Dispatcher
        +edge ReceiverEdge
        +heartlandSecret Secret
        +endpoints WebhookEndpoint
        +alarmTopic Topic
        +alarms Alarm
    }
    class WebhookQueues {
        +workQueue Queue
        +handlerDeadLetterQueue Queue
        +coreDeadLetterQueue Queue
        +visibilityTimeout Duration
        +maxReceiveCount number
    }
    class ReceiverEdge {
        +distribution Distribution
        +webAcl CfnWebACL
        +webAclName string
        +rateLimit number
        +domainName string
        +metricBlockedRequests() Metric
    }
    class Receiver {
        <<lambda.Function>>
    }
    class Dispatcher {
        <<lambda.Function>>
    }
    class WebhookEndpoint

    class SqsEventPublisher {
        +publish(message) Promise~void~
        +park(trigger) Promise~void~
    }
    class EventPublisher {
        <<interface>>
    }

    WebhookPipelineStack ..> ClutchEnvironment : environment required prop
    WebhookPipelineStack *-- WebhookPipeline : builds one Pipeline child
    WebhookPipeline ..> ClutchEnvironment : environment required prop
    WebhookPipeline *-- WebhookQueues : Queues
    WebhookPipeline *-- Receiver : Receiver
    WebhookPipeline *-- Dispatcher : Dispatcher
    WebhookPipeline o-- ReceiverEdge : Edge, present unless edge.enabled is false
    WebhookPipeline --> WebhookEndpoint : builds one per tenant per event
    ReceiverEdge --> Receiver : fronts its Function URL
    Dispatcher --> WebhookQueues : SQS event source on workQueue
    SqsEventPublisher ..|> EventPublisher : implements
```

## d) Class diagram description

The diagram has two halves that do not touch each other, matching the
package's own split in (a): a **synthesis-time construct tree** (everything
above `SqsEventPublisher`) and a **runtime publishing class** that the
receiver's Lambda loads after the construct tree has already been turned into
CloudFormation. Nothing in the construct tree holds a reference to
`SqsEventPublisher`, and nothing in `SqsEventPublisher` imports from the
construct tree — they meet only through the env var names in
`publisherEnvironment`/`publisherUrlsFromEnvironment`.

**`ClutchEnvironment`** is `'live' | 'shadow'`. It is a required prop,
without a default, on exactly two things: `WebhookPipelineStackProps` and
`WebhookPipelineProps`. It is **not** a prop of `WebhookQueuesProps` or
`ReceiverEdgeProps` — those two constructs take no environment argument at
all. They are scoped to one environment only because `WebhookPipeline`
constructs one of each per environment and nests them under itself; nothing
stops a caller from instantiating `WebhookQueues` or `ReceiverEdge` directly
without an environment in scope. `WebhookPipeline` is where the prop is
actually spent: it threads `environment` into the webhook URL
(`buildEndpoints`), the reserved Heartland secret path
(`heartlandSecretPath`), the `CLUTCH_ENVIRONMENT` variable on both Lambdas,
and — one level up, in `WebhookPipelineStack` — the `clutch:environment`
stack tag.

**`WebhookPipelineStack`** is a thin `Stack` subclass: it tags itself and
constructs exactly one `WebhookPipeline` child named `Pipeline`. `createApp`
instantiates this class once per entry in `CLUTCH_ENVIRONMENTS`, so two
stacks, never two `Pipeline`s in one stack.

**`WebhookPipeline`** is the construct everything else nests under. It
validates its own props (`requireClutchEnvironment`, the
`batchSize`/`reportBatchItemFailures` consistency check), builds the
Heartland secret at the reserved path, builds the receiver and dispatcher
`lambda.Function`s and wires the SQS event source and IAM grants between them
and `WebhookQueues`, builds the receiver's Function URL and (conditionally)
`ReceiverEdge` in front of it, builds the registered `WebhookEndpoint` list,
and builds the alarms and CloudFormation outputs. It holds no reference to any
other environment's resources — `createApp` calls its constructor once per
loop iteration with a fresh `LambdaSource` each time.

**`WebhookQueues`** holds the work queue and both DLQs and owns the one
invariant that only it can check: the resolved `visibilityTimeout` must
exceed the dispatcher's timeout, because it is the only construct that is
handed `dispatcherTimeout` directly rather than an `IFunction` (which does not
expose its own timeout). The two DLQs are asymmetric and that asymmetry is
built here, not configured later: `coreDeadLetterQueue` has no redrive policy
— nothing *consumes* the receiver's side of the pipeline, so SQS has no
delivery count to act on, and only `EventPublisher.park`, called by the
receiver at runtime, ever writes to it. `handlerDeadLetterQueue` is wired as
`workQueue`'s `deadLetterQueue` target with `maxReceiveCount` deliveries, so
SQS fills it automatically once the dispatcher has failed a message enough
times.

**`ReceiverEdge`** is the CloudFront distribution and WAF Web ACL in front of
the receiver's Function URL. It enforces `us-east-1` at synthesis (a
CLOUDFRONT-scoped Web ACL is a global resource that only exists there) and
validates the rate-limit inputs WAF itself would otherwise reject deep into a
deploy. Its one rule is a per-IP rate limit — the *primary* defence against a
flood, with the receiver's reserved concurrency as the backstop rather than
the other way round: a concurrency cap 429s indiscriminately, including
Heartland's own retries, and Heartland disables an endpoint that keeps
failing; a per-IP rule blocks only the flooding address and leaves Heartland
alone. `signRequests` (default true) is what makes that rule unavoidable —
origin access control signs CloudFront's requests with SigV4, which only
verifies against a Function URL on `AWS_IAM` auth, so the WAF rule cannot be
bypassed by posting to the Function URL directly unless
`allowDirectFunctionUrlAccess` turns that off for a migration window.

**`Receiver`** and **`Dispatcher`** are plain `lambda.Function`s —
`WebhookPipeline` builds both from the `LambdaSource` it is given rather than
owning any code of its own. The dispatcher is wired to the work queue through
an `SqsEventSource` at `batchSize` (default 1); above 1,
`reportBatchItemFailures` becomes mandatory because one failing message in a
larger batch would otherwise redeliver every message in it.

**`WebhookEndpoint`** is the data `WebhookPipeline.endpoints` and the
`webhookEndpoints*` functions produce — one per tenant per event, carrying
the URL to register with Heartland. It crosses out of this package as a
`CfnOutput` and into whatever process registers webhook URLs, which is not
implemented here.

**`SqsEventPublisher`** implements `EventPublisher` (defined in
`heartland-webhooks-core`) and is the one class in this package that talks to
AWS at runtime rather than at synthesis time. It sends to exactly the two
queue URLs `WebhookQueues` creates, read back through
`publisherUrlsFromEnvironment` rather than passed in directly — the same env
var names `WebhookPipeline` writes via `publisherEnvironment` when it builds
the receiver's `Function`. `SqsSendClient` is the narrow seam
(`SendMessageCommand => Promise<unknown>`) every test in this package injects
instead of a real `SQSClient`.

**Left out of the diagram for readability**: `PublishFailedError` is data
thrown across the publishing boundary, documented in (b) rather than drawn as
a collaborator; `webhookPath`/`webhookUrl`/`tenantLogicalId` and
`requireClutchEnvironment`/`environmentLogicalId`/`heartlandSecretPath` are
stateless string functions consumed by `WebhookPipeline.buildEndpoints` and by
the Heartland-secret and stack-naming logic, not objects with their own
state; every `*Props`/`*Options` interface is a configuration bag documented
under incoming interfaces in (b), not a collaborator in its own right.

## e) Sequence diagram — synthesis, not a request

This is a **synthesis-time** story. Nothing in this package answers an HTTP
request or reads a queue at runtime beyond the one class noted inline below
— every invariant described here is checked when `cdk synth` runs (directly,
or through `npm run synth`, which passes `-c allowPlaceholderCode=true`) and
never checked again, because nothing in this package is deployed. The actor
is the CDK CLI, not Heartland; the thing being produced is a CloudFormation
template, not a response body. `createApp` itself is not exported from
`src/index.ts` — it is this package's own CDK app entry point
(`cdk.json` points at `src/app.ts`), the one real caller of the public
contract in (b) today.

```mermaid
sequenceDiagram
    actor Dev as cdk synth
    participant App as createApp
    participant Stack as WebhookPipelineStack
    participant Pipeline as WebhookPipeline
    participant Queues as WebhookQueues
    participant Edge as ReceiverEdge
    participant Tmpl as CloudFormation template

    Dev->>App: createApp(context)
    note right of App: everything below runs once per entry in<br/>CLUTCH_ENVIRONMENTS (live, shadow) with no<br/>object shared between the two iterations -<br/>that absence of sharing is the isolation ADR-0001 relies on

    App->>App: compute both stack names, assertDistinctStackNames
    alt live and shadow would deploy under the same stack name
        App--xDev: throw - synthesis stops before either stack is built
    else names distinct
        loop for each environment in CLUTCH_ENVIRONMENTS
            App->>App: lambdaSource(app, 'receiver'), lambdaSource(app, 'dispatcher')
            alt no -c receiverAssetPath / dispatcherAssetPath and no allowPlaceholderCode
                App--xDev: throw - refuses to synthesize a stub in front of Heartland
            else asset path supplied, or placeholder explicitly allowed
                note right of App: placeholder code adds an Annotations warning<br/>instead of failing synthesis - it is allowed, not silent
                App->>Stack: new WebhookPipelineStack(app, stackName, props)
                Stack->>Stack: Tags.of(this).add('clutch:environment', environment)
                Stack->>Pipeline: new WebhookPipeline(this, 'Pipeline', props)
                Pipeline->>Pipeline: requireClutchEnvironment(props.environment)
                alt batchSize > 1 and reportBatchItemFailures is explicitly false
                    Pipeline--xStack: throw - one failed message would redeliver the whole batch
                else batch configuration consistent
                    Pipeline->>Queues: new WebhookQueues(this, 'Queues', { dispatcherTimeout, visibilityTimeout, maxReceiveCount })
                    alt visibilityTimeout supplied and <= dispatcherTimeout
                        Queues--xPipeline: throw - SQS could redeliver while the first attempt is still running
                    else timeout valid, or derived as 6x dispatcherTimeout capped at 12h
                        Queues-->>Pipeline: workQueue, handlerDeadLetterQueue, coreDeadLetterQueue
                        note right of Queues: coreDeadLetterQueue has no redrive policy -<br/>only EventPublisher.park writes there, at runtime.<br/>handlerDeadLetterQueue is workQueue's redrive<br/>target, filled by SQS after maxReceiveCount tries
                    end
                    Pipeline->>Pipeline: create heartlandSecret at clutch/<environment>/heartland
                    Pipeline->>Pipeline: create Receiver Function, grant sendMessage on workQueue + coreDeadLetterQueue, grant secret read
                    Pipeline->>Pipeline: create Dispatcher Function, addEventSource(SqsEventSource(workQueue, batchSize, reportBatchItemFailures))
                    Pipeline->>Pipeline: receiver.addFunctionUrl(authType: AWS_IAM if edge enabled, else NONE)
                    alt edge.enabled (default true)
                        Pipeline->>Edge: new ReceiverEdge(this, 'Edge', { functionUrl, rateLimit, rateLimitWindow, signRequests })
                        alt stack region is resolved and is not us-east-1
                            Edge--xPipeline: throw - a CLOUDFRONT-scoped Web ACL only exists there
                        else rateLimit below 100, or rateLimitWindow not one of 60/120/300/600
                            Edge--xPipeline: throw
                        else inputs valid
                            Edge-->>Pipeline: distribution, webAcl, domainName
                        end
                    else edge disabled
                        note right of Pipeline: Function URL stays on authType NONE -<br/>no WAF rule in front of it at all
                    end
                    Pipeline->>Pipeline: buildEndpoints - validate tenantIds/events/environment, one WebhookEndpoint per tenant per event
                    Pipeline->>Pipeline: addAlarms (6 with an edge, 5 without), addOutputs
                    Pipeline-->>Stack: constructed
                end
            end
        end
        App-->>Dev: App holding both stacks
        Dev->>Tmpl: app.synth()
        Tmpl-->>Dev: ClutchWebhooksLive and ClutchWebhooksShadow templates
    end
```

Two things this diagram does not show, because they are checked across both
stacks rather than inside either one's construction:

- **Cross-environment IAM isolation** is not a step in this flow — it is a
  property asserted afterward, in `tests/isolation.test.ts`, by synthesizing
  both stacks in one `App` and walking every `AWS::IAM::Policy` resource in
  both templates for a grant whose ARN or name carries the other
  environment's identity, a wildcard `sqs:`/`secretsmanager:` resource, a
  CloudFormation dependency between the stacks, or an `Fn::ImportValue`. It
  matters precisely because both environments share one AWS account
  (ADR-0001): there is no account boundary to make a copy-pasted grant
  structurally impossible, so the test is the actual guarantee, not the
  naming convention by itself.
- **The runtime side.** This diagram ends at a CloudFormation template.
  `SqsEventPublisher.fromEnvironment()`, called once at module scope in the
  receiver's (not yet written) entry point, is a separate, later, repeated
  invocation per deployed Lambda cold start — not part of any synthesis run.
