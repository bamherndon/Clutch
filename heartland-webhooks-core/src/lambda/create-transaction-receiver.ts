import {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { createTransactionFetcher } from '../fetching/record-fetcher';
import { ReceiverOptions, createReceiver } from './receiver';

export type TransactionReceiverOptions = ReceiverOptions;

/**
 * Build the Lambda entrypoint for Heartland `sales_transaction_completed`
 * webhooks.
 *
 * It is a **receiver**, not a handler of anything: it validates the trigger by
 * reading the ticket back from Heartland, puts that record on the queue, and
 * answers. The business logic runs in the dispatcher, off the queue
 * ([ADR-0007](../../../design/adr/0007-asynchronous-processing-with-dlqs.md)) —
 * which is why no handler appears in these options.
 *
 * ```ts
 * export const handler = createTransactionReceiver({
 *   tenants: [{ tenantId: 'bamherndon', baseUrl, getToken }],
 *   resolveTenant: fromPathSegment(0),
 *   publisher: new SqsEventPublisher(),
 * });
 * ```
 */
export function createTransactionReceiver(
  options: TransactionReceiverOptions
): (
  event: APIGatewayProxyEventV2
) => Promise<APIGatewayProxyStructuredResultV2> {
  return createReceiver(
    'sales_transaction_completed',
    createTransactionFetcher(options.fetchPolicy),
    options
  );
}
