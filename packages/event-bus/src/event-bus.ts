// SPDX-License-Identifier: Apache-2.0
import type { EventRecord, EventType } from '@nexaforge/contracts';
import { redactSecrets, stripControlSequences } from '@nexaforge/security';

export interface EventBusLogger {
  error(message: string, context?: Record<string, unknown>): void;
  debug?(message: string, context?: Record<string, unknown>): void;
}

export type TypedEventRecord<T extends EventType = EventType> = EventRecord & {
  readonly type: T;
};

export type EventListener<T extends EventType = EventType> = (
  event: TypedEventRecord<T>,
) => void | Promise<void>;

export type Unsubscribe = () => void;

export interface ListenerFailure {
  readonly eventId: string;
  readonly eventSeq: number;
  readonly eventType: EventType;
  readonly listenerId: number;
  readonly redactedMessage: string;
}

export interface PublishReport {
  readonly eventId: string;
  readonly eventSeq: number;
  readonly deliveredCount: number;
  readonly failures: readonly ListenerFailure[];
}

export interface EventBusOptions {
  readonly logger?: EventBusLogger;
  readonly onListenerError?: (failure: ListenerFailure) => void;
}

interface RegisteredEntry {
  readonly id: number;
  readonly once: boolean;
  readonly handler: (event: EventRecord) => void | Promise<void>;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === 'string'
        ? err
        : 'Unknown listener error';
  const stripped = stripControlSequences(raw);
  return redactSecrets(stripped).text;
}

/**
 * Typed post-commit transactional outbox pub/sub bus.
 *
 * Architectural guarantee:
 * - Only committed `EventRecord`s from `@nexaforge/database#EventStore` should be published.
 * - Each subscriber executes in isolation: a throwing or rejecting listener NEVER aborts
 *   delivery to remaining subscribers or throws back into the state-machine caller.
 */
export class EventBus {
  private nextListenerId = 1;
  private readonly typedListeners = new Map<EventType, Map<number, RegisteredEntry>>();
  private readonly wildcardListeners = new Map<number, RegisteredEntry>();
  private readonly logger: EventBusLogger | undefined;
  private readonly onListenerError: ((failure: ListenerFailure) => void) | undefined;
  private lastPublishedSeq = 0;

  public constructor(options: EventBusOptions = {}) {
    this.logger = options.logger;
    this.onListenerError = options.onListenerError;
  }

  public subscribe<T extends EventType>(
    type: T,
    listener: EventListener<T>,
  ): Unsubscribe {
    return this.registerTyped(type, listener, false);
  }

  public once<T extends EventType>(
    type: T,
    listener: EventListener<T>,
  ): Unsubscribe {
    return this.registerTyped(type, listener, true);
  }

  public subscribeAll(listener: EventListener<EventType>): Unsubscribe {
    const id = this.nextListenerId++;
    this.wildcardListeners.set(id, {
      id,
      once: false,
      handler: listener,
    });
    return () => {
      this.wildcardListeners.delete(id);
    };
  }

  public async publish(event: EventRecord): Promise<PublishReport> {
    if (event.seq > this.lastPublishedSeq) {
      this.lastPublishedSeq = event.seq;
    }

    const bucket = this.typedListeners.get(event.type);
    const snapshotTyped = bucket ? [...bucket.values()] : [];
    const snapshotWildcard = [...this.wildcardListeners.values()];

    for (const entry of snapshotTyped) {
      if (entry.once) {
        bucket?.delete(entry.id);
      }
    }

    const allEntries = [...snapshotTyped, ...snapshotWildcard];
    let deliveredCount = 0;
    const failures: ListenerFailure[] = [];

    for (const entry of allEntries) {
      try {
        await entry.handler(event);
        deliveredCount += 1;
      } catch (err: unknown) {
        const failure: ListenerFailure = {
          eventId: event.id,
          eventSeq: event.seq,
          eventType: event.type,
          listenerId: entry.id,
          redactedMessage: sanitizeErrorMessage(err),
        };
        failures.push(failure);
        this.logger?.error('EventBus listener failed', {
          eventId: failure.eventId,
          eventSeq: failure.eventSeq,
          eventType: failure.eventType,
          listenerId: failure.listenerId,
          error: failure.redactedMessage,
        });
        if (this.onListenerError) {
          try {
            this.onListenerError(failure);
          } catch {
            // Never allow error observer to disrupt delivery loop.
          }
        }
      }
    }

    return {
      eventId: event.id,
      eventSeq: event.seq,
      deliveredCount,
      failures,
    };
  }

  public async publishBatch(events: readonly EventRecord[]): Promise<readonly PublishReport[]> {
    const reports: PublishReport[] = [];
    for (const event of events) {
      reports.push(await this.publish(event));
    }
    return reports;
  }

  public listenerCount(type?: EventType): number {
    if (type !== undefined) {
      return (this.typedListeners.get(type)?.size ?? 0) + this.wildcardListeners.size;
    }
    let total = this.wildcardListeners.size;
    for (const bucket of this.typedListeners.values()) {
      total += bucket.size;
    }
    return total;
  }

  public getLastPublishedSeq(): number {
    return this.lastPublishedSeq;
  }

  public clear(): void {
    this.typedListeners.clear();
    this.wildcardListeners.clear();
  }

  private registerTyped<T extends EventType>(
    type: T,
    listener: EventListener<T>,
    once: boolean,
  ): Unsubscribe {
    const id = this.nextListenerId++;
    let bucket = this.typedListeners.get(type);
    if (!bucket) {
      bucket = new Map<number, RegisteredEntry>();
      this.typedListeners.set(type, bucket);
    }
    bucket.set(id, {
      id,
      once,
      handler: (evt: EventRecord) => listener(evt as TypedEventRecord<T>),
    });
    return () => {
      const current = this.typedListeners.get(type);
      if (!current) {
        return;
      }
      current.delete(id);
      if (current.size === 0) {
        this.typedListeners.delete(type);
      }
    };
  }
}

export function createEventBus(options?: EventBusOptions): EventBus {
  return new EventBus(options);
}
