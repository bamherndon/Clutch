import {
  HeartlandRecord,
  ItemHandler,
  QueueEventType,
  TenantContext,
  TransactionHandler,
  WebhookOutcome,
} from 'heartland-webhooks-core';

/**
 * The handlers a dispatcher deployment serves, keyed by the event type that
 * reaches it.
 *
 * Keyed by event type rather than named per handler (`transactionHandler`,
 * `itemHandler`) so that routing a message is a lookup rather than a branch,
 * and so a third event type adds a key instead of an option and a condition.
 * Every key is optional: a deployment usually runs one dispatcher per queue per
 * handler, since the whole reason this is its own Lambda is that each handler
 * wants its own timeout, memory, and concurrency.
 */
export interface DispatcherHandlerSet {
  sales_transaction_completed?: TransactionHandler;
  item_created?: ItemHandler;
}

/**
 * A handler reduced to the two things the dispatcher does with it.
 *
 * The interfaces in core name their methods for their events
 * (`handleTransaction`, `handleItemCreated`), which is right for a handler
 * author and useless for a dispatcher that has just looked one up by key.
 */
export interface BoundHandler {
  readonly name: string;
  supports(record: HeartlandRecord): boolean;
  handle(
    record: HeartlandRecord,
    context: TenantContext
  ): Promise<WebhookOutcome | void>;
}

export type BoundHandlers = Partial<Record<QueueEventType, BoundHandler>>;

/**
 * Adapt each configured handler to {@link BoundHandler}.
 *
 * `supports` is optional on both interfaces; omitting it means "handles
 * everything", so the default is a function returning true rather than a null
 * check at every call site.
 */
export function bindHandlers(handlers: DispatcherHandlerSet): BoundHandlers {
  const bound: BoundHandlers = {};

  const transaction = handlers.sales_transaction_completed;
  if (transaction) {
    bound.sales_transaction_completed = {
      name: transaction.name,
      supports: (record) => transaction.supports?.(record) ?? true,
      handle: (record, context) =>
        transaction.handleTransaction(record, context),
    };
  }

  const item = handlers.item_created;
  if (item) {
    bound.item_created = {
      name: item.name,
      supports: (record) => item.supports?.(record) ?? true,
      handle: (record, context) => item.handleItemCreated(record, context),
    };
  }

  return bound;
}
