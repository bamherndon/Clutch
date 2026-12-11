# 00 — Design review: structure, public interface, and flow

## a) Introduction

`heartland-webhooks-logging-handler` is a `TransactionHandler` + `ItemHandler`
pair that logs the *shape* of the Heartland record it is handed — field
names, a small allowlist of known-safe scalar values, and whether a few
design-critical fields are present — and never the record itself. It runs
permanently in the live environment, alongside real business handlers, as a
standing diagnostic rather than a debugging aid someone remembers to remove.

It does no business logic, makes no outbound call, and holds no state of its
own: both handlers omit `supports()`, so each runs on every record of its
event type, reduces that record through the same `record-summary` seam, logs
the result, and reports success. The design here is almost entirely in two
properties required of a thing that runs permanently against live traffic
rather than in any business behaviour:

1. **It never throws.** A handler's throw asks the dispatcher to redeliver
   the message, and after `maxReceiveCount` attempts that lands a real sales
   or inventory record in the handler dead-letter queue. A diagnostic that
   can manufacture DLQ entries is worse than no diagnostic, so every path —
   including a failure inside the logging call itself — is guarded and
   always returns a `WebhookOutcome`.
2. **It never logs a full record by default.** CloudWatch retains whatever
   it is given, and a Heartland record carries `customer_id` plus whatever
   the API's index signature adds without notice. At `info` it logs field
   *names* and an allowlisted subset of scalar values; the full record is
   logged only at `debug`, which `ConsoleLogger` suppresses unless
   constructed with `debugEnabled`.

## b) Public interfaces


Everything exported from `src/index.ts` — two classes, nothing else. Neither
takes a constructor argument, so there is no **incoming interfaces** section
for this package: the only values that reach a handler are the `record` and
`context` arguments the dispatcher passes into the method each class
implements, documented below under **contract of the component**.

### b.a) Models

This package defines no model types of its own. The data crossing its
boundary is core's, consumed and produced verbatim:

```ts
// from heartland-webhooks-core — the record a handler is handed, unmodified
type HeartlandRecord = Record<string, unknown>;

// from heartland-webhooks-core — what a handler reports back
interface WebhookOutcome {
  ok: boolean;
  details?: Record<string, unknown>;
}
```

<!-- interfaces:start -->

The fence opens here rather than at the top of (b): the block above declares
types this package *consumes*, and the checked region must contain only what
`src/index.ts` actually exports.

### b.b) Contract of the component

```ts
class LoggingTransactionHandler implements TransactionHandler {
  readonly name: string; // 'logging'
  handleTransaction(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome>;
}

class LoggingItemHandler implements ItemHandler {
  readonly name: string; // 'logging'
  handleItemCreated(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome>;
}
```

Both methods always resolve — never reject — with a `WebhookOutcome`.

### b.c) Incoming interfaces

None. This package injects nothing and takes no constructor argument. The
`TenantContext` it logs through arrives as a method parameter, already built
by core's `TenantRegistry`; there is no outbound call here that would need a
caller-supplied client.

<!-- interfaces:end -->

## c) Class diagram

```mermaid
classDiagram
    class TransactionHandler {
        <<interface, core>>
        +name string
        +handleTransaction(record, context) Promise~WebhookOutcome~
    }
    class ItemHandler {
        <<interface, core>>
        +name string
        +handleItemCreated(record, context) Promise~WebhookOutcome~
    }
    class HeartlandRecord {
        <<core>>
    }
    class TenantContext {
        <<core>>
        +logger Logger
    }
    class WebhookOutcome {
        <<core>>
        +ok bool
        +details Record~string, unknown~
    }

    class LoggingTransactionHandler {
        +name
        +handleTransaction(record, context) Promise~WebhookOutcome~
    }
    class LoggingItemHandler {
        +name
        +handleItemCreated(record, context) Promise~WebhookOutcome~
    }
    class safeOutcome {
        +safeOutcome(logger, what, body) WebhookOutcome
    }
    class summarizeRecord {
        +summarizeRecord(record, options) RecordSummary
    }
    class RecordSummaryOptions {
        +valueAllowlist string[]
        +presenceChecks PresenceCheck[]
    }
    class PresenceCheck {
        +label string
        +path string[]
    }
    class RecordSummary {
        +keys string[]
        +values Record~string, LoggableValue~
        +present Record~string, bool~
    }
    class TypeMarker {
        +type string
    }

    LoggingTransactionHandler ..|> TransactionHandler : implements
    LoggingItemHandler ..|> ItemHandler : implements
    LoggingTransactionHandler ..> HeartlandRecord : handleTransaction(record, _)
    LoggingItemHandler ..> HeartlandRecord : handleItemCreated(record, _)
    LoggingTransactionHandler ..> TenantContext : handleTransaction(_, context)
    LoggingItemHandler ..> TenantContext : handleItemCreated(_, context)
    LoggingTransactionHandler ..> safeOutcome : wraps its body in
    LoggingItemHandler ..> safeOutcome : wraps its body in
    safeOutcome --> WebhookOutcome : always returns
    safeOutcome ..> TenantContext : logs via context logger, on failure only
    LoggingTransactionHandler ..> summarizeRecord : calls inside the guarded body, with its own allowlist
    LoggingItemHandler ..> summarizeRecord : calls inside the guarded body, with its own allowlist
    summarizeRecord ..> RecordSummaryOptions : takes
    summarizeRecord --> RecordSummary : returns
    RecordSummaryOptions o-- PresenceCheck : presenceChecks
    RecordSummary o-- TypeMarker : an allowlisted value reduced to a shape marker
```

