# heartland-webhooks-core — Design

Design record for **this package only**: the transport that receives Heartland
Retail webhooks, attributes them to a tenant, parses them, and hands them to
business logic.

For what Clutch is as a whole — the BAM ecosystem, the other systems being
connected, and the rules every module honors — start at the top-level
[design record](../../design/).

> **The processing shape changed.** This package used to describe `0.1.0`,
> which handled a webhook synchronously and acted on the parsed payload. The
> asynchronous rework (epic [#14](https://github.com/bamherndon/Clutch/issues/14))
> implemented the two system-level decisions that superseded it: a webhook is
> now a *trigger*, and the authoritative record is read from the API
> ([ADR-0006](../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)); and
> receiving is split from handling by a queue
> ([ADR-0007](../../design/adr/0007-asynchronous-processing-with-dlqs.md)).
> [02 — Webhook pipeline](02-webhook-pipeline.md) now describes the
> **implemented** shape, including the queue message contract and the
> dispatcher. **Nothing has run against a real Heartland instance yet** —
> `cdk synth` and assertion tests are the whole verification story, neither
> Lambda entry point is wired to a real function, and the authoritative fetch
> this package depends on has never actually been called.

**Scope.** This package is tenant-agnostic across Bricks & Minifigs stores, not
across retailers: it models the Heartland standard fields plus the custom fields
BAM corporate mandates for all its stores
([ADR-0005](../../design/adr/0005-assume-bam-item-schema.md)).
`HeartlandItemCustomFields` is the one definition of those fields for every
module.

## Contents

| Document | What it answers |
| --- | --- |
| [01 — Multi-tenancy](01-multi-tenancy.md) | How one deployment serves several Heartland instances |
| [02 — Webhook pipeline](02-webhook-pipeline.md) | The target lifecycle: receiver, queue message, dispatcher — and the gaps to it |
| [03 — Heartland client](03-heartland-client.md) | The REST surface and the HTTP layer underneath it |
| [04 — Conventions](04-conventions.md) | Errors, logging, parsing, testing, naming |
| [05 — Extending core](05-extending.md) | Writing a handler, adding an event type, adding an endpoint |
| [06 — Open questions](06-open-questions.md) | None at the package level — and where the ones that touch it live |
| [07 — Structure, public interface, and the receiver flow](07-structure-interface-and-flow.md) | The class diagram, the `src/index.ts` contract, and the receiver's sequence diagram — the review surface for this package |
| [ADRs](adr/) | One decision per file, with the alternatives that lost |

## Decisions

| # | Decision |
| --- | --- |
| [0001](adr/0001-pipeline-over-per-event-lambdas.md) | One shared pipeline, thin per-event factories |
| [0002](adr/0002-always-200.md) | Webhook endpoints always answer HTTP 200 |
| [0003](adr/0003-lazy-memoized-tenant-contexts.md) | Lazy, memoized tenant contexts; failures not cached |
| [0004](adr/0004-zero-runtime-dependencies.md) | Zero runtime dependencies |
| [0005](adr/0005-injected-token-loading.md) | Token loading is injected, not implemented here |
| [0006](adr/0006-parse-results-not-exceptions.md) | Parsers return results instead of throwing |
| [0007](adr/0007-outbound-http-timeouts-and-retries.md) | Outbound HTTP: bounded timeouts, retry reads only |
| [0008](adr/0008-reload-context-on-401.md) | Reload a tenant context on 401, rather than expiring it |
| [0009](adr/0009-log-header-names-allowlist-values.md) | Log every header's name, but only allowlisted values |
| [0010](adr/0010-bound-outcome-details.md) | Bound `details` in the response |
| [0011](adr/0011-tenant-id-required-in-webhook-url.md) | The tenant id is a required path segment of the webhook URL |
| [0012](adr/0012-report-shapes-belong-to-the-caller.md) | Report shapes belong to the caller, not to core |

ADRs 0007–0010 are now implemented, closed by the asynchronous rework (epic
[#14](https://github.com/bamherndon/Clutch/issues/14)). 0011 and 0012 describe
the design as it already stands and were never behind the code.

The system-wide decision that this package exists at all —
transport separated from business logic, handlers multi-tenant by construction —
is [ADR-0002](../../design/adr/0002-transport-business-logic-split.md) at the
top level.

## Keeping it honest

Where a document states a behaviour, that behaviour is implemented in `src/` and
covered by `tests/`; file references are given so a claim can be checked in one
jump. A change to an interface in `src/index.ts`, to the pipeline's order of
operations, or to the tenancy model should land with the matching design edit.
Where documentation and code disagree, the code wins and the document is a bug.

**The one exception no longer applies.** [02 — Webhook pipeline](02-webhook-pipeline.md)
used to describe a target the code had not reached yet; the asynchronous
rework closed that gap, and the document now describes the code as it stands,
ending with a table mapping each behaviour to where it lives rather than to an
open issue. The rule stands for the next time a decision gets ahead of the
code: a document that describes a target must say so and must name the gap —
otherwise it is indistinguishable from a document that is simply wrong.
