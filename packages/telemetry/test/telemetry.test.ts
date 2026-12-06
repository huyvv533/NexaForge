import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createLogger,
  createMemoryLogger,
  createNoopLogger,
  createTelemetry,
  DEFAULT_TELEMETRY_CONFIG,
  MemoryLogSink,
  StreamLogSink,
} from '../src/index.js';

describe('@nexaforge/telemetry structured redacting logger & local-first telemetry', () => {
  it('redacts secrets and strips terminal escape sequences across messages, child bindings, and Error fields', () => {
    const { logger, sink } = createMemoryLogger('scheduler', 'debug');
    const fakeKey = 'sk-proj-' + 'TelemetrySecretShouldNeverAppear1234';

    const child = logger.child({
      component: 'scheduler.worker',
      apiKey: 'raw-binding-secret',
      taskId: 'task_01',
    });

    child.info(`Starting run with token ${fakeKey} \x1b]52;c;ZXZpbA==\x07\x1b[32mok\x1b[0m`, {
      err: new Error(`Boom with ghp_${'1234567890abcdefghijklmnopqrstuvwxyzABCD'}`),
      bidi: 'safe\u202Eexe',
    });

    const rec = sink.last();
    expect(rec).toBeDefined();
    if (!rec) return;

    expect(rec.component).toBe('scheduler.worker');
    expect(rec.message).not.toContain(fakeKey);
    expect(rec.message).not.toContain('\x1b');
    expect(rec.message).not.toContain('ZXZpbA==');
    expect(rec.message).toContain('[REDACTED:openai_key:');
    expect(rec.redactionCount).toBeGreaterThanOrEqual(3);

    const serialized = JSON.stringify(rec);
    expect(serialized).not.toContain('raw-binding-secret');
    expect(serialized).not.toContain('1234567890abcdefghijklmnopqrstuvwxyzABCD');
    expect(serialized).toContain('<U+202E>');
  });

  it('supports JSON and pretty StreamLogSink formats, level filtering, ring-buffer eviction, and sink error isolation', () => {
    const jsonOut = new PassThrough();
    const jsonChunks: string[] = [];
    jsonOut.on('data', (c: Buffer) => jsonChunks.push(c.toString('utf8')));

    const prettyOut = new PassThrough();
    const prettyChunks: string[] = [];
    prettyOut.on('data', (c: Buffer) => prettyChunks.push(c.toString('utf8')));

    const throwingSink = {
      write(): void {
        throw new Error('sink disk full');
      },
    };
    const smallRing = new MemoryLogSink(2);

    const log = createLogger({
      component: 'verifier',
      level: 'info',
      sinks: [
        new StreamLogSink({ stream: jsonOut, format: 'json' }),
        new StreamLogSink({ stream: prettyOut, format: 'pretty' }),
        throwingSink,
        smallRing,
      ],
      clock: () => '2026-12-04T10:00:00.000Z',
    });

    log.debug('ignored-below-threshold');
    log.info('first-info', { gate: 'G1' });
    log.warn('second-warn');
    log.error('third-error');

    expect(smallRing.records().length).toBe(2);
    expect(smallRing.records()[0]?.message).toBe('second-warn');
    expect(smallRing.records()[1]?.message).toBe('third-error');

    expect(jsonChunks.join('')).toContain('"message":"first-info"');
    expect(prettyChunks.join('')).toContain('2026-12-04T10:00:00.000Z [INFO] (verifier) first-info {"gate":"G1"}');

    smallRing.clear();
    expect(smallRing.records().length).toBe(0);

    const noop = createNoopLogger();
    noop.error('never-emitted');
    expect(noop.level).toBe('silent');
  });

  it('SEC-NET-01: keeps external telemetry strictly OFF by default and strips non-allowlisted tags', () => {
    expect(DEFAULT_TELEMETRY_CONFIG.telemetryEnabled).toBe(false);

    const telemetry = createTelemetry();
    expect(telemetry.telemetryEnabled).toBe(false);
    expect(telemetry.isEnabled()).toBe(false);

    telemetry.incrementCounter('tasks.completed', 1, {
      adapterId: 'mock',
      repoPath: 'C:\\Users\\secret-user\\private-repo',
      prompt: 'super secret prompt',
    });
    const stopTimer = telemetry.startTimer('gate.duration', { gate: 'G3_TEST_EXECUTION' });
    const elapsed = stopTimer();
    expect(elapsed).toBeGreaterThanOrEqual(0);

    const snap = telemetry.localSnapshot();
    expect(snap.length).toBe(2);
    expect(snap[0]?.tags).toEqual({ adapterId: 'mock' });
    expect(JSON.stringify(snap)).not.toContain('private-repo');
    expect(JSON.stringify(snap)).not.toContain('super secret prompt');

    // Blocked when telemetryEnabled is false
    const blocked = telemetry.buildExportPayload();
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('E_PERMISSION_DENIED');
    }

    // Preview (--print-telemetry) works locally without enabling egress
    const preview = telemetry.buildExportPayload({ previewOnly: true });
    expect(preview.ok).toBe(true);

    // Explicit opt-in enables export payload generation
    telemetry.setOptIn(true, ['usage_counters']);
    expect(telemetry.isEnabled()).toBe(true);
    expect(telemetry.getConfig().consentedAt).not.toBeNull();
    expect(telemetry.buildExportPayload().ok).toBe(true);

    telemetry.setOptIn(false);
    expect(telemetry.isEnabled()).toBe(false);
    telemetry.clear();
    expect(telemetry.localSnapshot().length).toBe(0);

    // Invalid metric names / negative durations ignored; maxSamples ring eviction works
    const tiny = createTelemetry({ maxSamples: 10 });
    tiny.incrementCounter('INVALID UPPERCASE', 1);
    tiny.recordDurationMs('valid.duration', -5);
    for (let i = 0; i < 15; i += 1) {
      tiny.incrementCounter('valid.counter', 1);
    }
    expect(tiny.localSnapshot().length).toBe(10);

    // Circular + Date + Array metadata in logger
    const { logger, sink } = createMemoryLogger('core');
    const nested: Record<string, unknown> = { tag: 'x' };
    nested['self'] = nested;
    logger.debug('with-complex-fields', {
      when: new Date('2026-12-04T00:00:00.000Z'),
      items: ['a', 'b'],
      nested,
    });
    const loggedNested = sink.last()?.fields['nested'] as Record<string, unknown> | undefined;
    expect(loggedNested?.['self']).toBe('[Circular]');
  });
});
