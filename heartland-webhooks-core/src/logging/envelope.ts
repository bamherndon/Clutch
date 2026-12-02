import { APIGatewayProxyEventV2 } from 'aws-lambda';

/**
 * Header values safe to log by default.
 *
 * Narrow on purpose, and an allowlist rather than a denylist of sensitive
 * names: a denylist fails open, and the header that leaks is the one nobody
 * thought to list — which here is a header we have not invented yet
 * ([ADR-0009](../../design/adr/0009-log-header-names-allowlist-values.md)).
 */
export const DEFAULT_HEADER_VALUE_ALLOWLIST: readonly string[] = [
  'content-type',
  'content-length',
  'user-agent',
  'x-amzn-trace-id',
];

export interface DescribeEnvelopeOptions {
  /**
   * Header names whose values may be logged, matched case-insensitively.
   * Defaults to {@link DEFAULT_HEADER_VALUE_ALLOWLIST}.
   *
   * A parameter rather than a constant because width is a per-deployment
   * decision: the probe for Heartland's actual request shape
   * (`design/06-open-questions.md`) needs to read headers that production must
   * never log, and a non-production deployment can widen this deliberately
   * without production inheriting it.
   */
  headerValueAllowlist?: readonly string[];
}

/**
 * The fields worth logging about an inbound request, with header values
 * filtered.
 *
 * Every header *name* is emitted and only allowlisted *values* are: an unknown
 * name is diagnostic and carries no secret, while whatever authentication
 * scheme Heartland eventually offers will arrive as a header value and would
 * otherwise be written to CloudWatch on every invocation
 * ([ADR-0009](../../design/adr/0009-log-header-names-allowlist-values.md)).
 * Names alone also answer the question that matters most while the scheme is
 * unknown — whether a given header is present at all.
 *
 * Two things are deliberately absent. The **body** is never described here: it
 * is untrusted and the trigger parse already reports what it could not read
 * ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)).
 * The **query string** is not either — `fromQueryString` makes it a routing
 * input, so logging it wholesale would reopen the same leak this closes one
 * level down.
 *
 * Filtering lives here and nowhere else, so there is one place to audit.
 */
export function describeEnvelope(
  event: APIGatewayProxyEventV2,
  options: DescribeEnvelopeOptions = {}
): Record<string, unknown> {
  const allowlist = new Set(
    (options.headerValueAllowlist ?? DEFAULT_HEADER_VALUE_ALLOWLIST).map(
      (name) => name.toLowerCase()
    )
  );

  const headers = event.headers ?? {};
  const headerNames = Object.keys(headers).sort();
  const headerValues: Record<string, string> = {};
  for (const name of headerNames) {
    const value = headers[name];
    if (value !== undefined && allowlist.has(name.toLowerCase())) {
      headerValues[name.toLowerCase()] = value;
    }
  }

  const http = event.requestContext?.http;

  return {
    rawPath: event.rawPath,
    method: http?.method,
    sourceIp: http?.sourceIp,
    requestId: event.requestContext?.requestId,
    timeEpoch: event.requestContext?.timeEpoch,
    headerNames,
    headerValues,
  };
}
