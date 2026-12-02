# 04 — Roadmap

Sequencing, and the reasoning behind the order. Not dates.

## Where we are

The asynchronous rework (epic #14) and the deployment package (#19) are both
done: a webhook is a trigger, not data
([ADR-0006](adr/0006-webhook-is-a-trigger-api-is-truth.md)); receiving and
handling are separate deployables with a queue between them
([ADR-0007](adr/0007-asynchronous-processing-with-dlqs.md)); and
`heartland-webhooks-infrastructure` describes the queue, both dead-letter
queues, receiver throttling, and the alarms. What were items 1 and 2 of this
roadmap are closed; see
[heartland-webhooks-core/design/02-webhook-pipeline.md](../heartland-webhooks-core/design/02-webhook-pipeline.md)
for the shape that landed.

**Nothing has run yet.** Code-complete is not the same as verified: neither
Lambda entry point is wired to a real function, `cdk synth` plus
`aws-cdk-lib/assertions` is the whole verification story, and the receiver's
authoritative fetch depends on `GET /api/sales/tickets/{id}`, whose response
body Heartland does not document and which has never actually been called —
the `Ticket` type was inferred. That gap is what items 1–3 below close.

`OperationalHooks` remains the deployed system and is untouched. Nothing in
Clutch is in production yet, so until cutover there is no migration pressure —
only feature parity to reach.

## 1 — A logging handler ([#44](https://github.com/bamherndon/Clutch/issues/44))

A `TransactionHandler` / `ItemHandler` pair that does nothing but log the
record it was given, down to field names. The cheapest instrument that proves
the chain end to end — including, for the first time, whether `Ticket` and
`InventoryItem` actually match what Heartland sends back.

**Why first:** every other next step needs a handler to observe, and this one
is deliberately incapable of mutating a real store while it does.

## 2 — Live and shadow environments ([#45](https://github.com/bamherndon/Clutch/issues/45))

Two fully isolated stacks — separate queues, DLQs, Lambdas, Function URLs,
CloudFront distributions, Web ACLs, and Heartland credentials — built from the
same construct definitions. Both run the logging handler from #44 to start.

**Why here:** shadow is the unblocker for three things at once — the Heartland
probe ([#12](https://github.com/bamherndon/Clutch/issues/12), still blocked on
finding a non-production target), observing a real `getTicket` response, and
giving the integration suite in #46 something it is allowed to break.

## 3 — Integration tests against shadow ([#46](https://github.com/bamherndon/Clutch/issues/46))

The first tests in this repo that can fail for a reason the unit tests cannot
see: a real POST against a deployed receiver, a real queue, a real Heartland
response. Not part of `npm run build` — it needs a deployed shadow environment
and stays out of CI's hermetic build.

**Why here:** everything before this asserts against mocks of our own
assumptions. This is where an inferred type (`Ticket`) either survives contact
with a real response or gets corrected — the actual payoff of #44 and #45.

## 4 — Scheduled work

A runner for cron-driven jobs — `undersold-items`, `receive-open-orders`, and
the reconciliation sweeps replication will need. Reuses the tenancy layer, not
the webhook lifecycle ([02 — Modules](02-modules.md#scheduled-work-has-no-home-yet)).

**Why here:** it is the prerequisite for replication being trustworthy.
Event-driven sync drifts; without a sweep that compares and corrects, every
missed webhook is permanent — and a throttled or disabled endpoint can lose a
whole window of them. The predecessor's own jobs (`undersold-items`,
`receive-open-orders`) can come across later; they are running where they are.

## 5 — BrickLink connector

The first new system, and the first real test of the ecosystem design: catalog
translation, identity mapping (Heartland item ↔ BrickLink lot, per store), and
the credential-per-(tenant, system) model from
[01 — Ecosystem](01-ecosystem.md#tenancy-multiplies-across-systems).

**Why BrickLink first:** this is the point of the project. It is the channel we
already have client code and working knowledge for, its catalog is the closest
match to how Heartland describes inventory, and it is the first thing Clutch
would do that `OperationalHooks` does not already do.

Expect this one to change the module boundaries. That is the point of doing it
before eBay and FB Marketplace.

## 6 — eBay, then FB Marketplace

Repeat with the pattern BrickLink established. Each should be mostly connector
work plus handler rules; if either requires changing core or the tenancy model,
the BrickLink pass under-generalized and that is worth an ADR.

## Later

- **Business logic from `OperationalHooks`.** Deprioritized deliberately: the
  transaction strategies, item image sourcing, and GroupMe alerts are **already
  running** in the predecessor. Porting them produces no new capability, and
  re-porting is cheap to defer. It stops being optional when `OperationalHooks`
  needs to be retired for its own reasons — a change neither system can absorb,
  or the cost of operating two.

  Accepted consequence: the two systems coexist indefinitely, so "which system
  owns which automation" has to stay written down, and the handler contract gets
  proven by new BrickLink work rather than by a port of known-good behaviour.
- **Phase 2, two-way sync.** Channel sales flow back into Heartland. The real
  overselling fix, and a design effort in its own right — loop prevention, write
  contention, duplicate delivery with teeth
  ([ADR-0003](adr/0003-one-way-now-two-way-destination.md)).
- **More systems.** Vendor sites, Patron. Not yet characterized as event sources
  or action targets, which is the first question to ask of each.

## The order in one line

Get the processing shape right, deploy it, prove it actually works against a
real Heartland instance, make sync trustworthy, then get a BrickLink store
live — and leave what already works alone.
