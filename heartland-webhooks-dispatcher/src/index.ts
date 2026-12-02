/**
 * heartland-webhooks-dispatcher
 *
 * The queue side of the Heartland webhook pipeline: consume validated records
 * the receiver enqueued, attribute each to its tenant, and invoke the handler
 * that owns the event. Its own package because it is its own Lambda, with its
 * own timeout, memory, and concurrency
 * (`design/02-modules.md`).
 *
 * It holds no business logic — handlers arrive injected, exactly as they do in
 * `heartland-webhooks-core` — and no AWS SDK: the one thing it needs to write
 * is supplied as a function.
 */

export {
  createDispatcherLambda,
  DispatcherOptions,
} from './dispatch/create-dispatcher-lambda';
export {
  DispatcherHandlerSet,
  BoundHandler,
  BoundHandlers,
  bindHandlers,
} from './dispatch/handler-set';
export { PoisonMessage, QuarantineSink } from './dispatch/poison';
export {
  MessageDisposition,
  MessageResult,
  MessageDispatcherOptions,
  createMessageDispatcher,
} from './dispatch/dispatch-message';
export {
  MAX_DETAILS_BYTES,
  BoundedDetails,
  boundDetails,
} from './logging/outcome-details';
