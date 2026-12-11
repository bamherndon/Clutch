# heartland-webhooks-logging-handler

**Design review:** [`design/00-design-review.md`](design/00-design-review.md) — public
interface, class diagram, and sequence diagram for this package.

A `TransactionHandler` + `ItemHandler` pair that logs the *shape* of the Heartland record it
is given, and never the record. It is the first real handler in Clutch, and it exists to
answer one question nothing else can yet: **does `Ticket` describe what Heartland actually
sends?**

`GET /api/sales/tickets/{id}`'s response body is not published by Heartland —
[`heartland-webhooks-core`'s `Ticket`](../heartland-webhooks-core/src/clients/heartland-types.ts)
was inferred from the search-results shape plus a third-party mapping, and no request has
ever reached that endpoint. This package runs the whole pipeline end to end and reports
back what it saw, cheaply enough to leave running indefinitely.

## It is permanent, not a debugging aid

It is deployed in **live**, alongside real handlers, for as long as Clutch runs — not
deleted once a "real" handler exists. That changes what is acceptable from it:

- **It never throws.** A handler's throw asks the dispatcher to redeliver the message, and
  after `maxReceiveCount` attempts that sends a *real* sales or inventory record to the
  handler dead-letter queue. A permanent diagnostic that can manufacture DLQ entries for
  live traffic would be worse than no diagnostic, so every path — including a failure
  inside the logging call itself — is guarded and always returns a `WebhookOutcome`. See
  `src/handlers/safe-outcome.ts`.
- **It does not log the record by default.** CloudWatch retains whatever it is given, and
  a ticket carries `customer_id` plus whatever Heartland adds under `Ticket`'s and
  `InventoryItem`'s index signatures without telling us. At `info` it logs field *names*
  (which is the diagnostic payload — see below) plus a small **allowlist** of scalar values
  that are not customer data. The full record is logged once at `debug`, which
  `ConsoleLogger` suppresses unless constructed with `debugEnabled`.
- **Allowlist, never denylist**, for the reason
  [ADR-0009](../heartland-webhooks-core/design/adr/0009-log-header-names-allowlist-values.md)
  gives for header values: a denylist fails open, and the field that leaks is the one
  nobody thought to list.
- **An allowlisted name cannot admit a whole object.** If a field named in the allowlist
  turns out to hold an object or array at runtime, it is reduced to a type marker
  (`{ type: 'object' }`) rather than logged — otherwise a future nested field smuggles
  itself past the allowlist through a name this package already trusted for a scalar. See
  `src/handlers/record-summary.ts`.

## Why field names are the point

Key names verify the three things nobody has ever observed directly:

- The record really arrives `snake_case`, verbatim, as `heartland-webhooks-core`'s handler
  contract documents.
- `'completed?'` on a ticket really has the trailing `?` — Heartland's own boolean naming
  convention, easy to mistype.
- `custom.sub_department` on an item is the right spelling. [#39] corrected this from a
  camelCase guess by *reasoning* about the API, never by observing a real response — this
  package is what lets the next one be observed instead of reasoned about.

None of that needs a customer's data in a log group, which is why `info` logs the key list
and a presence check (`present["completed?"]`, `present["custom.sub_department"]`) instead
of the values themselves.

## What it allowlists, and why

| Event | Field | Why it is safe |
| --- | --- | --- |
| transaction | `id` | Heartland's internal ticket id — correlates a log line to a ticket, not to a customer |
| transaction | `type` | `Ticket` / `Return` / … — confirms the webhook type matches the record fetched |
| transaction | `status` | Lifecycle state, not business data |
| item | `id` | Heartland's internal item id |

Deliberately excluded: `customer_id`, `total`, `external_id`, `description`, `price`,
`cost`, and everything else — all business or customer data that the key *name* already
makes diagnosable without the value. Extending either allowlist is a deliberate edit to
`record-summary.ts`'s constants, the same way ADR-0009 treats extending the header
allowlist.

## `Ticket` is not exported from core

`heartland-webhooks-core/src/index.ts` exports `InventoryItem` but not `Ticket` — core's
published surface stops at the types a consumer is expected to use, and nothing public
needed `Ticket` before this package. Rather than widen core's exports for a field-name
check, both handlers read `HeartlandRecord` by plain field name (`record.id`,
`record['completed?']`) and never cast to `Ticket`. If a future handler needs the typed
shape, exporting `Ticket` is a one-line addition to core's `index.ts` — this package did not
need it.

## Usage

```ts
import { createDispatcherLambda } from 'heartland-webhooks-dispatcher';
import { LoggingTransactionHandler, LoggingItemHandler } from 'heartland-webhooks-logging-handler';

export const handler = createDispatcherLambda({
  handlers: {
    sales_transaction_completed: new LoggingTransactionHandler(),
    item_created: new LoggingItemHandler(),
  },
  tenants: [/* … */],
});
```

`DispatcherHandlerSet` holds exactly one handler per event type today, so a deployment that
also wants a business handler on the same event type cannot register both yet — tracked as
[#47]. This package does not need to know about that: a composite handler is itself just a
handler.

## API

- `LoggingTransactionHandler` — `TransactionHandler` for `sales_transaction_completed`
- `LoggingItemHandler` — `ItemHandler` for `item_created`

Both omit `supports()`; filtering nothing is the point of a diagnostic that is meant to see
every record.

## Development

```bash
npm install            # at the repo root; workspaces hoist
npm run build          # lint + test + tsc, every package — builds core first
npm test -w heartland-webhooks-logging-handler    # needs core's dist/ to exist
```

This package resolves `heartland-webhooks-core` through the workspace symlink to core's
`dist/`, exactly as a published consumer would. Running its tests alone in a checkout that
has never been built needs `npm run build -w heartland-webhooks-core` first.

### Testing this package

Prefer the queued form over a bare `npm test`:

```bash
npm run test:queued -w heartland-webhooks-logging-handler    # from the repo root
# or, from this directory:
npm run test:queued
```

It submits `npm test` to `scripts/test-runner.sh`, which takes an exclusive, repo-wide lock
first — so it queues behind another agent's build instead of competing with it for memory
(see [ADR-0010](../design/adr/0010-serialized-test-runs.md)). Every package in this repo
exposes `test:queued` under the same name for the same reason.

No test makes a network call or touches AWS. `tests/helpers/recording-logger.ts` is a
`Logger` that keeps every line it was given, so tests can assert on what was logged *and*
on what was withheld — the withheld-value assertions are the ones that actually prove the
allowlist works, not the ones that show the happy path.

[#39]: https://github.com/bamherndon/Clutch/issues/39
[#47]: https://github.com/bamherndon/Clutch/issues/47
