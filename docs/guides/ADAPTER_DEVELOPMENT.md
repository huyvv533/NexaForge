# Custom Adapter Development Guide (`@nexaforge/sdk`)

NexaForge is designed so external developers and enterprise teams can build, test, and run custom `AgentAdapter` plugins using **only** public `@nexaforge/contracts` and `@nexaforge/sdk` APIs—**without modifying a single line of `@nexaforge/core`**.

> **Complete Runnable Reference:** Inspect [`examples/custom-adapter-plugin`](../../examples/custom-adapter-plugin/src/index.ts) and [`tests/ecosystem-extensibility`](../../tests/ecosystem-extensibility) in this repository for a full working plugin verified end-to-end through `ForgeOrchestrator` and `defineAdapterConformanceSuite`.

---

## 1. Architecture & Security Boundary of an Adapter

In NexaForge's 6-layer topology, adapters live at **Layer 4b (`Tier 41`)** between `@nexaforge/sdk` (`Tier 40`) and `@nexaforge/core` (`Tier 42`):

- **What an Adapter Owns:** Discovering a host CLI or local model endpoint, validating adapter-specific configuration, spawning or calling the agent inside the assigned Git worktree (`StartSessionRequest.worktreePath`), streaming sanitized output chunks tagged `UNTRUSTED_AGENT_OUTPUT`, cancelling executions cleanly, collecting output artifacts, and reporting honest capabilities, health, and token/cost usage.
- **What an Adapter NEVER Does:** An adapter has **zero** access to `tasks.state`, `ForgeVerifier` gates (`G1–G8`), or branch landing. Even if an adapter exits `0` and emits `"Task complete!"`, that output is recorded only as ordinal Level `0` (`AGENT_REPORTED_SUCCESS`) until `@nexaforge/verifier` independently validates scope, real tests, regressions, secrets, cross-agent review, and acceptance criteria.

---

## 2. The 10-Method `AgentAdapter` Lifecycle Contract

Every adapter implements `AgentAdapter` from `@nexaforge/contracts` (`@nexaforge/sdk` re-exports all types and lifecycle helpers):

| # | Method | Responsibility & Contract Invariant |
|---|---|---|
| 1 | `discover()` | Probe binary/endpoint availability and return `Result<DiscoveryResult>`. On Windows, **never** resolve to a `.ps1` shim (`SC-CMD-04`). |
| 2 | `validateConfig(settings)` | Validate plain-object settings and return `Result<ValidatedAdapterConfig>` (or `E_VALIDATION` on malformed input). |
| 3 | `startSession(req)` | Validate `req.worktreePath`, store granted `Permission`s and `envAllowlist`, and return `Result<SessionHandle>` (`newId('sess')`). |
| 4 | `executeTask(session, req)` | Spawn the agent subprocess (`shell: false`) or loopback request inside `worktreePath` and return `Result<ExecutionHandle>`. Return `Unsupported(...)` (`E_ADAPTER_UNSUPPORTED`) if `req.outputSchemaPath !== null` and your tool lacks `structuredFinalOutput`. |
| 5 | `streamOutput(exec)` | Async generator yielding `OutputChunk` items with strictly increasing `seq` and `trust: 'UNTRUSTED_AGENT_OUTPUT'` (use `createOutputChunk()` from `@nexaforge/sdk` to strip ANSI/OSC control codes and redact secrets automatically). |
| 6 | `cancelExecution(exec, opts)` | Terminate active subprocesses cleanly (and return `ok(...)` idempotently if already exited). |
| 7 | `collectArtifacts(exec)` | Persist/hash stdout, stderr, or final message files inside an artifact directory via `writeTextArtifact()` or `collectFileArtifact()`. |
| 8 | `reportCapabilities()` | Return a `CapabilityReport` covering all 16 `CapabilityName` entries via `buildCapabilityReport()`. Mark unimplemented features honestly as `'UNSUPPORTED'`. |
| 9 | `getUsage(exec)` | Return `Result<UsageRecord>` with honest `Provenance` (`'MEASURED'`, `'ESTIMATED'` via `estimateUsageFromText()`, `'UNKNOWN'` via `unknownUsage()`, or `Unsupported('usageReporting', this.id)`). |
| 10 | `getHealthStatus()` | Return `HealthStatus` (`'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE'`) and quota state (`'OK' | 'LOW' | 'EXHAUSTED' | 'UNKNOWN'`). |

