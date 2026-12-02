/**
 * The 8 KB bound on `WebhookOutcome.details`
 * ([ADR-0010](../../../heartland-webhooks-core/design/adr/0010-bound-outcome-details.md)).
 *
 * The ADR wrote the cap for a response body. The handler now runs off a queue,
 * so `details` has no synchronous consumer at all and the cap applies to what
 * reaches the **logs** — which is here, in the dispatcher, rather than in
 * core's `response.ts`. The rule it encodes is unchanged: summary goes in
 * `details`, volume goes to `context.logger`.
 */

/**
 * Serialized bytes of `details` that still get logged verbatim.
 *
 * A constant, not an option: a handler's reporting contract should not vary by
 * deployment, and no caller has a reason to want a different number. 8 KB is a
 * judgment — roughly "as much as an operator will actually read in a terminal"
 * — and sits far below the CloudWatch line limit, so no platform limit is the
 * binding constraint.
 */
export const MAX_DETAILS_BYTES = 8 * 1024;

export interface BoundedDetails {
  /**
   * What to log at `info`: either `details` verbatim, or a marker standing in
   * for it.
   */
  loggable: Record<string, unknown> | undefined;
  /**
   * The original value, present only when {@link loggable} is a marker. Log it
   * once at `debug`, where it costs nothing in a deployment that suppresses
   * debug and is recoverable in one that does not.
   */
  overflow?: Record<string, unknown>;
}

/**
 * Replace oversized or unserializable `details` with a marker describing it.
 *
 * Replacement rather than clipping, because truncating serialized JSON yields
 * invalid JSON, and a log line that cannot be parsed is worse than one that
 * says it was truncated.
 */
export function boundDetails(
  details: Record<string, unknown> | undefined
): BoundedDetails {
  if (details === undefined) {
    return { loggable: undefined };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(details) ?? 'undefined';
  } catch (err) {
    // A circular structure or a BigInt. The handler's bug, not ours — say so
    // in the line and keep the invocation alive, because the work it is
    // reporting on already succeeded.
    return {
      loggable: { unserializable: true, reason: String(err) },
      overflow: details,
    };
  }

  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= MAX_DETAILS_BYTES) {
    return { loggable: details };
  }

  return {
    loggable: { truncated: true, bytes },
    overflow: details,
  };
}
