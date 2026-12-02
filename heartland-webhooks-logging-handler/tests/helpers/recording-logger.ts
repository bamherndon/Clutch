import { Logger } from 'heartland-webhooks-core';

export interface LogLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  tags: string[];
  message: string;
  detail?: unknown;
}

/**
 * A logger that keeps every line it was given, so a test can assert on what
 * was logged — and, just as importantly, on what was not.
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

  find(message: string): LogLine | undefined {
    return this.lines.find((line) => line.message.includes(message));
  }

  atLevel(level: LogLine['level']): LogLine[] {
    return this.lines.filter((line) => line.level === level);
  }
}