---

## 3. Step-by-Step: Implementing a Custom Adapter

### Step 3.1 Package Dependencies

Create a standalone TypeScript ESM package (`"type": "module"`) that depends only on public SDK contracts:

```json
{
  "name": "my-custom-nexaforge-adapter",
  "version": "0.1.0",
  "license": "Apache-2.0",
  "type": "module",
  "dependencies": {
    "@nexaforge/contracts": "workspace:*",
    "@nexaforge/sdk": "workspace:*"
  },
  "devDependencies": {
    "typescript": "^5.8.2",
    "vitest": "^3.0.8"
  }
}
```

### Step 3.2 Implementing `AgentAdapter` with `@nexaforge/sdk` Helpers

`@nexaforge/sdk` provides battle-tested helpers so you do not have to hand-roll capability records, SHA-256 artifact digests, or secret scrubbing:

- `buildCapabilityReport({ adapterId, adapterVersion, toolVersion, networkEgress, capabilities })` — populates all 16 canonical capabilities, defaulting unspecified entries to `'UNSUPPORTED'`.
- `createOutputChunk(seq, stream, rawData)` — strips terminal escape injection sequences and runs the 17-rule secret redactor before tagging `trust: 'UNTRUSTED_AGENT_OUTPUT'`.
- `writeTextArtifact({ artifactRootDir, relativeFileName, content, kind })` — writes sanitized logs inside a confined root and computes `sha256` and `bytes`.
- `estimateUsageFromText({ inputText, outputText, wallMs })` / `unknownUsage(wallMs)` — produces schema-valid `UsageRecord` objects with honest provenance.
- `Unsupported(capability, adapterId)` — returns `{ ok: false, error: { code: 'E_ADAPTER_UNSUPPORTED', retriable: false } }`.

Minimal skeleton (see [`examples/custom-adapter-plugin/src/index.ts`](../../examples/custom-adapter-plugin/src/index.ts) for a complete subprocess-backed implementation):

