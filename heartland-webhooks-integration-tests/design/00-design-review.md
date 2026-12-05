# 00 — Design review: structure, public interface, and flow

## a) Introduction

`heartland-webhooks-integration-tests` is a test harness that exercises a
**deployed** Clutch stack rather than a mock. Every other package in this
repo is unit-tested against a fake; this package's tests send real HTTP
requests to a real webhook endpoint, read real SQS queues, and read real
CloudWatch Logs, against whichever CloudFormation stack `CLUTCH_STACK_NAME`
names.

It ships two independent test tiers, deliberately not one:

- `tests/unit/` — pure logic (the shadow guard's refusal path, stack-output
  lookups, the polling helper's timeout behaviour, envelope construction).
  No AWS, no network. Run as `test:unit`, the only script this package's own
  `build` chains, and therefore the only one `npm run build` at the repo
  root ever reaches.
- `tests/integration/` — the real thing, run as `test:integration`. It
  talks to AWS and to a real (non-production) Heartland tenant.

There is no plain `test` script. Every other package in this repo gets a
hermetic `npm run build` for free because its `build` script chains
`lint && test && tsc` against mocks only; this package cannot make that
same promise about a script literally named `test`, so it does not define
one — `npm test` here prints "Missing script" and nothing else happens.
`test:integration` is reachable only by a human running it directly.

Around that harness, the package owns: resolving which stack is under test
and refusing to proceed against anything not tagged `shadow` (`shadow/`),
reading the stack's own outputs and resources rather than hand-typed
identifiers (`shadow/`), posting a trigger the way Heartland would
(`trigger.ts`), building envelopes from core's own queue-message shape for
the tests that write to the work queue directly (`envelopes.ts`), polling
for an eventually-consistent effect with a named timeout (`polling.ts`),
reading SQS and CloudWatch Logs as test assertions (`sqs.ts`,
`cloudwatch-logs.ts`), breaking and restoring a Heartland credential for
one test (`secrets.ts`), and turning a one-time observed Heartland response
into a permanent core fixture (`fixture-capture.ts`).

It contains no business logic, no receiver, no dispatcher, and no CDK
construct. Everything it imports from `heartland-webhooks-core` and
`heartland-webhooks-infrastructure` comes through their published
`index.ts` entrypoints.

## b) Public interfaces

<!-- interfaces:start -->

Everything exported from `src/index.ts`, split by role: data this package
reads or builds (**models**), the behaviour it exposes for a test file to
call (**contract of the component**), and what a test file must supply or
inject to reach that behaviour (**incoming interfaces**).

### b.a) Models

Configuration and fixture data, read from the environment:

```ts
interface ShadowFixture {
  tenantId: string;
  recordId: number;
}

interface ShadowHeartlandCredentials {
  baseUrl: string;
  token: string;
}
```

Stack data, read fresh off CloudFormation on every run — never cached,
never hand-typed:

```ts
type StackOutputs = Record<string, string>;
type StackTags = Record<string, string>;

interface DescribedStack {
  outputs: StackOutputs;
  tags: StackTags;
}

const ENVIRONMENT_TAG_KEY = 'clutch:environment';
const REQUIRED_ENVIRONMENT = 'shadow';
```

Request and poll shapes:

```ts
interface WebhookResponse {
  httpStatus: number;
  body: Record<string, unknown>;
}

interface PollOptions {
  description: string;
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface SyntheticMessageInput {
  eventType: QueueEventType;
  tenantId: string;
  recordId: number;
  record: Record<string, unknown>;
}
```

Fixture-capture results:

```ts
interface CapturedFixture {
  _capturedAt: string;
  _source: string;
  _note: string;
  record: unknown;
}

interface CaptureResult {
  path: string;
  written: boolean;
  reason: string;
}
```

Error types — each names exactly what is wrong and fails immediately,
never a hang and never a generic AWS SDK stack trace:

```ts
class MissingConfigError extends Error {
  constructor(variable: string, why: string);
}

class StackNotFoundError extends Error {
  constructor(name: string);
}

class MissingStackOutputError extends Error {
  constructor(message: string);
}

class ShadowGuardError extends Error {
  constructor(message: string);
}

class PollTimeoutError extends Error {
  constructor(description: string, timeoutMs: number, lastReason?: string);
}
```

### b.b) Contract of the component

Configuration — everything this package reads from the environment, in one
place:

```ts
function stackName(): string;                                   // throws MissingConfigError
function region(): string;                                      // defaults to 'us-east-1'
function shadowTransactionFixture(): ShadowFixture;              // throws MissingConfigError
function shadowHeartlandCredentials(): ShadowHeartlandCredentials; // throws MissingConfigError
```

AWS SDK client factories — one per service this package touches, all
region-aware the same way, all using the default credential provider chain:

```ts
function cloudFormationClient(): CloudFormationClient;
function cloudWatchLogsClient(): CloudWatchLogsClient;
function lambdaClient(): LambdaClient;
function sqsClient(): SQSClient;
function secretsManagerClient(): SecretsManagerClient;
```

The shadow guard:

```ts
function assertShadowEnvironment(tags: StackTags): void;          // throws ShadowGuardError
function resolveShadowStack(
  name: string,
  client?: CloudFormationClient
): Promise<DescribedStack>;                                       // throws StackNotFoundError, ShadowGuardError
```

Stack inspection underneath the guard:

```ts
function describeStack(
  name: string,
  client?: CloudFormationClient
): Promise<DescribedStack>;                                       // throws StackNotFoundError
function fetchStackOutputs(
  name: string,
  client?: CloudFormationClient
): Promise<StackOutputs>;
function requireOutput(outputs: StackOutputs, key: string, why: string): string; // throws MissingStackOutputError
function findResourceByLogicalIdFragment(
  stackName: string,
  resourceType: string,
  logicalIdFragment: string,
  client?: CloudFormationClient
): Promise<StackResourceSummary>;                                 // throws MissingStackOutputError
```

Named stack-output and stack-resource lookups, each a typed accessor over
`StackOutputs` or the stack's resources:

```ts
function workQueueUrl(outputs: StackOutputs): string;
function coreDeadLetterQueueUrl(outputs: StackOutputs): string;
function handlerDeadLetterQueueUrl(outputs: StackOutputs): string;
function heartlandSecretArn(outputs: StackOutputs): string;
function webhookUrl(outputs: StackOutputs, tenantId: string, event: WebhookEvent): string;

function functionNameFor(
  stackName: string,
  constructId: 'Receiver' | 'Dispatcher',
  client?: CloudFormationClient
): Promise<string>;
function logGroupNameForFunction(functionName: string): string;
function receiverFunctionUrl(
  stackName: string,
  cfnClient?: CloudFormationClient,
  lambdaClient?: LambdaClient
): Promise<string>;
```

Driving the pipeline and polling for its effects:

```ts
function triggerBody(recordId: number): string;
function postTriggerBody(url: string, body: string): Promise<WebhookResponse>;
function postTrigger(url: string, recordId: number): Promise<WebhookResponse>;

function poisonEnvelope(): string;
function syntheticQueueMessage(input: SyntheticMessageInput): QueueMessage;

function pollUntil<T>(
  check: () => Promise<T | undefined>,
  options: PollOptions
): Promise<T>;                                                    // throws PollTimeoutError
function waitThenAssertAbsent<T>(
  check: () => Promise<T | undefined>,
  options: Pick<PollOptions, 'description' | 'sleep'> & { settleMs?: number }
): Promise<void>;
```

Reading the effects back:

```ts
function tryPurgeQueue(queueUrl: string, client: SQSClient): Promise<void>;
function sendRawMessage(queueUrl: string, body: string, client: SQSClient): Promise<void>;
function findMessage(
  queueUrl: string,
  predicate: (body: string) => boolean,
  client: SQSClient
): Promise<Message | undefined>;

function countLogLines(
  logGroupName: string,
  startTime: number,
  predicate: (message: string) => boolean,
  client: CloudWatchLogsClient
): Promise<number>;
function fetchLogMessages(
  logGroupName: string,
  startTime: number,
  client: CloudWatchLogsClient
): Promise<string[]>;
function findLogLine(
  logGroupName: string,
  startTime: number,
  predicate: (message: string) => boolean,
  client: CloudWatchLogsClient
): Promise<FilteredLogEvent | undefined>;
```

The deferred-credential and fixture-capture mechanisms:

```ts
function withBrokenSecret<T>(
  secretArn: string,
  client: SecretsManagerClient,
  run: () => Promise<T>
): Promise<T>;

function captureFixtureIfAbsent(
  name: string,
  record: unknown,
  source: string,
  fixturesDir?: string
): CaptureResult;
```

### b.c) Incoming interfaces

This package has no injected business-logic seam — it is a test harness,
not a library another package depends on. What a caller (a test file in
this same package) supplies or overrides is narrower, but real:

Every function above that touches AWS takes the relevant SDK client as an
**optional** parameter, defaulting to the real one `src/aws-clients.ts`
constructs:

```ts
// e.g.
function describeStack(name: string, client?: CloudFormationClient): Promise<DescribedStack>;
function findMessage(queueUrl: string, predicate: (body: string) => boolean, client: SQSClient): Promise<Message | undefined>;
```

That default/override pair is this package's whole injection seam: a unit
test passes a hand-built fake implementing just the one SDK method a
function calls (`send`), so `tests/unit/` never makes a network call, while
every integration test lets the default resolve to a real client.

The remaining supplied values are plain callbacks, not named interfaces:
the `predicate` a caller passes to `findMessage` / `countLogLines` /
`findLogLine`, the `check` a caller passes to `pollUntil` /
`waitThenAssertAbsent`, and the `sleep` / `now` a caller may pass through
`PollOptions` to make a timeout test deterministic without a real wait.

<!-- interfaces:end -->

## c) Class diagram

```mermaid
classDiagram
    class Config {
        +stackName() string
        +region() string
        +shadowTransactionFixture() ShadowFixture
        +shadowHeartlandCredentials() ShadowHeartlandCredentials
    }
    class AwsClients {
        +cloudFormationClient() CloudFormationClient
        +sqsClient() SQSClient
        +cloudWatchLogsClient() CloudWatchLogsClient
        +lambdaClient() LambdaClient
        +secretsManagerClient() SecretsManagerClient
    }
    class StackResolver {
        +describeStack(name, client) Promise~DescribedStack~
        +fetchStackOutputs(name, client) Promise~StackOutputs~
        +requireOutput(outputs, key, why) string
        +findResourceByLogicalIdFragment(stackName, type, fragment, client) Promise~StackResourceSummary~
    }
    class DescribedStack {
        +outputs StackOutputs
        +tags StackTags
    }
    class ShadowGuard {
        +resolveShadowStack(name, client) Promise~DescribedStack~
        +assertShadowEnvironment(tags) void
    }
    class ResourceNames {
        +workQueueUrl(outputs) string
        +coreDeadLetterQueueUrl(outputs) string
        +handlerDeadLetterQueueUrl(outputs) string
        +heartlandSecretArn(outputs) string
        +webhookUrl(outputs, tenantId, event) string
    }
    class LambdaDiscovery {
        +functionNameFor(stackName, constructId, client) Promise~string~
        +logGroupNameForFunction(functionName) string
        +receiverFunctionUrl(stackName, cfn, lambda) Promise~string~
    }
    class Trigger {
        +triggerBody(recordId) string
        +postTrigger(url, recordId) Promise~WebhookResponse~
        +postTriggerBody(url, body) Promise~WebhookResponse~
    }
    class Envelopes {
        +poisonEnvelope() string
        +syntheticQueueMessage(input) QueueMessage
    }
    class Poller {
        +pollUntil(check, options) Promise~T~
        +waitThenAssertAbsent(check, options) Promise~void~
    }
    class SqsProbe {
        +tryPurgeQueue(queueUrl, client) Promise~void~
        +sendRawMessage(queueUrl, body, client) Promise~void~
        +findMessage(queueUrl, predicate, client) Promise~Message~
    }
    class CloudWatchLogsProbe {
        +countLogLines(logGroupName, startTime, predicate, client) Promise~number~
        +fetchLogMessages(logGroupName, startTime, client) Promise~string[]~
        +findLogLine(logGroupName, startTime, predicate, client) Promise~FilteredLogEvent~
    }
    class Secrets {
        +withBrokenSecret(secretArn, client, run) Promise~T~
    }
    class FixtureCapture {
        +captureFixtureIfAbsent(name, record, source, fixturesDir) CaptureResult
    }
    class QueueMessage {
        <<external>>
    }

    ShadowGuard --> StackResolver : describeStack(name, client)
    ShadowGuard --> DescribedStack : assertShadowEnvironment(tags)
    ResourceNames ..> DescribedStack : reads outputs
    LambdaDiscovery ..> StackResolver : findResourceByLogicalIdFragment
    Config ..> AwsClients : region() sets client region
    Envelopes ..> QueueMessage : syntheticQueueMessage builds one
    Secrets ..> AwsClients : SecretsManagerClient
    SqsProbe ..> AwsClients : SQSClient
    CloudWatchLogsProbe ..> AwsClients : CloudWatchLogsClient
    LambdaDiscovery ..> AwsClients : CloudFormationClient and LambdaClient
    StackResolver ..> AwsClients : CloudFormationClient
```

## d) Class diagram description

**`Config`** reads everything this package takes from the environment. Two
kinds of value live behind it, and they are not interchangeable: a locator
(`CLUTCH_STACK_NAME`, via `stackName()`) that says which stack to look at
but asserts nothing about what that stack is, and Heartland-side fixture
data (`SHADOW_TENANT_ID`, a record id, a Heartland token) that nothing in
AWS could tell us. Every missing value throws `MissingConfigError` naming
the variable and why it's needed, before any AWS call happens.

**`AwsClients`** is one factory per AWS SDK client this package uses, all
built off the default credential provider chain and region-aware through
`Config.region()`. Every other box that calls AWS accepts its client as an
optional parameter defaulting to one of these factories — the seam
`tests/unit/` overrides with a hand-built fake exposing just a `send`
method.

**`StackResolver`** makes the one `DescribeStacks` call (`describeStack`)
that reads a stack's outputs and tags together, and the one
`ListStackResources` call (`findResourceByLogicalIdFragment`) for the two
resources with no output at all. `requireOutput` is the uniform failure
path for a missing key: it throws `MissingStackOutputError` naming the key
asked for and every key that actually exists. `describeStack` throws
`StackNotFoundError`, by name, the moment zero stacks match — not a hang,
not a raw SDK exception.

**`DescribedStack`** is plain data: a stack's `Outputs` and `Tags`, each
flattened from CloudFormation's key/value array shape into a plain string
map.

**`ShadowGuard`** is the safety mechanism every other integration test
depends on. `resolveShadowStack` calls `StackResolver.describeStack` and
then `assertShadowEnvironment` on the tags it returns, in one call, so no
caller can read outputs without passing through the check first.
`assertShadowEnvironment` is pure — no AWS call of its own — specifically
so the refusal path is unit-testable without a network call: it requires
the stack's own `clutch:environment` tag to read exactly `"shadow"`,
throwing `ShadowGuardError` if the tag is absent or reads anything else,
including `"live"`. This is keyed on the stack's own tag rather than an
environment variable because both the shadow and live environments share
**one AWS account** — credentials alone cannot separate them. `CLUTCH_STACK_NAME`
only says which stack `describeStack` asks; pointing it at the live stack
does not make the guard pass, because the guard then reads the live
stack's own tag, sees `"live"`, and throws before any queue is purged, any
message is sent, or (in the one deferred test) any credential is broken.
The tag itself is `WebhookPipelineStack`'s own
`Tags.of(this).add('clutch:environment', environment)`
(`heartland-webhooks-infrastructure`), not a `CfnOutput` this package
invented — there is no `Environment` output to read instead.

**`ResourceNames`** is a set of pure lookups against `DescribedStack.outputs`
— `workQueueUrl`, `coreDeadLetterQueueUrl`, `handlerDeadLetterQueueUrl`,
`heartlandSecretArn` read a fixed output key each; `webhookUrl` reconstructs
the per-tenant, per-event output key `WebhookPipeline.addOutputs` produces
(`WebhookUrl<tenantLogicalId><CapitalizedEvent>`) rather than accepting a
pre-built URL. Every one of these goes through `requireOutput`, so a
renamed output fails loudly, naming every output that does exist, rather
than silently resolving to `undefined`.

**`LambdaDiscovery`** covers the two things this package needs that have no
`CfnOutput` at all: the dispatcher's CloudWatch log group, derived from the
dispatcher Lambda's physical function name (`functionNameFor`, found by
matching the `Dispatcher` CDK construct id among the stack's resources,
never hardcoded) and then `logGroupNameForFunction`'s fixed
`/aws/lambda/<name>` naming rule; and the receiver's raw Function URL
(`receiverFunctionUrl`), found the same way plus one extra
`GetFunctionUrlConfig` call, because the registered `WebhookUrl*` outputs
are deliberately the CloudFront URL, not the origin.

