import { HeartlandRecord } from 'heartland-webhooks-core';

/**
 * A safe-to-log scalar. `undefined` is never a value in this map — a field is
 * either absent from the summary or present with one of these.
 */
export type LoggableScalar = string | number | boolean | null;

/**
 * Stands in for an allowlisted field whose runtime value turned out to be an
 * object or array.
 *
 * The allowlist names a *field*, not a *shape*. `Ticket` and `InventoryItem`
 * both carry an index signature, so nothing stops a future Heartland payload
 * from nesting an object under a name this package already trusted for a
 * scalar — and logging that object wholesale would smuggle an unreviewed
 * field past the allowlist through the back door. Reducing it to a marker
 * keeps the promise the allowlist makes: only scalars we named are ever
 * logged.
 */
export interface TypeMarker {
  readonly type: 'object' | 'array' | 'unsupported';
}

export type LoggableValue = LoggableScalar | TypeMarker;

/**
 * Names a nested field whose *presence* (not value) is diagnostic.
 *
 * `path` is the list of keys to walk, not a dot-joined string — Heartland
 * field names can themselves contain punctuation (`'completed?'`), so a
 * literal path segment list avoids inventing an escaping rule for a
 * delimiter.
 */
export interface PresenceCheck {
  readonly label: string;
  readonly path: readonly string[];
}

export interface RecordSummaryOptions {
  /** Top-level field names whose scalar value is known-safe to log. */
  readonly valueAllowlist: readonly string[];
  readonly presenceChecks: readonly PresenceCheck[];
}

export interface RecordSummary {
  /** Every top-level field name on the record, in insertion order. */
  readonly keys: string[];
  /** Allowlisted fields that were present, reduced per {@link toLoggableValue}. */
  readonly values: Readonly<Record<string, LoggableValue>>;
  /** Whether each {@link PresenceCheck.path} resolved to an existing key. */
  readonly present: Readonly<Record<string, boolean>>;
}

/**
 * Reduce a record to what this package is willing to put in a log line: field
 * names, an allowlisted subset of scalar values, and whether a handful of
 * fields the design depends on exist.
 *
 * Never throws. `record` is `Record<string, unknown>` by contract
 * (`HeartlandRecord`), but this runs permanently against live traffic, so a
 * value that violates that contract at runtime degrades to an empty summary
 * rather than taking down the handler that calls this.
 */
export function summarizeRecord(
  record: HeartlandRecord,
  options: RecordSummaryOptions
): RecordSummary {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { keys: [], values: {}, present: {} };
  }

  const keys = Object.keys(record);

  const values: Record<string, LoggableValue> = {};
  for (const name of options.valueAllowlist) {
    if (name in record) {
      values[name] = toLoggableValue(record[name]);
    }
  }

  const present: Record<string, boolean> = {};
  for (const check of options.presenceChecks) {
    present[check.label] = pathPresent(record, check.path);
  }

  return { keys, values, present };
}

/**
 * Reduce one value to a {@link LoggableValue}: itself, if it is already a
 * scalar, otherwise a marker naming its shape without reading into it.
 */
function toLoggableValue(value: unknown): LoggableValue {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return { type: 'array' };
  }
  if (typeof value === 'object') {
    return { type: 'object' };
  }
  // function, symbol, bigint, or (explicit) undefined — none of which
  // Heartland's JSON responses produce, but `HeartlandRecord` does not rule
  // them out at the type level.
  return { type: 'unsupported' };
}

/**
 * Whether every segment of `path` resolves to an existing key, without
 * reading the leaf value. Presence is about the *key*, not the value — a
 * field explicitly sent as `null` still counts as present, consistent with
 * core's `getXOrNull` distinction between "not sent" and "sent as null"
 * (`heartland-webhooks-core/design/04-conventions.md`).
 */
function pathPresent(record: HeartlandRecord, path: readonly string[]): boolean {
  let current: unknown = record;
  for (const segment of path) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      return false;
    }
    if (!(segment in (current as Record<string, unknown>))) {
      return false;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return true;
}
