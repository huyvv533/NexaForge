// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  GENESIS_EVENT_HASH,
  computeEventHash,
  newId,
  type EventEnvelopeWithoutHash,
  type EventRecord,
  type EventType,
} from '@nexaforge/contracts';
import { createEventBus, type ListenerFailure } from '../src/index.js';

function makeCommittedEvent(seq: number, type: EventType, payload: Record<string, unknown> = {}): EventRecord {
  const occurredAt = new Date(1_765_000_000_000 + seq * 1000).toISOString();
  const envelope: EventEnvelopeWithoutHash = {
    seq,
    id: newId('evt', 1_765_000_000_000 + seq),
    type,
    schemaVersion: 1,
    occurredAt,
    projectId: newId('proj', 1_765_000_000_000),
    workflowRunId: newId('wfr', 1_765_000_000_000),
    taskId: newId('task', 1_765_000_000_000),
    actor: { kind: 'SYSTEM', component: 'scheduler' },
    payload,
    trust: 'CONTROL_PLANE',
    prevHash: GENESIS_EVENT_HASH,
  };
  return {
    ...envelope,
    hash: computeEventHash(GENESIS_EVENT_HASH, envelope),
  };
}

describe('@nexaforge/event-bus', () => {
  it('delivers typed events, wildcard events, tracks seq watermark, and supports unsubscribe', async () => {
    const bus = createEventBus();
    const transitionedSeen: number[] = [];
    const allSeen: string[] = [];

    const unsubTyped = bus.subscribe('TASK_TRANSITIONED', (evt) => {
      transitionedSeen.push(evt.seq);
    });
    const unsubAll = bus.subscribeAll((evt) => {
      allSeen.push(`${evt.type}:${evt.seq}`);
    });

    expect(bus.listenerCount('TASK_TRANSITIONED')).toBe(2);
    expect(bus.listenerCount('PLAN_ADMITTED')).toBe(1);
    expect(bus.listenerCount()).toBe(2);

    const e1 = makeCommittedEvent(1, 'PLAN_ADMITTED');
    const e2 = makeCommittedEvent(2, 'TASK_TRANSITIONED', { from: 'CREATED', to: 'PLANNED' });
    const reports = await bus.publishBatch([e1, e2]);

    expect(reports).toHaveLength(2);
    expect(reports[0]?.deliveredCount).toBe(1);
    expect(reports[1]?.deliveredCount).toBe(2);
    expect(transitionedSeen).toEqual([2]);
    expect(allSeen).toEqual(['PLAN_ADMITTED:1', 'TASK_TRANSITIONED:2']);
    expect(bus.getLastPublishedSeq()).toBe(2);

    unsubTyped();
    unsubTyped(); // idempotent second call
    expect(bus.listenerCount('TASK_TRANSITIONED')).toBe(1);

    await bus.publish(makeCommittedEvent(3, 'TASK_TRANSITIONED'));
    expect(transitionedSeen).toEqual([2]);
    expect(allSeen).toHaveLength(3);

    unsubAll();
    expect(bus.listenerCount()).toBe(0);
  });

  it('supports once() single-shot listeners and clear()', async () => {
    const bus = createEventBus();
    let calls = 0;
    bus.once('LEASE_ACQUIRED', () => {
      calls += 1;
    });

    await bus.publish(makeCommittedEvent(1, 'LEASE_ACQUIRED'));
    await bus.publish(makeCommittedEvent(2, 'LEASE_ACQUIRED'));
    expect(calls).toBe(1);

    bus.subscribe('RUN_CREATED', () => undefined);
    bus.subscribeAll(() => undefined);
    expect(bus.listenerCount()).toBe(2);
    bus.clear();
    expect(bus.listenerCount()).toBe(0);
  });

  it('isolates throwing/rejecting listeners and redacts secrets + control sequences in error logs', async () => {
    const loggedErrors: Array<{ msg: string; ctx: Record<string, unknown> | undefined }> = [];
    const observedFailures: ListenerFailure[] = [];

    const bus = createEventBus({
      logger: {
        error(msg, ctx) {
          loggedErrors.push({ msg, ctx });
        },
      },
      onListenerError(failure) {
        observedFailures.push(failure);
        if (failure.listenerId === 1) {
          throw new Error('observer failure ignored safely');
        }
      },
    });

    const fakeGithubPat = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
    let healthyDelivered = false;

    bus.subscribe('AGENT_CRASHED', () => {
      throw new Error(`\u001b[31mLeak token ${fakeGithubPat}\u001b[0m`);
    });
    bus.subscribe('AGENT_CRASHED', async () => {
      await Promise.resolve();
      return Promise.reject('string rejection');
    });
    bus.subscribe('AGENT_CRASHED', () => {
      healthyDelivered = true;
    });

    const report = await bus.publish(makeCommittedEvent(5, 'AGENT_CRASHED'));
    expect(healthyDelivered).toBe(true);
    expect(report.deliveredCount).toBe(1);
    expect(report.failures).toHaveLength(2);
    expect(observedFailures).toHaveLength(2);
    expect(loggedErrors).toHaveLength(2);

    const firstMsg = report.failures[0]?.redactedMessage ?? '';
    expect(firstMsg).not.toContain(fakeGithubPat);
    expect(firstMsg).not.toContain('\u001b[31m');
  });
});