```typescript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CancelResult,
  createNexaError,
  err,
  newId,
  nowIso,
  ok,
  ValidatedAdapterConfig,
  type AdapterId,
  type AgentAdapter,
  type ArtifactRef,
  type CapabilityReport,
  type DiscoveryResult,
  type ExecuteTaskRequest,
  type ExecutionHandle,
  type HealthStatus,
  type NexaError,
  type OutputChunk,
  type Result,
  type SessionHandle,
  type StartSessionRequest,
  type UsageRecord,
} from '@nexaforge/contracts';
import {
  buildCapabilityReport,
  createOutputChunk,
  estimateUsageFromText,
  Unsupported,
  writeTextArtifact,
} from '@nexaforge/sdk';

export class CustomInternalCliAdapter implements AgentAdapter {
  // Bind to an adapter slot (e.g. 'opencode' or 'ollama') and pair with custom AgentProfiles
  public readonly id: AdapterId = 'opencode';
  private readonly sessions = new Map<string, StartSessionRequest>();
  private readonly outputs = new Map<string, { prompt: string; chunks: OutputChunk[]; artifactDir: string; startedMs: number }>();

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    return ok({
      installed: true,
      executablePath: process.execPath,
      toolVersion: `acme-internal-agent/1.0.0`,
      authState: 'AUTHENTICATED',
    });
  }

  public validateConfig(settings: unknown): Result<ValidatedAdapterConfig, NexaError> {
    if (settings !== undefined && (settings === null || typeof settings !== 'object' || Array.isArray(settings))) {
      return err(createNexaError('E_VALIDATION', 'Adapter settings must be a plain JSON object'));
    }
    return ok(
      ValidatedAdapterConfig.parse({
        adapterId: this.id,
        normalizedSettings: { ...(settings as Record<string, unknown> | undefined) },
        warnings: [],
      }),
    );
  }

  public async startSession(req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    if (!fs.existsSync(req.worktreePath)) {
      return err(createNexaError('E_NOT_FOUND', `Worktree missing: ${req.worktreePath}`));
    }
    const handle: SessionHandle = {
      sessionId: newId('sess'),
      adapterId: this.id,
      nativeSessionId: null,
      startedAt: nowIso(),
    };
    this.sessions.set(handle.sessionId, req);
    return ok(handle);
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    if (!this.sessions.has(session.sessionId)) {
      return err(createNexaError('E_NOT_FOUND', `Unknown session: ${session.sessionId}`));
    }
    if (req.outputSchemaPath !== null) {
      return Unsupported('structuredFinalOutput', this.id);
    }
    const executionId = `exec_${newId('att')}`;
    const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-adapter-art-'));
    const chunks = [
      createOutputChunk(0, 'stdout', 'Running internal static & patch workflow...\n'),
      createOutputChunk(1, 'stdout', 'Finished execution.\n'),
    ];
    this.outputs.set(executionId, { prompt: req.prompt, chunks, artifactDir, startedMs: Date.now() });
    return ok({
      executionId,
      sessionId: session.sessionId,
      pid: null,
      pidStartedAt: null,
    });
  }

  public async *streamOutput(exec: ExecutionHandle): AsyncIterable<OutputChunk> {
    const rec = this.outputs.get(exec.executionId);
    if (!rec) return;
    for (const chunk of rec.chunks) {
      yield chunk;
    }
  }

  public async cancelExecution(
    _exec: ExecutionHandle,
    _opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<CancelResult, NexaError>> {
    return ok({ terminated: true, killedPids: [], method: 'noop-completed' });
  }

  public async collectArtifacts(exec: ExecutionHandle): Promise<Result<readonly ArtifactRef[], NexaError>> {
    const rec = this.outputs.get(exec.executionId);
    if (!rec) return ok([]);
    const combined = rec.chunks.map((c) => c.data).join('');
    const written = writeTextArtifact({
      artifactRootDir: rec.artifactDir,
      relativeFileName: 'stdout.log',
      content: combined,
      kind: 'STDOUT',
    });
    return written.ok ? ok([written.value]) : written;
  }

  public async reportCapabilities(): Promise<CapabilityReport> {
    return buildCapabilityReport({
      adapterId: this.id,
      adapterVersion: '1.0.0',
      toolVersion: 'acme-internal-agent/1.0.0',
      networkEgress: 'NONE',
      capabilities: {
        nonInteractiveExecution: { status: 'SUPPORTED', note: 'Runs headless inside worktree.' },
        streamingOutput: { status: 'SUPPORTED', note: 'Streams sanitized OutputChunks.' },
        cancellation: { status: 'SUPPORTED', note: 'Supports graceful cancellation.' },
        workingDirectory: { status: 'SUPPORTED', note: 'Constrained to StartSessionRequest.worktreePath.' },
        artifactCollection: { status: 'SUPPORTED', note: 'Produces SHA-256 hashed stdout artifacts.' },
        usageReporting: { status: 'PARTIAL', note: 'Character-based ESTIMATED token usage.' },
        healthCheck: { status: 'SUPPORTED', note: 'Reports live binary readiness.' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.outputs.get(exec.executionId);
    if (!rec) return err(createNexaError('E_NOT_FOUND', `Unknown execution: ${exec.executionId}`));
    const outText = rec.chunks.map((c) => c.data).join('');
    return ok(
      estimateUsageFromText({
        inputText: rec.prompt,
        outputText: outText,
        wallMs: Date.now() - rec.startedMs,
      }),
    );
  }

  public async getHealthStatus(): Promise<HealthStatus> {
    return {
      status: 'HEALTHY',
      reasons: ['CustomInternalCliAdapter ready'],
      quota: { state: 'OK', resetsAt: null },
      checkedAt: nowIso(),
    };
  }
}
```

