/**
 * Apache-2.0 — NexaForge Unified Adapter SDK (@nexaforge/sdk)
 * Deterministic in-memory AdapterRegistry with production mock guardrails.
 */
import {
  createNexaError,
  err,
  NexaForgeError,
  ok,
  type AdapterId,
  type AgentAdapter,
  type CapabilityReport,
  type DiscoveryResult,
  type HealthStatus,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';

export function isMockExecutionPermitted(opts?: {
  readonly allowMock?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (opts?.allowMock === true) {
    return true;
  }
  const env = opts?.env ?? process.env;
  const mode = env['NEXAFORGE_ENV'];
  return mode === 'test' || mode === 'demo';
}

export interface RegisterAdapterOptions {
  readonly replace?: boolean;
}

export interface ListAdaptersOptions {
  readonly includeMock?: boolean;
}

export interface ResolveAdapterOptions {
  readonly allowMock?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface DiscoveredAdapterRecord {
  readonly adapterId: AdapterId;
  readonly discovery: Result<DiscoveryResult, NexaError>;
}

export interface AdapterHealthRecord {
  readonly adapterId: AdapterId;
  readonly health: HealthStatus;
}

export class AdapterRegistry {
  private readonly adapters = new Map<AdapterId, AgentAdapter>();

  public register(adapter: AgentAdapter, opts?: RegisterAdapterOptions): void {
    if (this.adapters.has(adapter.id) && opts?.replace !== true) {
      throw new NexaForgeError(
        'E_VALIDATION',
        `Adapter '${adapter.id}' is already registered in AdapterRegistry`,
        {
          retriable: false,
          details: { adapterId: adapter.id },
        },
      );
    }
    this.adapters.set(adapter.id, adapter);
  }

  public unregister(adapterId: AdapterId): boolean {
    return this.adapters.delete(adapterId);
  }

  public clear(): void {
    this.adapters.clear();
  }

  public has(adapterId: AdapterId): boolean {
    return this.adapters.has(adapterId);
  }

  public get(adapterId: AdapterId): AgentAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  /**
   * Resolves an adapter by ID while enforcing the production guardrail on `'mock'`:
   * `'mock'` cannot be resolved for execution unless `allowMock: true` or
   * `NEXAFORGE_ENV` is `'test'` | `'demo'`.
   */
  public resolve(
    adapterId: AdapterId,
    opts?: ResolveAdapterOptions,
  ): Result<AgentAdapter, NexaError> {
    if (adapterId === 'mock' && !isMockExecutionPermitted(opts)) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          'Mock adapter is restricted to test/demo environments (set allowMock: true or NEXAFORGE_ENV=test|demo)',
          {
            retriable: false,
            details: { adapterId: 'mock' },
          },
        ),
      );
    }
    const found = this.adapters.get(adapterId);
    if (!found) {
      return err(
        createNexaError('E_ADAPTER_UNAVAILABLE', `Adapter '${adapterId}' is not registered`, {
          retriable: false,
          details: { adapterId },
        }),
      );
    }
    return ok(found);
  }

  /**
   * Deterministic lexicographical listing. Excludes `'mock'` by default unless
   * `includeMock: true` so production listings never silently mix mock agents with real CLIs.
   */
  public list(opts?: ListAdaptersOptions): readonly AgentAdapter[] {
    const includeMock = opts?.includeMock ?? false;
    return [...this.adapters.values()]
      .filter((adapter) => includeMock || adapter.id !== 'mock')
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  public async discoverAll(opts?: ListAdaptersOptions): Promise<readonly DiscoveredAdapterRecord[]> {
    const entries = this.list(opts);
    const out: DiscoveredAdapterRecord[] = [];
    for (const adapter of entries) {
      const discovery = await adapter.discover();
      out.push({ adapterId: adapter.id, discovery });
    }
    return out;
  }

  public async checkHealthAll(opts?: ListAdaptersOptions): Promise<readonly AdapterHealthRecord[]> {
    const entries = this.list(opts);
    const out: AdapterHealthRecord[] = [];
    for (const adapter of entries) {
      const health = await adapter.getHealthStatus();
      out.push({ adapterId: adapter.id, health });
    }
    return out;
  }

  public async reportAllCapabilities(
    opts?: ListAdaptersOptions,
  ): Promise<ReadonlyMap<AdapterId, CapabilityReport>> {
    const entries = this.list(opts);
    const map = new Map<AdapterId, CapabilityReport>();
    for (const adapter of entries) {
      map.set(adapter.id, await adapter.reportCapabilities());
    }
    return map;
  }
}
