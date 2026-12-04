# Architecture Decision Records — system-wide

Decisions that constrain more than one module. A decision affecting only one
module belongs in that module's own `design/adr/`.

Format: context, decision, consequences, alternatives considered. Once
**Accepted**, an ADR is not edited — it is only marked superseded by a later
ADR, or amended in place with a dated update note — the record of what we used
to think is the point.

| # | Decision | Status |
| --- | --- | --- |
| [0001](0001-heartland-system-of-record.md) | Heartland is the system of record | Accepted |
| [0002](0002-transport-business-logic-split.md) | Transport separated from business logic; handlers are multi-tenant | Accepted |
| [0003](0003-one-way-now-two-way-destination.md) | One-way replication now; two-way is the destination | Accepted |
| [0004](0004-one-module-per-system.md) | One module per connected system | Accepted |
| [0005](0005-assume-bam-item-schema.md) | Assume the BAM item schema (Heartland standard + BAM-mandated custom fields) | Accepted |
| [0006](0006-webhook-is-a-trigger-api-is-truth.md) | A webhook is a trigger; the API is the source of truth | Accepted |
| [0007](0007-asynchronous-processing-with-dlqs.md) | Asynchronous processing: validate at the edge, enqueue, handle separately | Accepted |
| [0008](0008-handlers-own-state-idempotency-recovery.md) | Handlers own their state, idempotency, and recovery | Accepted |
| [0009](0009-handler-specific-contexts.md) | Each handler declares the context it needs | Accepted |
| [0010](0010-serialized-test-runs.md) | Serialize test and build runs through one lock, then raise parallelism inside a run | Accepted |

0006 and 0007 are implemented, as of the asynchronous rework (epic
[#14](https://github.com/bamherndon/Clutch/issues/14)): a webhook is treated
as a trigger, not data, and receiving is split from handling by a queue. See
[heartland-webhooks-core/design/02-webhook-pipeline.md](../../heartland-webhooks-core/design/02-webhook-pipeline.md)
for the shape that landed. Nothing has run against a real Heartland instance
yet — that is the work tracked in [#44](https://github.com/bamherndon/Clutch/issues/44),
[#45](https://github.com/bamherndon/Clutch/issues/45), and
[#46](https://github.com/bamherndon/Clutch/issues/46).

Module records: [`heartland-webhooks-core`](../../heartland-webhooks-core/design/adr/).