---

## 4. Testing Your Adapter with the Official Conformance Suite

`@nexaforge/sdk/conformance` exports `defineAdapterConformanceSuite`, the exact 10-method contract test harness run against all 8 built-in NexaForge adapters. Add a Vitest file (`test/conformance.test.ts`):

```typescript
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import { CustomInternalCliAdapter } from '../src/index.js';

defineAdapterConformanceSuite({
  suiteName: 'CustomInternalCliAdapter 10-method conformance',
  createAdapter: () => new CustomInternalCliAdapter(),
  validSettings: { timeoutProfile: 'fast' },
  invalidSettings: 'malformed-string-settings',
});
```

Run it with Vitest:

```bash
npx vitest run test/conformance.test.ts
```

The conformance suite automatically creates temporary Git worktree fixtures in `os.tmpdir()`, verifies `.ps1` shim exclusion, checks config rejection (`E_VALIDATION`), asserts all 16 `CapabilityName` entries, runs `startSession -> executeTask -> streamOutput -> collectArtifacts -> getUsage`, checks monotonic `seq` numbers and `UNTRUSTED_AGENT_OUTPUT` trust labels, and validates `cancelExecution` idempotency.

---

## 5. Registering Your Adapter with `ForgeOrchestrator` (Zero Core Edits)

To run multi-agent workflows using your external adapter, register it in `AdapterRegistry` and add distinct `AUTHOR` and `REVIEWER` profiles in `AgentProfileRegistry` (so Gate 6 `G6_INDEPENDENT_REVIEW` can enforce `reviewer != author`):

```typescript
import { openDatabase } from '@nexaforge/database';
import { createAgentProfileRegistry } from '@nexaforge/registry';
import { AdapterRegistry } from '@nexaforge/sdk';
import { createOrchestrator } from '@nexaforge/core';
import { CustomInternalCliAdapter } from './index.js';

const db = openDatabase({
  dbPath: '/path/to/repo/.nexaforge/state/nexaforge.db',
  autoMigrate: true,
});

const adapterRegistry = new AdapterRegistry();
adapterRegistry.register(new CustomInternalCliAdapter(), { replace: true });

const profileRegistry = createAgentProfileRegistry({ db });
profileRegistry.upsertProfile({
  displayName: 'Acme Author Agent',
  adapterId: 'opencode',
  provider: 'acme-internal',
  model: 'acme-coder-v1',
  roles: ['AUTHOR', 'ANALYST'],
  enabled: true,
  installed: true,
  healthy: true,
  networkEgress: 'NONE',
});
profileRegistry.upsertProfile({
  displayName: 'Acme Independent Reviewer',
  adapterId: 'opencode',
  provider: 'acme-internal-review',
  model: 'acme-auditor-v1',
  roles: ['REVIEWER'],
  enabled: true,
  installed: true,
  healthy: true,
  networkEgress: 'NONE',
});

const orchestrator = createOrchestrator({
  db,
  repoRoot: '/path/to/repo',
  adapterRegistry,
  profileRegistry,
});
```

---

## 6. Security Checklist Before Publishing an Adapter

- [ ] **Zero `shell: true`:** Spawn binaries with argument arrays (`child_process.spawn(..., { shell: false })` or `@nexaforge/security` `safeSpawn`). Pass untrusted prompts via `stdin` or contained files, never unescaped command strings.
- [ ] **No `.ps1` Shims on Windows:** Prefer native `.exe` or unwrapped `.cmd` entrypoints (`discover()` fails conformance if `executablePath` ends with `.ps1`).
- [ ] **Strict Environment Allowlist:** Honour `StartSessionRequest.envAllowlist`; never pass `{ ...process.env }` to child processes.
- [ ] **Enforce `grantedPermissions`:** Refuse file writes (`E_PERMISSION_DENIED`) when `'fs:write'` is not in `StartSessionRequest.grantedPermissions`.
- [ ] **Honest Capability & Usage Provenance:** Never fabricate token counts or USD costs, and return `Unsupported(capability, this.id)` for unsupported features.