**`Trigger`** posts a webhook body the way Heartland would: `triggerBody`
emits exactly the shape `parseTrigger` (`heartland-webhooks-core`) reads —
a bare numeric `id` — and `postTrigger` / `postTriggerBody` POST it and
parse the always-200 JSON response.

**`Envelopes`** builds messages for the tests that write to the work queue
directly, bypassing the receiver: `poisonEnvelope` emits a `schemaVersion`
one higher than whatever core currently ships, guaranteed to be a version
`parseQueueMessage` does not recognize; `syntheticQueueMessage` builds a
well-formed `QueueMessage` through core's own `buildQueueMessage`, never
hand-rolled JSON, so a schema change breaks this file's compile rather than
its runtime behaviour later.

**`Poller`** is the one implementation of "wait for an eventually
consistent effect, with a timeout and a name for what never showed up."
`pollUntil` polls for presence and throws `PollTimeoutError` — naming the
description passed in and the last reason seen — when the deadline passes
with no result; a thrown check is treated as "not yet," so one transient
AWS error does not fail the whole poll. `waitThenAssertAbsent` is the
mirror case: there is no way to poll for absence (absence never becomes
newly true), so it sleeps once for a fixed settle period and asserts
nothing showed up by the end of it.

**`SqsProbe`** and **`CloudWatchLogsProbe`** are thin wrappers with no logic
of their own beyond the one problem each solves: `SqsProbe.findMessage`
deletes a matched message so a later check cannot re-observe it;
`tryPurgeQueue` tolerates its own failure, because SQS allows one purge per
queue per 60 seconds and a failed cleanup must not fail the test that asked
for it. `CloudWatchLogsProbe.fetchLogMessages` returns every line since a
given `startTime` rather than one matched event, because Lambda's log
forwarding can split one multi-line `console.log` call into one CloudWatch
event per physical line, so a caller checks a required substring against
the whole collected set.

