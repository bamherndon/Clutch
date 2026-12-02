# 02 — Modules and boundaries

Clutch is an npm workspaces monorepo. Root scripts (`build`, `test`, `lint`) fan
out with `--workspaces --if-present`, so a module joins the build by declaring
those scripts and appearing in the root `workspaces` array.

## The module kinds

```mermaid
graph TD
    subgraph connectors["Connectors — one per system"]
        HWC["heartland-webhooks-core<br/><i>shared library + receiver</i>"]
        BLC["bricklink connector<br/><i>planned</i>"]
        EBC["ebay connector<br/><i>planned</i>"]
        FBC["fb marketplace connector<br/><i>planned</i>"]
    end

    Q[["queue + DLQs"]]
    DIS["heartland-webhooks-dispatcher<br/><i>queue consumer</i>"]
    BL["business logic<br/><i>handlers: what an event means, next</i>"]
    DEP["heartland-webhooks-infrastructure (CDK)<br/><i>functions, queues, IAM, secrets, schedules</i>"]

    HWC -->|"validated record"| Q
    Q --> DIS
    DIS -->|"invokes"| BL
    BL -->|"actions out"| BLC
    BL --> EBC
    BL --> FBC
    DEP --> HWC
    DEP --> DIS
    DEP --> Q
```

Receiving and handling are **separate deployables with a queue between them**
([ADR-0007](adr/0007-asynchronous-processing-with-dlqs.md)), so they are separate
packages: the receiver answers Heartland in milliseconds, the handler takes as
long as the work takes.

**Connectors own a system.** One module per connected system, covering both
directions: that system's API client, its event ingestion, and its outbound
actions ([ADR-0004](adr/0004-one-module-per-system.md)). A connector knows its
system deeply and knows nothing about any other system.

**Business logic owns meaning.** Handlers decide what a Heartland sale implies
for a BrickLink lot. This is the only layer that sees more than one system at
once, and it is where every cross-system rule lives.

It owns more than rules. State, idempotency, and recovery are each handler's own
([ADR-0008](adr/0008-handlers-own-state-idempotency-recovery.md)), so there is no
shared datastore and no framework deduplication — and each handler gets a context
carrying only the systems it declares
([ADR-0009](adr/0009-handler-specific-contexts.md)), not one context holding
every client. What that obliges a handler's own design to answer is listed in
[06 — Handler responsibilities](06-handler-responsibilities.md).

**The dispatcher owns the queue side.** It consumes messages, invokes the
handler, and lets a message fail into the dead-letter queue when the handler's
own retries are exhausted. It is a separate package from the receiver because it
is a separate Lambda with a different timeout, memory, and concurrency profile.

**Deployment owns the runtime.** Function URLs, queues and their DLQs, IAM,
secret storage, log retention, schedules — and the real `getToken`
implementations. Keeping it a separate module is what lets every other module
run in tests with no AWS.

Where the shared code lives is settled: there are three packages, not two.
`heartland-webhooks-core` keeps the shared library — tenancy, the Heartland
client, parsing, models, logging — plus the receiver factories.
`heartland-webhooks-dispatcher` depends on core through its published
entrypoint and holds no shared code of its own.
`heartland-webhooks-infrastructure` is the third, compiling against core's
`dist` and supplying the pieces that need an AWS SDK — the CDK constructs, the
SQS-backed `EventPublisher`, webhook URL construction — that neither of the
other two may depend on. The alternative once on the table, a dependency-free
shared library sitting under both core and the dispatcher, was not taken:
splitting core's pieces further would have been a refactor of code that
already worked, for a separation the publish entrypoint already gives us.

## Why connectors don't call each other

A connector that talked to another connector would make the ecosystem a mesh:
connecting the fifth system would mean touching four existing modules. Routing
lives in business logic instead, so adding a system is additive — a new
connector plus the handler rules that use it.

The corollary is that **a connector must never contain a cross-system rule.**
"When stock drops below three, delist on BrickLink but keep the eBay listing" is
business logic, even though every noun in it is BrickLink's and eBay's. The
pressure test: would a *different* store with different policy want this exact
behaviour? If no, it is not connector code.

## What transport and business logic each own

The split that `heartland-webhooks-core` already implements, and that every
later connector repeats:

| Transport (connector) | Business logic (handler) |
| --- | --- |
| Receiving and authenticating a request | What the event means |
| Attributing it to a tenant | Which systems to act on |
| Parsing and normalizing the payload | Any policy, threshold, or filter |
| Building the system client for that tenant | Composing calls to that client |
| Containing failures, shaping the response | Reporting domain results |

See [ADR-0002](adr/0002-transport-business-logic-split.md) for why, and
[`heartland-webhooks-core/design/`](../heartland-webhooks-core/design/) for the
worked version.

## Where design records live

Each module documents itself in its own `design/` folder. This top-level record
covers the ecosystem, the boundaries, and system-wide decisions; it does not
restate a module's internals.

A decision belongs **here** if it constrains more than one module — the system
of record, sync direction, what a connector may own, the invariants in
[03](03-invariants.md). It belongs in a **module's** record if changing it only
changes that module.

## Adding a module

1. Decide its kind: connector, business logic, or deployment. A module that is
   none of those three is a boundary change — write an ADR here first.
2. Add the workspace: a `package.json` with `build`, `test`, `lint`, plus the
   root `workspaces` entry.
3. Honor [03 — Invariants](03-invariants.md). Multi-tenancy by construction is
   the one most easily lost.
4. Start its `design/` folder with a README stating what the module owns and
   what it deliberately does not.
5. Depend on other modules through their published entrypoint only — never a
   deep import into another module's `src/`.

## Scheduled work has no home yet

The jobs coming from `OperationalHooks` (`undersold-items`,
`receive-open-orders`) and the reconciliation sweeps that inventory replication
needs are cron-driven: no request, no body, nothing to attribute a tenant
*from*. A scheduled job runs for every tenant, or for one named in its own
configuration.

`heartland-webhooks-core`'s webhook lifecycle does not fit them, though its
tenancy layer does — a scheduled runner should iterate `TenantRegistry` and
resolve each context directly. Which module owns that runner is undecided; see
[05 — Open questions](05-open-questions.md).
