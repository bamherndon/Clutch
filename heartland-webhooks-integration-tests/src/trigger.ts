/**
 * Posting to a webhook endpoint, the way Heartland would.
 *
 * `parseTrigger` (heartland-webhooks-core/src/parsing/trigger.ts) reads a
 * numeric top-level `id` and nothing else, so that is all a trigger body
 * needs to be. Built as a function rather than copy-pasted JSON at each call
 * site, per the task's instruction to use core's own shapes rather than
 * hand-rolling the envelope — the one place that is not literally true is
 * here, because the receiver's *input* has no builder in core (only
 * `QueueMessage`/`ParkedTrigger`, its outputs, do). This mirrors
 * `parseTrigger`'s contract exactly, by reading the same file.
 */

export interface WebhookResponse {
  httpStatus: number;
  /** Always 200 by convention (see CLAUDE.md); this is here so a test that
   * ever sees otherwise fails loudly rather than being misread. */
  body: Record<string, unknown>;
}

export function triggerBody(recordId: number): string {
  return JSON.stringify({ id: recordId });
}

/**
 * POST an arbitrary string body. Used to construct the "unparseable trigger"
 * case (test 3) deliberately — `parseTrigger` rejects invalid JSON and a
 * JSON value with no numeric `id`, so either is a legitimate way to
 * provoke it.
 */
export async function postTriggerBody(
  url: string,
  body: string
): Promise<WebhookResponse> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (err) {
    throw new Error(
      `Webhook endpoint ${url} did not return JSON (HTTP ${response.status}): ${String(err)}`
    );
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`Webhook endpoint ${url} returned a non-object body`);
  }

  return { httpStatus: response.status, body: parsed as Record<string, unknown> };
}

export function postTrigger(url: string, recordId: number): Promise<WebhookResponse> {
  return postTriggerBody(url, triggerBody(recordId));
}