**`Secrets.withBrokenSecret`** reads a secret's current value, overwrites
it, runs the caller's function, and restores the original value in a
`finally` — unconditionally, even if the function throws. It is built and
unit-tested against a fake Secrets Manager client, but it backs exactly one
integration test today (core DLQ on a fetch failure, via a deliberately bad
credential), and that test is `it.skip`: the stack output naming the
secret to break exists, but no deployed receiver yet loads a token from it
or parks a trigger when loading fails, so breaking it has nothing to prove
against yet.

**`FixtureCapture.captureFixtureIfAbsent`** writes a real, observed
Heartland response to `heartland-webhooks-core/tests/fixtures/` — the one
exception to "every package's tests touch mocks only," and the entire
payoff of running this suite against a real tenant. It writes once: if the
named fixture file already exists, it leaves it alone and reports why,
rather than overwriting a file a human has since trimmed or annotated.

**`QueueMessage`** is external — `heartland-webhooks-core`'s own type and
the dispatcher's input contract. `Envelopes` is the one place this package
has to match that contract exactly rather than approximate it.

Three named error types recur across every box above rather than living in
one place: `ShadowGuardError` (the tag is missing or wrong),
`StackNotFoundError` (the named stack does not exist at all), and
`MissingConfigError` (a required environment variable was never set).
Every one of them fails immediately, before an AWS mutation, and by a name
a test failure can be grepped for — never a hang and never a bare SDK stack
trace.

