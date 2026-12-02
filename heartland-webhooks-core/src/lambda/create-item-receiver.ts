import {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { createItemFetcher } from '../fetching/record-fetcher';
import { ReceiverOptions, createReceiver } from './receiver';

export type ItemReceiverOptions = ReceiverOptions;

/**
 * Build the Lambda entrypoint for Heartland `item_created` webhooks.
 *
 * Identical in shape to {@link createTransactionReceiver}, differing only in
 * which record it reads — the whole reason both are three lines over one shared
 * flow ([ADR-0001](../design/adr/0001-pipeline-over-per-event-lambdas.md)).
 */
export function createItemReceiver(
  options: ItemReceiverOptions
): (
  event: APIGatewayProxyEventV2
) => Promise<APIGatewayProxyStructuredResultV2> {
  return createReceiver(
    'item_created',
    createItemFetcher(options.fetchPolicy),
    options
  );
}
