# ADR-0001 — Two environments, one AWS account, structured so a split is a one-line change

**Status:** Accepted · **Date:** 2026-12-02

Closes [#45](https://github.com/bamherndon/Clutch/issues/45): deploy `live` and
`shadow` from the same construct definitions, fully isolated from each other.

## Context

Three things were blocked on "we have nowhere safe to run this": the
Heartland probe (#12), the unverified `getTicket`/`Ticket` response shape
(#28), and the integration tests in #46, which need a target they are allowed
to break. A second environment — `shadow` — unblocks all three, provided it
cannot leak into or out of `live`.

The open question #45 asked us to settle was account layout: one AWS account
with name-based isolation, or two accounts with the isolation the account
boundary gives for free. Two accounts is unambiguously stronger — there is no
IAM policy, however wrong, that lets a role in one account touch a resource in
another. But it is also more setup than this repo can absorb today: account
creation, cross-account bootstrapping, and credentials are organizational
work, not a CDK change.

## Decision

**One account today. Both environments deploy into whatever
`CDK_DEFAULT_ACCOUNT` resolves to, or a context override per environment.**
The constraint that makes this acceptable rather than merely convenient:
moving `shadow` into its own account later must be a configuration change, not
a refactor.

That constraint shapes four things, each enforced in code rather than left to
naming discipline:

**Two stacks, not one stack with two of everything.** `createApp` instantiates
`WebhookPipelineStack` once per entry in `CLUTCH_ENVIRONMENTS`
(`src/clutch-environment.ts`). A stack is the unit that carries `env: {
account, region }`, so one stack per environment is what makes the later
split a one-line edit — give `shadow`'s stack a different `account` and
nothing about the construct tree changes.

**The environment is a required construct prop, threaded everywhere a name is
built.** `WebhookPipelineProps.environment` has no default. It reaches the
webhook URL (`webhookPath`/`webhookUrl` in `webhook-url.ts` now take an
`environment` argument the same way they already required a tenant id), the
reserved Heartland secret path (`clutch/<environment>/heartland`), and a
`CLUTCH_ENVIRONMENT` variable on both Lambdas. Where a name can be left
CDK-generated instead — the queues, both DLQs, the Lambda functions
themselves — it is, because a CDK-generated name is already stack-scoped and
therefore unique per environment without anyone having to remember a prefix.
Only the handful of names a human or an external system needs to read
literally (the secret path, the registered URL, the Web ACL and alarm names,
which derive from the stack name) are environment-qualified explicitly.

**Synthesis fails on a name collision instead of deploying one.**
`createApp` computes both stacks' names before constructing either and throws
if they would collide (`assertDistinctStackNames`), which matters because the
default names (`ClutchWebhooksLive`, `ClutchWebhooksShadow`) can be overridden
per environment via context. In one account the two stacks share a
CloudFormation namespace, so a collision there is a deploy-time conflict; this
turns it into an immediate synth-time one.

**The account is resolved per environment from the start**, not read once and
reused:

```ts
account: accountFor(app, environment) ?? process.env.CDK_DEFAULT_ACCOUNT
```

`accountFor` reads `-c liveAccountId=…` / `-c shadowAccountId=…`. Both fall
back to the same ambient account today, which is this ADR's decision. Moving
`shadow` is setting `shadowAccountId` in context — nothing in `app.ts`,
`webhook-pipeline-stack.ts`, or `webhook-pipeline.ts` changes. A test
(`tests/app.test.ts`, "resolves each environment to its own account…")
synthesizes both stacks with two different accounts and asserts both still
synthesize, which is the difference between "designed to move" and "we think
it would move."

Region is pinned to `us-east-1` for both environments regardless of account,
unchanged from before this issue: the Web ACL is CLOUDFRONT-scoped and only
exists there (`ReceiverEdge`).

## The risk unique to one account, and what is asserted against it

With separate accounts, the account boundary makes "the live Lambda reads the
shadow queue" structurally impossible. In one account nothing prevents it — a
copy-pasted grant or a wildcard resource ARN is enough, and the failure is
silent: shadow traffic processed by a live handler, or a live record read by
a shadow handler and treated as a disposable test fixture.

So isolation is asserted at synth time, in `tests/isolation.test.ts`, which
synthesizes both stacks in one `App` — the way `createApp` really does — and
checks the result:

- **No IAM policy statement in either stack grants a resource whose ARN or
  name carries the other environment's identity.** Walks every
  `AWS::IAM::Policy` resource in both templates.
- **No `sqs:` or `secretsmanager:` grant has a wildcard `Resource`.** A
  `Resource: "*"` that is harmless with one queue and one secret becomes a
  cross-environment hole the moment the second stack's queue or secret
  exists, whether or not anything currently resolves through it.
- **Neither stack has a CloudFormation dependency on the other, and neither
  template contains `Fn::ImportValue`** — the only mechanism CDK has for one
  stack to read another's resource identity, and this app never uses it.
- **Every environment-qualified name actually differs**: the Heartland
  secret path, the Web ACL name, every alarm name, the webhook URL for the
  same tenant and event.

What this does **not** and cannot assert: anything outside CloudFormation's
model — a human with console access, or a role created by hand outside this
stack. A synth-time test can only reach what CDK renders.

**Separate Heartland secrets, with the environment in the path.**
`heartlandSecretPath(environment)` returns `clutch/<environment>/heartland`,
used as the `secretName` of a `secretsmanager.Secret` this construct creates
per environment and reserves — nothing populates it yet, since the real
receiver entry point that would load it (#30) does not exist. This is the
direct answer to the failure mode #45 named as the dangerous one: "shadow
config accidentally naming a live tenant." A misconfigured `shadow` deployment
cannot resolve the live secret by a typo in a sibling field, because the
environment is baked into the path itself rather than supplied alongside it —
the same shape `webhook-url.ts` already used for the tenant id
([ADR-0011](../../heartland-webhooks-core/design/adr/0011-tenant-id-required-in-webhook-url.md)).
The receiver's role is granted read access to its own environment's secret
only (`heartlandSecret.grantRead(this.receiver)`), which `grantRead` renders
as that secret's own ARN — there is no wildcard for a wrong environment to
fall through.

**Separate webhook URLs.** `webhookPath`/`webhookUrl` now require an
`environment` argument with no default, exactly as they already required a
tenant id — `/<tenantId>/<event>/<environment>`, trailing rather than leading
the path so core's `fromPathSegment(0)` resolver still reads the tenant id
from segment 0. A registration cannot be pointed at the wrong environment by
editing one other segment, because the environment segment is always present
and always distinguishing.

## Consequences

- Moving `shadow` to its own account is `-c shadowAccountId=<id>` plus
  whatever cross-account bootstrapping that account needs — out of band from
  this stack, and proven not to require a code change by the two-account
  synth test.
- Every physical name a human reads (secret path, webhook URL, Web ACL,
  alarms) carries its environment literally, which is also the answer to
  "how do I tell which environment I'm looking at" from the console or a
  registered URL. `CLUTCH_ENVIRONMENT` answers the same question from inside
  a running Lambda, for a log line.
- The isolation tests in `tests/isolation.test.ts` are the actual guarantee,
  not the naming convention by itself — a reviewer who trusts the prefix
  without the test is back to naming discipline, which is the thing this ADR
  exists to not rely on.
- Two stacks' worth of every resource deploy, which is real cost: two
  CloudFront distributions, two Web ACLs, two sets of alarms. Negligible
  against the cost of a shadow deployment that cannot safely exist.

## Alternatives considered

**Two accounts now.** Stronger isolation, no wildcard-ARN or copy-paste risk
to design against at all. Rejected for this issue because the organizational
setup (account creation, cross-account trust, credentials) is out of scope for
a CDK change and would block #12's probe and #46's integration tests
indefinitely waiting on it. This ADR's account-resolution seam exists
precisely so the decision is reversible once that setup happens.

**One stack holding both environments' resources, each suffixed.** Keeps a
single `env` to manage. Rejected: a stack's `env` is the only thing that
decides which account and region it deploys to, so two environments in one
stack have to share both forever — exactly the refactor #45 ruled out having
to do later. Pulling them into separate stacks after the fact would mean
re-deriving every resource's logical id, which CloudFormation treats as
delete-and-recreate.

**Leaving isolation to naming discipline, unverified.** What a single-account
design defaults to without this ADR's tests. Rejected because the failure
mode is silent by construction — a missed prefix or a wildcard ARN does not
fail a deploy, it just works, quietly reading or writing across environments
until someone notices the data.