## e) Sequence diagram

The flow below is the shape every integration test in this package follows
— resolve and guard the stack first, then exercise the pipeline, then poll
for the effect. Participants are the boxes from (c); `Receiver` and
`Heartland` stand for the real, deployed Lambda and the real Heartland API,
which this package only ever reaches over HTTP.

```mermaid
sequenceDiagram
    actor T as Test
    participant CFG as Config
    participant SG as ShadowGuard
    participant SR as StackResolver
    participant CFN as CloudFormation
    participant RN as ResourceNames
    participant TRG as Trigger
    participant RCV as Receiver
    participant LD as LambdaDiscovery
    participant PL as Poller
    participant CWL as CloudWatchLogsProbe
    participant LOGS as CloudWatch Logs
    participant HL as Heartland
    participant FC as FixtureCapture

    T->>CFG: stackName()
    alt CLUTCH_STACK_NAME unset
        CFG--xT: throws MissingConfigError
    else set
        CFG-->>T: name
        T->>SG: resolveShadowStack(name)
        SG->>SR: describeStack(name)
        SR->>CFN: DescribeStacks
        alt no stack with that name
            CFN-->>SR: Stacks is empty
            SR--xSG: throws StackNotFoundError
            SG--xT: propagates
        else stack found
            CFN-->>SR: outputs and tags
            SR-->>SG: DescribedStack
            SG->>SG: assertShadowEnvironment(tags)
            alt tag missing or not "shadow"
                SG--xT: throws ShadowGuardError
                note right of SG: refuses before anything is purged, sent, or broken
            else tag is "shadow"
                SG-->>T: DescribedStack
                T->>CFG: shadowTransactionFixture()
                CFG-->>T: tenantId and recordId
                T->>RN: webhookUrl(outputs, tenantId, event)
                RN-->>T: url
                T->>TRG: postTrigger(url, recordId)
                TRG->>RCV: POST trigger body
                RCV-->>TRG: 200, status in body
                TRG-->>T: WebhookResponse
                T->>LD: functionNameFor(stackName, constructId)
                LD->>CFN: ListStackResources
                CFN-->>LD: physical function name
                LD-->>T: functionName
                T->>LD: logGroupNameForFunction(functionName)
                LD-->>T: logGroupName
                T->>PL: pollUntil(check, options)
                loop until matched or timeout
                    PL->>CWL: fetchLogMessages(logGroupName, startTime)
                    CWL->>LOGS: FilterLogEvents
                    LOGS-->>CWL: events
                    CWL-->>PL: messages
                end
                alt deadline passes with no match
                    PL--xT: throws PollTimeoutError
                else matched
                    PL-->>T: messages
                end
                T->>HL: GET ticket by recordId
                HL-->>T: record
                T->>FC: captureFixtureIfAbsent(name, record, source)
                alt fixture file already exists
                    FC-->>T: written is false
                else no fixture yet
                    FC-->>T: written is true
                end
            end
        end
    end
```

Two variations on this shape are deliberately not drawn as separate
diagrams, because they reuse every participant above exactly as drawn:

- The poison-message and idempotency tests skip `Trigger`/`Receiver`
  entirely and call `SqsProbe.sendRawMessage` directly against the work
  queue, with the body built by `Envelopes.poisonEnvelope` or
  `Envelopes.syntheticQueueMessage` instead of a real Heartland fetch. They
  still end in the same `Poller` + `CloudWatchLogsProbe` (or `SqsProbe`)
  loop as above.
- The core-DLQ test would wrap the `Trigger.postTrigger` call above in
  `Secrets.withBrokenSecret`, breaking the shadow tenant's Heartland secret
  for the duration of that one call and restoring it in a `finally`
  regardless of outcome. It is not run today — see `Secrets` in (d) for why.
