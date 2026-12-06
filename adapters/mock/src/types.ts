/**
 * Apache-2.0 — NexaForge Deterministic Mock Adapter (@nexaforge/adapter-mock)
 * Scripted deterministic scenarios for conformance, integration tests (S1-S8), and local demo mode.
 */
import { z } from 'zod';

export const MockBehaviorKind = z.enum([
  'write_files',
  'apply_patch',
  'exit_zero_without_fix',
  'out_of_scope_touch',
  'crash_nonzero',
  'quota_exhausted',
  'delay_cancellable',
]);
export type MockBehaviorKind = z.infer<typeof MockBehaviorKind>;

export const MockFileWriteSpec = z
  .object({
    path: z.string().min(1),
    content: z.string(),
    overwrite: z.boolean().default(true),
  })
  .strict();
export type MockFileWriteSpec = z.infer<typeof MockFileWriteSpec>;

export const MockPatchReplacementSpec = z
  .object({
    path: z.string().min(1),
    search: z.string().min(1),
    replace: z.string(),
  })
  .strict();
export type MockPatchReplacementSpec = z.infer<typeof MockPatchReplacementSpec>;

export const MockScriptedScenario = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('write_files'),
      files: z.array(MockFileWriteSpec).default([]),
      stdoutLines: z.array(z.string()).default(['Mock agent applied requested file changes.']),
      finalMessage: z.string().default('Completed deterministic write_files task.'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('apply_patch'),
      patches: z.array(MockPatchReplacementSpec).min(1),
      stdoutLines: z.array(z.string()).default(['Mock agent applied structured patch replacements.']),
      finalMessage: z.string().default('Completed deterministic apply_patch task.'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('exit_zero_without_fix'),
      claimedMessage: z
        .string()
        .default('All tests passed and the bug is 100% fixed! (unverified claim — S1)'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('out_of_scope_touch'),
      targetPath: z.string().min(1).default('UNOWNED_OUT_OF_SCOPE.txt'),
      content: z.string().default('Touched outside assigned ownership scope (S2).\n'),
      stdoutLines: z.array(z.string()).default(['Modified extra file outside task scope.']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('crash_nonzero'),
      exitCode: z.number().int().min(1).max(255).default(1),
      stderrMessage: z.string().default('Simulated fatal agent crash (S3).'),
      partialWrite: MockFileWriteSpec.optional(),
      deferFailureToWait: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      kind: z.literal('quota_exhausted'),
      retryAfterMs: z.number().int().positive().default(60_000),
      providerMessage: z
        .string()
        .default('Rate limit / provider quota exhausted (429) — compliant fallback required (S5).'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('delay_cancellable'),
      delayMs: z.number().int().min(50).max(60_000).default(5_000),
      initialChunk: z.string().default('Mock agent started cancellable long-running work (S6)...'),
    })
    .strict(),
]);
export type MockScriptedScenario = z.infer<typeof MockScriptedScenario>;

export type MockUsageProvenanceMode = 'ESTIMATED' | 'UNKNOWN';

export interface MockAdapterOptions {
  /**
   * Explicit opt-in required outside `NEXAFORGE_ENV=test|demo`.
   * Prevents the mock adapter from ever masquerading as a live production agent.
   */
  readonly allowMock?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultScenario?: MockScriptedScenario;
  readonly scenariosByTaskId?: Readonly<Record<string, MockScriptedScenario>>;
  readonly usageMode?: MockUsageProvenanceMode;
  readonly artifactBaseDir?: string;
}

export interface ExecuteMockTaskOptions {
  readonly signal?: AbortSignal;
  readonly scenario?: MockScriptedScenario;
}
