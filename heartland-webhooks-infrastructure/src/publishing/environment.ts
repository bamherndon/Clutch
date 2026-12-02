/**
 * The queue URLs the stack writes and the receiver reads, named once.
 *
 * `OperationalHooks` shipped a handler reading `TOYHOUSE_MASTER_DATA_S3_PATH`
 * while its CDK stack set `TOYHOUSE_MASTER_DATA_S3_URI`, so the lookup could
 * never work and nothing failed until runtime (see the repo `CLAUDE.md`). The
 * fix is not a synth-time assertion that the two spellings match — it is
 * having one spelling. {@link publisherEnvironment} produces the stack's
 * `environment` block and {@link publisherUrlsFromEnvironment} reads it, both
 * from the constants below, so a rename is a compile error rather than a
 * deployment that half-works.
 *
 * This is also the one legitimate `process.env` read in the system. Core's
 * invariant is that *tenant* configuration never comes from the environment
 * (`CLAUDE.md`), and a queue URL is not tenant configuration: it is the
 * identity of a resource in the deployment the Lambda is part of, the same
 * class of value as the function's own ARN. It is read once at module
 * initialization in the receiver's entry point, never inside a handler.
 */

/** Env var holding the URL of the shared work queue. */
export const WORK_QUEUE_URL_ENV = 'CLUTCH_WORK_QUEUE_URL';

/** Env var holding the URL of the core DLQ (parked triggers). */
export const CORE_DLQ_URL_ENV = 'CLUTCH_CORE_DLQ_URL';

/** The two queues the receiver writes to. */
export interface PublisherQueueUrls {
  /** Validated records, on their way to a handler. */
  workQueueUrl: string;
  /**
   * Triggers we could not turn into a record.
   *
   * Written explicitly by the receiver. The receiver is not consuming a queue,
   * so there is no redrive policy to lean on — unlike the handler DLQ, which
   * SQS fills on its own.
   */
  coreDlqUrl: string;
}

/** The `environment` block a receiver Lambda needs to publish. */
export function publisherEnvironment(
  urls: PublisherQueueUrls
): Record<string, string> {
  return {
    [WORK_QUEUE_URL_ENV]: urls.workQueueUrl,
    [CORE_DLQ_URL_ENV]: urls.coreDlqUrl,
  };
}

/**
 * Read the queue URLs back, failing loudly on a missing one.
 *
 * Throws rather than defaulting. A receiver with no work queue has nowhere to
 * put the record it just fetched, and a receiver with no core DLQ cannot park
 * a failed fetch — both are deployments that would answer `accepted` and lose
 * every event, which is the exact failure the queue was introduced to end.
 */
export function publisherUrlsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env
): PublisherQueueUrls {
  return {
    workQueueUrl: required(env, WORK_QUEUE_URL_ENV),
    coreDlqUrl: required(env, CORE_DLQ_URL_ENV),
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is not set. It is set by the WebhookPipeline construct in ` +
        'heartland-webhooks-infrastructure; a receiver deployed without it ' +
        'cannot enqueue anything.'
    );
  }
  return value;
}
