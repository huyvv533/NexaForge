import type { NexaError, Result } from '@nexaforge/contracts';
import {
  enforceSecretFreeExport,
  err,
  makeSecurityError,
  ok,
  redactObject,
  stripControlSequences,
} from '@nexaforge/security';

export type TelemetryCategory = 'usage_counters' | 'durations' | 'adapter_health';

export interface TelemetryConfig {
  /** Strictly false by default (SC-NET-01). */
  readonly telemetryEnabled: boolean;
  readonly consentedAt: string | null;
  readonly categories: readonly TelemetryCategory[];
}

export const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  telemetryEnabled: false,
  consentedAt: null,
  categories: [],
} as const;

const SAFE_METRIC_NAME_RE = /^[a-z][a-z0-9._-]{1,63}$/;
const ALLOWED_TAG_KEYS = new Set<string>(['adapterId', 'osFamily', 'outcome', 'gate', 'state', 'tier']);

export interface MetricSample {
  readonly name: string;
  readonly kind: 'counter' | 'duration_ms';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
  readonly recordedAt: string;
}

export interface TelemetryExportPayload {
  readonly schemaVersion: 1;
  readonly nexaforgeVersion: string;
  readonly osFamily: NodeJS.Platform;
  readonly generatedAt: string;
  readonly samples: readonly MetricSample[];
}

function sanitizeTags(rawTags?: Readonly<Record<string, string>>): Record<string, string> {
  if (!rawTags) {
    return {};
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawTags)) {
    // Allowlist tag keys so file paths, repo names, prompts, or usernames can never enter metrics
    if (!ALLOWED_TAG_KEYS.has(k)) {
      continue;
    }
    const stripped = stripControlSequences(v).slice(0, 64);
    const redacted = redactObject({ val: stripped }).value.val;
    clean[k] = redacted;
  }
  return clean;
}

export class TelemetryCollector {
  private config: TelemetryConfig;
  private readonly samples: MetricSample[] = [];
  private readonly maxSamples: number;
  private readonly nexaforgeVersion: string;

  public constructor(opts: {
    readonly config?: Partial<TelemetryConfig>;
    readonly maxSamples?: number;
    readonly nexaforgeVersion?: string;
  } = {}) {
    const enabled = opts.config?.telemetryEnabled ?? false;
    this.config = {
      telemetryEnabled: enabled,
      consentedAt: enabled ? (opts.config?.consentedAt ?? new Date().toISOString()) : null,
      categories: enabled ? (opts.config?.categories ?? ['usage_counters', 'durations']) : [],
    };
    this.maxSamples = Math.max(10, opts.maxSamples ?? 2_000);
    this.nexaforgeVersion = opts.nexaforgeVersion ?? '0.1.0';
  }

  public get telemetryEnabled(): boolean {
    return this.config.telemetryEnabled;
  }

  public isEnabled(): boolean {
    return this.config.telemetryEnabled;
  }

  public getConfig(): TelemetryConfig {
    return { ...this.config, categories: [...this.config.categories] };
  }

  public setOptIn(enabled: boolean, categories: readonly TelemetryCategory[] = ['usage_counters', 'durations']): void {
    this.config = {
      telemetryEnabled: enabled,
      consentedAt: enabled ? new Date().toISOString() : null,
      categories: enabled ? [...categories] : [],
    };
  }

  public incrementCounter(name: string, delta = 1, tags?: Readonly<Record<string, string>>): void {
    if (!SAFE_METRIC_NAME_RE.test(name) || !Number.isFinite(delta)) {
      return;
    }
    this.pushSample({
      name,
      kind: 'counter',
      value: delta,
      tags: sanitizeTags(tags),
      recordedAt: new Date().toISOString(),
    });
  }

  public recordDurationMs(name: string, durationMs: number, tags?: Readonly<Record<string, string>>): void {
    if (!SAFE_METRIC_NAME_RE.test(name) || !Number.isFinite(durationMs) || durationMs < 0) {
      return;
    }
    this.pushSample({
      name,
      kind: 'duration_ms',
      value: Math.round(durationMs),
      tags: sanitizeTags(tags),
      recordedAt: new Date().toISOString(),
    });
  }

  public startTimer(name: string, tags?: Readonly<Record<string, string>>): () => number {
    const startNs = process.hrtime.bigint();
    return () => {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      this.recordDurationMs(name, elapsedMs, tags);
      return elapsedMs;
    };
  }

  public localSnapshot(): readonly MetricSample[] {
    return [...this.samples];
  }

  public clear(): void {
    this.samples.length = 0;
  }

  /**
   * Builds a strictly schema-allowlisted, redacted telemetry payload.
   * Refuses with E_PERMISSION_DENIED when telemetryEnabled is false unless previewOnly=true (--print-telemetry).
   * Makes ZERO network calls (SC-NET-01 / SC-NET-02).
   */
  public buildExportPayload(opts: { readonly previewOnly?: boolean } = {}): Result<TelemetryExportPayload, NexaError> {
    if (!this.config.telemetryEnabled && !opts.previewOnly) {
      return err(
        makeSecurityError(
          'E_PERMISSION_DENIED',
          'External telemetry is disabled by default (SC-NET-01)',
          { telemetryEnabled: false },
          false,
        ),
      );
    }

    const rawPayload: TelemetryExportPayload = {
      schemaVersion: 1,
      nexaforgeVersion: this.nexaforgeVersion,
      osFamily: process.platform,
      generatedAt: new Date().toISOString(),
      samples: [...this.samples],
    };

    const redacted = redactObject(rawPayload).value;
    const serialized = JSON.stringify(redacted);
    const gate = enforceSecretFreeExport(serialized);
    if (!gate.ok) {
      return gate;
    }
    return ok(redacted);
  }

  private pushSample(sample: MetricSample): void {
    if (this.samples.length >= this.maxSamples) {
      this.samples.shift();
    }
    this.samples.push(sample);
  }
}

export function createTelemetry(opts?: ConstructorParameters<typeof TelemetryCollector>[0]): TelemetryCollector {
  return new TelemetryCollector(opts);
}
