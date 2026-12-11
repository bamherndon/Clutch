# heartland-webhooks-logging-handler — design record

**[00 — Design review](00-design-review.md)** is the review surface for this package:
public interface, class diagram, and sequence diagram. The rest of this document is
design decisions — what this module owns, and what it deliberately does not — rather
than its structure.

What this module owns, and what it deliberately does not. Business logic generally
("handlers own meaning") is documented once, at the top level:
[02 — Modules](../../design/02-modules.md).

## What it owns

- **Reducing a `HeartlandRecord` to a safe log summary.** Field names, an allowlist of
  known-safe scalar values, and presence checks for the handful of fields the design
  depends on (`'completed?'`, `custom.sub_department`). `src/handlers/record-summary.ts`.
- **Never throwing, permanently.** This handler is deployed in live indefinitely
  (see "Why its own package" below), so guarding every path and always returning a
  `WebhookOutcome` is this package's own invariant, not inherited from core or the
  dispatcher. `src/handlers/safe-outcome.ts`.
- **The two allowlists** (one per event type) and the judgment calls behind each entry —
  see the table in the package `README.md`.

## What it deliberately does not own

- **Business logic, outbound calls, or any system other than the log.** It reads the
  record it is handed and does nothing else — no BrickLink, no GroupMe, no inventory
  update. It exists to answer "did the record arrive the way the design expects," not to
  act on it.
- **Multi-tenant state.** Both handlers are stateless; nothing here varies by tenant beyond
  what arrives in `TenantContext`.
- **Core's or the dispatcher's concerns.** Tenancy, the Heartland client, the queue
  contract, the `details` size cap (`heartland-webhooks-dispatcher/src/logging/outcome-details.ts`)
  — all imported through core's published entrypoint, never reimplemented here.
- **Resolving the one-handler-per-event-type limit.** `DispatcherHandlerSet` allows exactly
  one handler per event type, which blocks this permanent diagnostic from coexisting with a
  real business handler on the same event in live. That is tracked separately as #47. This
  package does not need to know how it gets resolved — a composite handler assembled
  elsewhere is itself just a `TransactionHandler` / `ItemHandler`.

## Why its own package

Decided in [#44](https://github.com/bamherndon/Clutch/issues/44)'s resolving comment, not
in the issue body: a handler is business logic by position even with no business rules
([ADR-0002](../../design/adr/0002-transport-business-logic-split.md)), which rules out
hosting it in the dispatcher (a transport package). The decision only constrains this one
module — nothing about the dispatcher, core, or infrastructure changes because this
package exists — so it is recorded here rather than in the top-level record, per the
placement rule in [02 — Modules](../../design/02-modules.md#where-design-records-live).

The reason it needs to be its own package at all, rather than an inline example somewhere,
is the second half of that same decision: **it is permanent**, not a throwaway debugging
aid deleted once a real handler lands. A permanent thing deployed to live gets its own
workspace, its own `README.md`, and its own tests, the same as any other handler would.

## Allowlist, never denylist

Same reasoning as
[ADR-0009](../../heartland-webhooks-core/design/adr/0009-log-header-names-allowlist-values.md),
applied to record fields instead of header values: a denylist fails open, and the field
that leaks is the one nobody thought to list — which in a record with an index signature is
a field Heartland has not invented yet. Both allowlists live as constants next to the
handler that uses them (`logging-transaction-handler.ts`, `logging-item-handler.ts`), so
extending one is a one-line, reviewable diff rather than a change to shared logic.
