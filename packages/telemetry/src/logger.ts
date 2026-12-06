import {
  redactObject,
  redactSecrets,
  stripControlSequences,
  type KnownSecretRegistry,
} from '@nexaforge/security';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export type ActiveLogLevel = Exclude<LogLevel, 'silent'>;

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

export interface LogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly component: string;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly redactionCount: number;
}

export interface LogSink {
  write(record: LogRecord): void;
}

export class MemoryLogSink implements LogSink {
  private readonly buffer: LogRecord[] = [];
  private readonly maxEntries: number;

  public constructor(maxEntries = 1_000) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public write(record: LogRecord): void {
    if (this.buffer.length >= this.maxEntries) {
      this.buffer.shift();
    }
    this.buffer.push(record);
  }

  public records(): readonly LogRecord[] {
    return [...this.buffer];
  }

  public last(): LogRecord | undefined {
    return this.buffer[this.buffer.length - 1];
  }

  public clear(): void {
    this.buffer.length = 0;
  }
}

export interface StreamLogSinkOptions {
  readonly stream?: NodeJS.WritableStream;
  readonly format?: 'json' | 'pretty';
}

export class StreamLogSink implements LogSink {
  private readonly stream: NodeJS.WritableStream;
  private readonly format: 'json' | 'pretty';

  public constructor(opts: StreamLogSinkOptions = {}) {
    // Always default to stderr so CLI stdout (--json) stays clean
    this.stream = opts.stream ?? process.stderr;
    this.format = opts.format ?? 'json';
  }

  public write(record: LogRecord): void {
    let line: string;
    if (this.format === 'json') {
      line = JSON.stringify(record) + '\n';
    } else {
      const fieldKeys = Object.keys(record.fields);
      const suffix = fieldKeys.length > 0 ? ` ${JSON.stringify(record.fields)}` : '';
      line = `${record.timestamp} [${record.level.toUpperCase()}] (${record.component}) ${record.message}${suffix}\n`;
    }
    try {
      this.stream.write(line);
    } catch {
      // Never allow broken output pipes to crash orchestration
    }
  }
}

function deepStripControls(value: unknown, ancestors: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return stripControlSequences(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => deepStripControls(item, ancestors));
    }
    if (value instanceof Error) {
      return {
        name: stripControlSequences(value.name),
        message: stripControlSequences(value.message),
        ...(value.stack ? { stack: stripControlSequences(value.stack) } : {}),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[stripControlSequences(k)] = deepStripControls(v, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export interface Logger {
  readonly component: string;
  readonly level: LogLevel;
  debug(message: string, fields?: Readonly<Record<string, unknown>>): void;
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
  child(bindings: Readonly<Record<string, unknown>> & { readonly component?: string }): Logger;
}

export interface CreateLoggerOptions {
  readonly component?: string;
  readonly level?: LogLevel;
  readonly sinks?: readonly LogSink[];
  readonly format?: 'json' | 'pretty';
  readonly stream?: NodeJS.WritableStream;
  readonly baseFields?: Readonly<Record<string, unknown>>;
  readonly secretRegistry?: KnownSecretRegistry;
  readonly clock?: () => string;
}

class StructuredLogger implements Logger {
  public readonly component: string;
  public readonly level: LogLevel;
  private readonly sinks: readonly LogSink[];
  private readonly baseFields: Readonly<Record<string, unknown>>;
  private readonly secretRegistry: KnownSecretRegistry | undefined;
  private readonly clock: () => string;

  public constructor(params: {
    readonly component: string;
    readonly level: LogLevel;
    readonly sinks: readonly LogSink[];
    readonly baseFields: Readonly<Record<string, unknown>>;
    readonly secretRegistry?: KnownSecretRegistry;
    readonly clock: () => string;
  }) {
    this.component = stripControlSequences(params.component);
    this.level = params.level;
    this.sinks = params.sinks;
    this.baseFields = params.baseFields;
    this.secretRegistry = params.secretRegistry;
    this.clock = params.clock;
  }

  public debug(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.emit('debug', message, fields);
  }

  public info(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.emit('info', message, fields);
  }

  public warn(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.emit('warn', message, fields);
  }

  public error(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.emit('error', message, fields);
  }

  public child(bindings: Readonly<Record<string, unknown>> & { readonly component?: string }): Logger {
    const { component: nextComponent, ...restBindings } = bindings;
    return new StructuredLogger({
      component: nextComponent ?? this.component,
      level: this.level,
      sinks: this.sinks,
      baseFields: { ...this.baseFields, ...restBindings },
      secretRegistry: this.secretRegistry,
      clock: this.clock,
    });
  }

  private emit(level: ActiveLogLevel, rawMessage: string, callFields?: Readonly<Record<string, unknown>>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.level]) {
      return;
    }

    const strippedMsg = stripControlSequences(rawMessage);
    const redactedMsg = redactSecrets(strippedMsg, { registry: this.secretRegistry });

    const mergedRawFields: Record<string, unknown> = {
      ...this.baseFields,
      ...(callFields ?? {}),
    };
    const strippedFields = deepStripControls(mergedRawFields) as Record<string, unknown>;
    const redactedFields = redactObject(strippedFields, { registry: this.secretRegistry });

    const record: LogRecord = {
      timestamp: this.clock(),
      level,
      component: this.component,
      message: redactedMsg.text,
      fields: redactedFields.value,
      redactionCount: redactedMsg.redactionCount + redactedFields.redactionCount,
    };

    for (const sink of this.sinks) {
      try {
        sink.write(record);
      } catch {
        // Isolate sink errors from caller control flow
      }
    }
  }
}

export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const level = opts.level ?? 'info';
  const sinks =
    opts.sinks ??
    (level === 'silent' ? [] : [new StreamLogSink({ stream: opts.stream, format: opts.format ?? 'json' })]);

  return new StructuredLogger({
    component: opts.component ?? 'nexaforge',
    level,
    sinks,
    baseFields: opts.baseFields ?? {},
    secretRegistry: opts.secretRegistry,
    clock: opts.clock ?? (() => new Date().toISOString()),
  });
}

export function createNoopLogger(component = 'noop'): Logger {
  return createLogger({ component, level: 'silent', sinks: [] });
}

export function createMemoryLogger(
  component = 'test',
  level: LogLevel = 'debug',
): { readonly logger: Logger; readonly sink: MemoryLogSink } {
  const sink = new MemoryLogSink();
  const logger = createLogger({ component, level, sinks: [sink] });
  return { logger, sink };
}
