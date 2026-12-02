import { SQSEvent, SQSRecord } from 'aws-lambda';
import { Logger } from 'heartland-webhooks-core';

/**
 * One SQS record carrying `body` verbatim, so a test can hand the dispatcher
 * something that is not a queue message at all.
 */
export function makeRecord(
  body: string,
  options: { messageId?: string; attempt?: number } = {}
): SQSRecord {
  const messageId = options.messageId ?? 'msg-1';
  return {
    messageId,
    receiptHandle: `receipt-${messageId}`,
    body,
    attributes: {
      ApproximateReceiveCount: String(options.attempt ?? 1),
      SentTimestamp: '1700000000000',
      SenderId: 'sender',
      ApproximateFirstReceiveTimestamp: '1700000000000',
    },
    messageAttributes: {},
    md5OfBody: 'd41d8cd98f00b204e9800998ecf8427e',
    eventSource: 'aws:sqs',
    eventSourceARN:
      'arn:aws:sqs:us-east-1:000000000000:clutch-heartland-work',
    awsRegion: 'us-east-1',
  };
}

export function makeEvent(records: SQSRecord[]): SQSEvent {
  return { Records: records };
}

export interface LogLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  tags: string[];
  message: string;
  detail?: unknown;
}

/**
 * A logger that keeps its lines, including the tag stack, so a test can assert
 * on the `[clutch][dispatcher][<tenant>]` shape the design calls for.
 */
export class RecordingLogger implements Logger {
  constructor(
    readonly lines: LogLine[] = [],
    private readonly tags: string[] = []
  ) {}

  debug(message: string, detail?: unknown): void {
    this.lines.push({ level: 'debug', tags: this.tags, message, detail });
  }

  info(message: string, detail?: unknown): void {
    this.lines.push({ level: 'info', tags: this.tags, message, detail });
  }

  warn(message: string, detail?: unknown): void {
    this.lines.push({ level: 'warn', tags: this.tags, message, detail });
  }

  error(message: string, detail?: unknown): void {
    this.lines.push({ level: 'error', tags: this.tags, message, detail });
  }

  child(tag: string): Logger {
    return new RecordingLogger(this.lines, [...this.tags, tag]);
  }

  /** `[clutch][dispatcher][bamherndon] Handling record` style, for assertions. */
  get rendered(): string[] {
    return this.lines.map(
      (line) =>
        `${line.tags.map((tag) => `[${tag}]`).join('')} ${line.message}`
    );
  }

  find(message: string): LogLine | undefined {
    return this.lines.find((line) => line.message.includes(message));
  }
}
