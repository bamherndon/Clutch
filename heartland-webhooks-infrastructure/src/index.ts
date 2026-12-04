/**
 * heartland-webhooks-infrastructure — the deployment side of the webhook
 * pipeline.
 *
 * Two kinds of thing live here, and they ship together because they are two
 * halves of one decision:
 *
 * - **CDK constructs** that create the queue, both DLQs, the two Lambdas, the
 *   CloudFront/WAF edge, and the alarms.
 * - **Runtime code** the receiver loads — the SQS-backed `EventPublisher` and
 *   the environment contract it reads. That cannot live in core, which has
 *   zero runtime dependencies by decision
 *   (`heartland-webhooks-core/design/adr/0004-zero-runtime-dependencies.md`),
 *   and it belongs next to the stack that creates the queues it writes to.
 */

export {
  WebhookPipeline,
  WebhookPipelineProps,
  WebhookPipelineAlarmOptions,
  LambdaSource,
} from './constructs/webhook-pipeline';
export {
  WebhookQueues,
  WebhookQueuesProps,
} from './constructs/webhook-queues';
export { ReceiverEdge, ReceiverEdgeProps } from './constructs/receiver-edge';
export {
  WebhookPipelineStack,
  WebhookPipelineStackProps,
} from './stacks/webhook-pipeline-stack';

export {
  SqsEventPublisher,
  SqsEventPublisherOptions,
  SqsSendClient,
  PublishFailedError,
} from './publishing/sqs-event-publisher';
export {
  WORK_QUEUE_URL_ENV,
  CORE_DLQ_URL_ENV,
  PublisherQueueUrls,
  publisherEnvironment,
  publisherUrlsFromEnvironment,
} from './publishing/environment';

export {
  WebhookEvent,
  WebhookEndpoint,
  WEBHOOK_EVENTS,
  HEARTLAND_EVENT_NAMES,
  webhookPath,
  webhookUrl,
  webhookEndpoints,
  webhookEndpointsFrom,
  tenantLogicalId,
} from './webhook-url';

export {
  ClutchEnvironment,
  CLUTCH_ENVIRONMENTS,
  CLUTCH_ENVIRONMENT_ENV,
  requireClutchEnvironment,
  environmentLogicalId,
  heartlandSecretPath,
} from './clutch-environment';