## d) Class diagram description

**`LoggingTransactionHandler` / `LoggingItemHandler`** are this package's two
exports and the only types a caller touches. Each implements one of core's
handler interfaces and holds its own allowlist and presence checks as module
constants next to the class, not as constructor arguments — extending either
list is a one-line edit to that file, not a change to shared logic.

**`safeOutcome`** is the never-throws seam. Both handlers hand it a closure
— the actual summarize-and-log work — and `safeOutcome` runs that closure in
a `try`, returning whatever `WebhookOutcome` it produced. If the closure
throws, `safeOutcome` reports the failure to `context.logger` in its own
nested `try`/`catch` and returns `{ ok: false, details: { error } }` instead
of letting the exception continue up to the dispatcher. The inner `catch` is
not decoration: it is what stops a broken `Logger` from turning one failure
into a second throw.

**`summarizeRecord`** is the `record-summary` seam the allowlist design lives
behind. It takes a `RecordSummaryOptions` — the handler's own
`valueAllowlist` and `presenceChecks` — and returns a `RecordSummary`
containing every top-level key name, the allowlisted scalar values that were
present, and whether each presence check's path resolved. It never throws:
a record that is not an object degrades to an empty summary rather than
raising.

**`RecordSummaryOptions`** and **`PresenceCheck`** are the inputs each
handler supplies: a flat list of field names safe to log by value, and a set
of `{ label, path }` pairs naming a nested field whose *presence* — never its
value — is worth recording.

**`RecordSummary`** is the reduced, log-safe view `summarizeRecord` hands
back: `keys` (every field name, unfiltered), `values` (the allowlisted
subset, reduced through **`TypeMarker`**), and `present` (one boolean per
presence check).

**`TypeMarker`** is what an allowlisted field becomes if its runtime value is
not a scalar. The allowlist names a *field*, and `HeartlandRecord` carries an
index signature, so nothing stops a future payload from nesting an object or
array under a name this package already trusts for a scalar. Reducing that
value to `{ type: 'object' | 'array' | 'unsupported' }` instead of logging it
keeps the allowlist's promise: only the scalars it names are ever logged,
never whatever structure happens to arrive under that name.

**`HeartlandRecord`**, **`TenantContext`**, and **`WebhookOutcome`** are
core's types, shown here only as the boundary this package's two classes
cross: the record in, the tenant's logger (reached through
`context.logger`) for every log line, and the outcome out.

## e) Sequence diagram

`LoggingItemHandler.handleItemCreated` follows the identical flow under a
different method name and a different allowlist/presence-check pair; the
diagram below is drawn once for `LoggingTransactionHandler` and that
equivalence is called out rather than duplicated.

```mermaid
sequenceDiagram
    participant D as Dispatcher
    participant H as LoggingTransactionHandler
    participant S as safeOutcome
    participant SR as summarizeRecord
    participant L as Logger (context.logger)

    note over H: LoggingItemHandler.handleItemCreated follows the same flow,<br/>with its own allowlist and presence checks

    D->>H: handleTransaction(record, context)
    H->>S: safeOutcome(context.logger, "summarizing a transaction record", body)
    S->>SR: body() calls summarizeRecord(record, { valueAllowlist, presenceChecks })

    alt record is not a usable object
        SR-->>S: { keys: [], values: {}, present: {} }
    else record is a usable object
        SR->>SR: for each allowlisted name present, reduce the value
        note right of SR: a scalar passes through unchanged<br/>an object or array becomes a TypeMarker
        SR->>SR: for each presence check, test whether the path resolves
        SR-->>S: RecordSummary { keys, values, present }
    end

    S->>L: info("transaction record received", summary)
    S->>L: debug("transaction record (full)", record)
    note right of L: suppressed unless ConsoleLogger<br/>was constructed with debugEnabled

    alt body() completed without throwing
        S-->>H: { ok: true, details: { keys, values, present } }
    else summarizeRecord or the logger call threw
        S->>S: catch the throw
        S->>L: error("logging handler failed while summarizing a transaction record", err)
        alt the error-logging call itself throws
            S->>S: catch and discard, never rethrow
        end
        S-->>H: { ok: false, details: { error: "failed while summarizing a transaction record" } }
    end

    H-->>D: WebhookOutcome
    note over D: never a throw, on either branch
```
