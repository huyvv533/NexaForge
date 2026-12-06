// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import {
  SkillManifest,
  canonicalJson,
  createNexaError,
  err,
  nowIso,
  ok,
  type Actor,
  type NexaError,
  type Permission,
  type ProjectId,
  type Result,
  type SkillId,
  type SkillTrustTier,
  type TaskId,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import type { EventStore, NexaDatabase } from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import {
  computeSkillBundleSha256,
  detectOsWeakeningPatterns,
  detectPromptInjectionSignals,
  evaluatePermissionGrant,
  resolveInside,
  safeReadFileInside,
  validateRepoRelativePath,
  verifySkillManifestIntegrity,
} from '@nexaforge/security';
import { createNoopLogger, type Logger } from '@nexaforge/telemetry';
import {
  BUILTIN_SKILL_IDS,
  SkillMetadataSchema,
  type AllowedSkillExecution,
  type ApproveSkillOptions,
  type EvaluateSkillExecutionRequest,
  type InstallSkillManifestInput,
  type InstallSkillOptions,
  type InstalledSkillRecord,
  type ListSkillsFilter,
  type SkillInspectionReport,
  type SkillMetadata,
  type SkillRegistryOptions,
  type SkillVerificationResult,
} from './types.js';
import {
  SkillValidator,
  computeSkillManifestSha256,
  getDefaultBuiltinSkillsDir,
} from './validator.js';

interface RawInstalledSkillRow {
  readonly id: string;
  readonly version: string;
  readonly trust_tier: string;
  readonly manifest_json: string;
  readonly manifest_sha256: string;
  readonly installed_at: number;
}

interface PersistedSkillEnvelope {
  readonly __nexaforgeSkillEnvelopeV1: true;
  readonly manifest: SkillManifest;
  readonly metadata: SkillMetadata;
  readonly enabled: boolean;
  readonly approvedForExecution: boolean;
  readonly rootDir: string | null;
  readonly updatedAtMs: number;
}

const SECURITY_ACTOR: Actor = { kind: 'SYSTEM', component: 'security' };

function isPersistedEnvelope(value: unknown): value is PersistedSkillEnvelope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return (value as Record<string, unknown>)['__nexaforgeSkillEnvelopeV1'] === true;
}

export class SkillRegistry {
  private readonly nexaDb: NexaDatabase;
  private readonly validator: SkillValidator;
  private readonly builtinSkillsDir: string;
  private readonly autoLoadBuiltins: boolean;
  private readonly uninstalledIds = new Set<string>();
  private readonly eventStore: EventStore | undefined;
  private readonly eventBus: EventBus | undefined;
  private readonly logger: Logger;
  private readonly nowFn: () => number;

  public constructor(options: SkillRegistryOptions) {
    this.nexaDb = options.db;
    this.validator = new SkillValidator();
    this.builtinSkillsDir = options.builtinSkillsDir ?? getDefaultBuiltinSkillsDir();
    this.autoLoadBuiltins = options.autoLoadBuiltins ?? true;
    this.eventStore = options.eventStore;
    this.eventBus = options.eventBus;
    this.logger = options.logger ?? createNoopLogger();
    this.nowFn = options.now ?? (() => Date.now());
  }

  private emitAuditEvent(input: {
    readonly projectId: ProjectId | undefined;
    readonly workflowRunId?: WorkflowRunId | null;
    readonly taskId?: TaskId | null;
    readonly recordAuditEvents: boolean | undefined;
    readonly type: 'SKILL_INSTALLED' | 'SKILL_REJECTED' | 'PERMISSION_DENIED';
    readonly payload: Record<string, unknown>;
  }): void {
    if (!input.recordAuditEvents || !input.projectId || !this.eventStore) {
      return;
    }
    try {
      const event = this.eventStore.appendEvent({
        type: input.type,
        projectId: input.projectId,
        workflowRunId: input.workflowRunId ?? null,
        taskId: input.taskId ?? null,
        actor: SECURITY_ACTOR,
        payload: input.payload,
        trust: 'CONTROL_PLANE',
        occurredAt: nowIso(this.nowFn()),
      });
      this.eventBus?.publish(event);
    } catch (auditErr: unknown) {
      this.logger.warn('Failed to append skill audit event', {
        type: input.type,
        error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      });
    }
  }

  private hydrateRow(row: RawInstalledSkillRow): Result<InstalledSkillRecord, NexaError> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(row.manifest_json) as unknown;
    } catch {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          `Corrupted manifest_json in installed_skills for '${row.id}'`,
          { details: { skillId: row.id } },
        ),
      );
    }

    let rawManifest: unknown;
    let metadata: SkillMetadata;
    let enabled = true;
    let approvedForExecution = row.trust_tier === 'BUILTIN' || row.trust_tier === 'LOCAL_VERIFIED';
    let rootDir: string | null = null;
    let updatedAtMs = row.installed_at;

    if (isPersistedEnvelope(parsedJson)) {
      rawManifest = parsedJson.manifest;
      const metaParsed = SkillMetadataSchema.safeParse(parsedJson.metadata);
      if (!metaParsed.success) {
        return err(
          createNexaError(
            'E_CHECKSUM_MISMATCH',
            `Invalid persisted skill metadata for '${row.id}'`,
            { details: { skillId: row.id, issues: metaParsed.error.issues } },
          ),
        );
      }
      metadata = metaParsed.data;
      enabled = parsedJson.enabled;
      approvedForExecution = parsedJson.approvedForExecution;
      rootDir = parsedJson.rootDir;
      updatedAtMs = parsedJson.updatedAtMs;
    } else {
      rawManifest = parsedJson;
      const fallbackManifest = SkillManifest.safeParse(rawManifest);
      if (!fallbackManifest.success) {
        return err(
          createNexaError(
            'E_CHECKSUM_MISMATCH',
            `Invalid persisted SkillManifest for '${row.id}'`,
            { details: { skillId: row.id } },
          ),
        );
      }
      const m = fallbackManifest.data;
      metadata = {
        name: m.name,
        version: m.version,
        description: m.description.length > 0 ? m.description : m.name,
        author: 'nexaforge',
        license: m.license,
        capabilities: m.preferredCategories.length > 0 ? [...m.preferredCategories] : ['GENERAL'],
        supportedAgents: [
          'mock',
          'codex',
          'antigravity',
          'claude-code',
          'gemini',
          'opencode',
          'cursor',
          'ollama',
        ],
        permissions: m.requiredPermissions.length > 0 ? [...m.requiredPermissions] : ['fs:read'],
        dependencies: [],
        entryPoint: m.entrypointPromptFile,
        integrityChecksum: computeSkillBundleSha256(m.files),
      };
    }

    const manifestRes = this.validator.validateContractManifest(rawManifest);
    if (!manifestRes.ok) {
      return manifestRes;
    }
    const manifest = manifestRes.value;

    if (
      manifest.manifestSha256.toLowerCase() !== row.manifest_sha256.toLowerCase() ||
      manifest.trustTier !== row.trust_tier ||
      manifest.version !== row.version ||
      manifest.id !== row.id
    ) {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          `Persisted skill row column mismatch against signed manifest for '${row.id}'`,
          {
            details: {
              skillId: row.id,
              rowManifestSha256: row.manifest_sha256,
              manifestSha256: manifest.manifestSha256,
              rowTrustTier: row.trust_tier,
              manifestTrustTier: manifest.trustTier,
            },
          },
        ),
      );
    }

    return ok({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      trustTier: manifest.trustTier,
      enabled,
      approvedForExecution,
      rootDir,
      manifest,
      metadata,
      installedAt: nowIso(row.installed_at),
      updatedAt: nowIso(updatedAtMs),
    });
  }

  private findRawRow(idOrName: string): RawInstalledSkillRow | null {
    const exact = this.nexaDb.db
      .prepare(
        'SELECT id, version, trust_tier, manifest_json, manifest_sha256, installed_at FROM installed_skills WHERE id = ?',
      )
      .get(idOrName) as unknown as RawInstalledSkillRow | undefined;
    if (exact) {
      return exact;
    }

    const allRows = this.nexaDb.db
      .prepare(
        'SELECT id, version, trust_tier, manifest_json, manifest_sha256, installed_at FROM installed_skills ORDER BY installed_at DESC, id DESC',
      )
      .all() as unknown as RawInstalledSkillRow[];

    if (!idOrName.includes('@')) {
      const prefix = `${idOrName}@`;
      const byPrefix = allRows.find((r) => r.id.startsWith(prefix));
      if (byPrefix) {
        return byPrefix;
      }
      for (const row of allRows) {
        try {
          const parsed = JSON.parse(row.manifest_json) as unknown;
          const name = isPersistedEnvelope(parsed)
            ? parsed.manifest.name
            : (parsed as Record<string, unknown> | null)?.['name'];
          if (name === idOrName) {
            return row;
          }
        } catch {
          // Handled during hydration/verification
        }
      }
    }

    const atIdx = idOrName.lastIndexOf('@');
    const baseName = atIdx >= 0 ? idOrName.slice(0, atIdx) : idOrName;
    if (atIdx >= 0) {
      const ver = idOrName.slice(atIdx + 1);
      const byNameAndVersion = allRows.find((r) => r.id === baseName && r.version === ver);
      if (byNameAndVersion) {
        return byNameAndVersion;
      }
    }

    if (
      this.autoLoadBuiltins &&
      (BUILTIN_SKILL_IDS as readonly string[]).includes(baseName) &&
      !this.uninstalledIds.has(idOrName) &&
      !this.uninstalledIds.has(baseName)
    ) {
      const candidateDir = path.join(this.builtinSkillsDir, baseName);
      if (fs.existsSync(path.join(candidateDir, 'skill.json'))) {
        // Also ensure dependencies of built-ins are loaded cleanly
        const seedRes = this.seedBuiltinSkills(this.builtinSkillsDir);
        if (seedRes.ok) {
          const seededExact = this.nexaDb.db
            .prepare(
              'SELECT id, version, trust_tier, manifest_json, manifest_sha256, installed_at FROM installed_skills WHERE id = ? OR id = ?',
            )
            .get(idOrName, `${baseName}@1.0.0`) as unknown as RawInstalledSkillRow | undefined;
          return seededExact ?? null;
        }
      }
    }

    return null;
  }

  private persistEnvelope(input: {
    readonly manifest: SkillManifest;
    readonly metadata: SkillMetadata;
    readonly enabled: boolean;
    readonly approvedForExecution: boolean;
    readonly rootDir: string | null;
    readonly installedAtMs?: number;
  }): InstalledSkillRecord {
    const nowMs = this.nowFn();
    const installedAtMs = input.installedAtMs ?? nowMs;
    const envelope: PersistedSkillEnvelope = {
      __nexaforgeSkillEnvelopeV1: true,
      manifest: input.manifest,
      metadata: input.metadata,
      enabled: input.enabled,
      approvedForExecution: input.approvedForExecution,
      rootDir: input.rootDir,
      updatedAtMs: nowMs,
    };
    const serialized = canonicalJson(envelope);

    this.nexaDb.withImmediateTransaction((db) => {
      const existing = db
        .prepare('SELECT installed_at FROM installed_skills WHERE id = ?')
        .get(input.manifest.id) as unknown as { installed_at: number } | undefined;

      if (existing) {
        db.prepare(
          `UPDATE installed_skills
              SET version = ?, trust_tier = ?, manifest_json = ?, manifest_sha256 = ?
            WHERE id = ?`,
        ).run(
          input.manifest.version,
          input.manifest.trustTier,
          serialized,
          input.manifest.manifestSha256,
          input.manifest.id,
        );
      } else {
        db.prepare(
          `INSERT INTO installed_skills (id, version, trust_tier, manifest_json, manifest_sha256, installed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          input.manifest.id,
          input.manifest.version,
          input.manifest.trustTier,
          serialized,
          input.manifest.manifestSha256,
          installedAtMs,
        );
      }
    });

    const row = this.findRawRow(input.manifest.id);
    const hydrated = row ? this.hydrateRow(row) : null;
    if (hydrated && hydrated.ok) {
      return hydrated.value;
    }

    return {
      id: input.manifest.id,
      name: input.manifest.name,
      version: input.manifest.version,
      trustTier: input.manifest.trustTier,
      enabled: input.enabled,
      approvedForExecution: input.approvedForExecution,
      rootDir: input.rootDir,
      manifest: input.manifest,
      metadata: input.metadata,
      installedAt: nowIso(installedAtMs),
      updatedAt: nowIso(nowMs),
    };
  }

  private verifyRecordStorageIntegrity(rec: InstalledSkillRecord): Result<
    {
      readonly verifiedFiles: number;
      readonly bundleSha256: string;
      readonly entryPointPath: string | null;
      readonly promptContent: string;
    },
    NexaError
  > {
    if (rec.rootDir !== null) {
      const cryptoCheck = verifySkillManifestIntegrity(rec.rootDir, {
        trustTier: rec.trustTier === 'UNVERIFIED' ? 'EXTERNAL_PINNED' : rec.trustTier,
        files: rec.manifest.files,
        expectedBundleSha256: rec.metadata.integrityChecksum,
      });
      if (!cryptoCheck.ok) {
        return cryptoCheck;
      }

      const skillJsonFile = path.join(rec.rootDir, 'skill.json');
      let promptContent: string;
      const resolvedEntry = resolveInside(rec.rootDir, rec.metadata.entryPoint, {
        mustExist: true,
        allowRoot: false,
        allowContainedSymlinkRead: false,
        requireRelative: true,
      });
      if (!resolvedEntry.ok) {
        return resolvedEntry;
      }

      if (fs.existsSync(skillJsonFile)) {
        const dirRes = this.validator.validateSkillDirectory(rec.rootDir, {
          disallowUnverified: false,
        });
        if (!dirRes.ok) {
          return dirRes;
        }
        if (
          dirRes.value.metadata.integrityChecksum.toLowerCase() !==
          rec.metadata.integrityChecksum.toLowerCase()
        ) {
          return err(
            createNexaError(
              'E_CHECKSUM_MISMATCH',
              `On-disk skill.json integrityChecksum differs from installed pin for '${rec.id}'`,
              { details: { skillId: rec.id } },
            ),
          );
        }
        promptContent = dirRes.value.entryPointContent;
      } else {
        const promptRead = safeReadFileInside(rec.rootDir, rec.metadata.entryPoint);
        if (!promptRead.ok) {
          return promptRead;
        }
        promptContent = promptRead.value.toString('utf8');
        const osFindings = detectOsWeakeningPatterns(promptContent);
        if (osFindings.length > 0) {
          return err(
            createNexaError(
              'E_PERMISSION_DENIED',
              `Skill '${rec.id}' blocked due to OS-weakening pattern (${osFindings[0]?.ruleId ?? 'SC-OS'})`,
              { details: { skillId: rec.id, findings: osFindings } },
            ),
          );
        }
        const piSignals = detectPromptInjectionSignals(promptContent);
        if (piSignals.length > 0) {
          return err(
            createNexaError(
              'E_PERMISSION_DENIED',
              `Skill '${rec.id}' blocked due to prompt-injection signal (${piSignals[0]?.ruleId ?? 'SC-PI'})`,
              { details: { skillId: rec.id, signals: piSignals } },
            ),
          );
        }
      }

      return ok({
        verifiedFiles: cryptoCheck.value.verifiedFiles,
        bundleSha256: cryptoCheck.value.bundleSha256,
        entryPointPath: resolvedEntry.value,
        promptContent,
      });
    }

    const computedBundle = computeSkillBundleSha256(rec.manifest.files);
    if (computedBundle !== rec.metadata.integrityChecksum.toLowerCase()) {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          'Skill bundle SHA-256 mismatch against pinned integrityChecksum',
          {
            details: {
              skillId: rec.id,
              actualBundleSha256: computedBundle,
              expectedBundleSha256: rec.metadata.integrityChecksum,
            },
          },
        ),
      );
    }

    return ok({
      verifiedFiles: rec.manifest.files.length,
      bundleSha256: computedBundle,
      entryPointPath: null,
      promptContent: '',
    });
  }

  public installSkillFromDirectory(
    skillDir: string,
    opts?: InstallSkillOptions,
  ): Result<InstalledSkillRecord, NexaError> {
    const validated = this.validator.validateSkillDirectory(skillDir, {
      disallowUnverified: opts?.disallowUnverified ?? false,
    });
    if (!validated.ok) {
      this.emitAuditEvent({
        projectId: opts?.projectId,
        recordAuditEvents: opts?.recordAuditEvents,
        type: 'SKILL_REJECTED',
        payload: {
          skillDir,
          errorCode: validated.error.code,
          reason: validated.error.message,
        },
      });
      return validated;
    }

    const bundle = validated.value;
    let manifest = bundle.manifest;
    if (opts?.trustTierOverride && opts.trustTierOverride !== manifest.trustTier) {
      const { manifestSha256: _oldSha, ...withoutSha } = manifest;
      const updatedWithoutSha = {
        ...withoutSha,
        trustTier: opts.trustTierOverride,
      };
      manifest = {
        ...updatedWithoutSha,
        manifestSha256: computeSkillManifestSha256(updatedWithoutSha),
      };
    }

    const defaultApproved =
      manifest.trustTier === 'BUILTIN' || manifest.trustTier === 'LOCAL_VERIFIED';
    const record = this.persistEnvelope({
      manifest,
      metadata: bundle.metadata,
      enabled: opts?.enabled ?? true,
      approvedForExecution: opts?.approvedForExecution ?? defaultApproved,
      rootDir: bundle.rootDir,
    });

    this.emitAuditEvent({
      projectId: opts?.projectId,
      recordAuditEvents: opts?.recordAuditEvents,
      type: 'SKILL_INSTALLED',
      payload: {
        skillId: record.id,
        version: record.version,
        trustTier: record.trustTier,
        manifestSha256: record.manifest.manifestSha256,
        bundleSha256: record.metadata.integrityChecksum,
      },
    });

    return ok(record);
  }

  public installSkillManifest(
    input: InstallSkillManifestInput,
  ): Result<InstalledSkillRecord, NexaError> {
    const metaRes = this.validator.validateMetadata(input.metadata);
    if (!metaRes.ok) {
      return metaRes;
    }
    const manifestRes = this.validator.validateContractManifest(input.manifest);
    if (!manifestRes.ok) {
      return manifestRes;
    }

    const manifest = manifestRes.value;
    const metadata = metaRes.value;
    const computedBundle = computeSkillBundleSha256(manifest.files);
    if (computedBundle !== metadata.integrityChecksum.toLowerCase()) {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          `Skill metadata integrityChecksum does not match manifest files bundle digest (${computedBundle} !== ${metadata.integrityChecksum})`,
          {
            details: {
              skillId: manifest.id,
              actualBundleSha256: computedBundle,
              expectedBundleSha256: metadata.integrityChecksum,
            },
          },
        ),
      );
    }

    let resolvedRoot: string | null = null;
    if (input.rootDir) {
      if (!fs.existsSync(input.rootDir) || !fs.statSync(input.rootDir).isDirectory()) {
        return err(
          createNexaError('E_NOT_FOUND', `Skill rootDir not found: ${input.rootDir}`, {
            details: { rootDir: input.rootDir },
          }),
        );
      }
      resolvedRoot = fs.realpathSync.native(input.rootDir);
      const diskCheck = verifySkillManifestIntegrity(resolvedRoot, {
        trustTier: manifest.trustTier === 'UNVERIFIED' ? 'EXTERNAL_PINNED' : manifest.trustTier,
        files: manifest.files,
        expectedBundleSha256: metadata.integrityChecksum,
      });
      if (!diskCheck.ok) {
        return diskCheck;
      }
    }

    const defaultApproved =
      manifest.trustTier === 'BUILTIN' || manifest.trustTier === 'LOCAL_VERIFIED';
    const record = this.persistEnvelope({
      manifest,
      metadata,
      enabled: input.enabled ?? true,
      approvedForExecution: input.approvedForExecution ?? defaultApproved,
      rootDir: resolvedRoot,
    });

    this.emitAuditEvent({
      projectId: input.projectId,
      recordAuditEvents: input.recordAuditEvents,
      type: 'SKILL_INSTALLED',
      payload: {
        skillId: record.id,
        version: record.version,
        trustTier: record.trustTier,
        manifestSha256: record.manifest.manifestSha256,
        bundleSha256: record.metadata.integrityChecksum,
      },
    });

    return ok(record);
  }

  public seedBuiltinSkills(
    builtinDir: string = this.builtinSkillsDir,
  ): Result<readonly InstalledSkillRecord[], NexaError> {
    if (!fs.existsSync(builtinDir) || !fs.statSync(builtinDir).isDirectory()) {
      return err(
        createNexaError('E_NOT_FOUND', `Built-in skills directory not found: ${builtinDir}`, {
          details: { builtinDir },
        }),
      );
    }

    const installed: InstalledSkillRecord[] = [];
    for (const skillName of BUILTIN_SKILL_IDS) {
      const candidateDir = path.join(builtinDir, skillName);
      const res = this.installSkillFromDirectory(candidateDir, {
        disallowUnverified: true,
        enabled: true,
        approvedForExecution: true,
      });
      if (!res.ok) {
        return res;
      }
      if (res.value.trustTier !== 'BUILTIN') {
        return err(
          createNexaError(
            'E_VALIDATION',
            `Built-in skill '${skillName}' must declare trustTier 'BUILTIN'`,
            { details: { skillId: res.value.id, actualTrustTier: res.value.trustTier } },
          ),
        );
      }
      installed.push(res.value);
    }

    // Also load any extra valid built-in subdirectories placed under builtinDir
    const entries = fs
      .readdirSync(builtinDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    for (const dirName of entries) {
      if ((BUILTIN_SKILL_IDS as readonly string[]).includes(dirName)) {
        continue;
      }
      const skillJsonPath = path.join(builtinDir, dirName, 'skill.json');
      if (!fs.existsSync(skillJsonPath)) {
        continue;
      }
      const res = this.installSkillFromDirectory(path.join(builtinDir, dirName), {
        disallowUnverified: true,
      });
      if (!res.ok) {
        return res;
      }
      installed.push(res.value);
    }

    return ok(installed);
  }

  public listSkills(filter?: ListSkillsFilter): readonly InstalledSkillRecord[] {
    const rows = this.nexaDb.db
      .prepare(
        'SELECT id, version, trust_tier, manifest_json, manifest_sha256, installed_at FROM installed_skills ORDER BY id ASC',
      )
      .all() as unknown as RawInstalledSkillRow[];

    const records: InstalledSkillRecord[] = [];
    for (const row of rows) {
      const hydrated = this.hydrateRow(row);
      if (!hydrated.ok) {
        continue;
      }
      const rec = hydrated.value;
      if (filter?.trustTier && rec.trustTier !== filter.trustTier) {
        continue;
      }
      if (filter?.enabledOnly && !rec.enabled) {
        continue;
      }
      if (filter?.capability && !rec.metadata.capabilities.includes(filter.capability)) {
        continue;
      }
      if (filter?.adapterId && !rec.metadata.supportedAgents.includes(filter.adapterId)) {
        continue;
      }
      records.push(rec);
    }
    return records;
  }

  public getSkill(idOrName: string): InstalledSkillRecord | null {
    const row = this.findRawRow(idOrName);
    if (!row) {
      return null;
    }
    const hydrated = this.hydrateRow(row);
    return hydrated.ok ? hydrated.value : null;
  }

  public setSkillEnabled(
    idOrName: string,
    enabled: boolean,
  ): Result<InstalledSkillRecord, NexaError> {
    const row = this.findRawRow(idOrName);
    if (!row) {
      return err(
        createNexaError('E_NOT_FOUND', `Skill '${idOrName}' is not installed`, {
          details: { skillId: idOrName },
        }),
      );
    }
    const hydrated = this.hydrateRow(row);
    if (!hydrated.ok) {
      return hydrated;
    }
    const cur = hydrated.value;
    const updated = this.persistEnvelope({
      manifest: cur.manifest,
      metadata: cur.metadata,
      enabled,
      approvedForExecution: cur.approvedForExecution,
      rootDir: cur.rootDir,
      installedAtMs: row.installed_at,
    });
    return ok(updated);
  }

  public enableSkill(idOrName: string): Result<InstalledSkillRecord, NexaError> {
    return this.setSkillEnabled(idOrName, true);
  }

  public disableSkill(idOrName: string): Result<InstalledSkillRecord, NexaError> {
    return this.setSkillEnabled(idOrName, false);
  }

  public approveSkill(
    idOrName: string,
    opts?: ApproveSkillOptions,
  ): Result<InstalledSkillRecord, NexaError> {
    const row = this.findRawRow(idOrName);
    if (!row) {
      return err(
        createNexaError('E_NOT_FOUND', `Skill '${idOrName}' is not installed`, {
          details: { skillId: idOrName },
        }),
      );
    }
    const hydrated = this.hydrateRow(row);
    if (!hydrated.ok) {
      return hydrated;
    }
    const cur = hydrated.value;

    // Verify integrity before promoting trust or approving execution
    if (cur.rootDir !== null) {
      const diskCheck = verifySkillManifestIntegrity(cur.rootDir, {
        trustTier: 'EXTERNAL_PINNED',
        files: cur.manifest.files,
        expectedBundleSha256: cur.metadata.integrityChecksum,
      });
      if (!diskCheck.ok) {
        return diskCheck;
      }
    }

    let nextManifest = cur.manifest;
    const targetTier: SkillTrustTier =
      opts?.promoteTrustTier ??
      (cur.trustTier === 'UNVERIFIED' ? 'EXTERNAL_PINNED' : cur.trustTier);

    if (targetTier !== cur.manifest.trustTier) {
      const { manifestSha256: _prev, ...withoutSha } = cur.manifest;
      const nextWithoutSha = {
        ...withoutSha,
        trustTier: targetTier,
      };
      nextManifest = {
        ...nextWithoutSha,
        manifestSha256: computeSkillManifestSha256(nextWithoutSha),
      };
    }

    const updated = this.persistEnvelope({
      manifest: nextManifest,
      metadata: cur.metadata,
      enabled: opts?.enable ?? cur.enabled,
      approvedForExecution: true,
      rootDir: cur.rootDir,
      installedAtMs: row.installed_at,
    });
    return ok(updated);
  }

  public uninstallSkill(idOrName: string): Result<{ readonly removedId: SkillId }, NexaError> {
    const row = this.findRawRow(idOrName);
    if (!row) {
      return err(
        createNexaError('E_NOT_FOUND', `Skill '${idOrName}' is not installed`, {
          details: { skillId: idOrName },
        }),
      );
    }
    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare('DELETE FROM installed_skills WHERE id = ?').run(row.id);
    });
    this.uninstalledIds.add(row.id);
    this.uninstalledIds.add(idOrName);
    return ok({ removedId: row.id });
  }

  public verifySkill(idOrName: string): Result<SkillVerificationResult, NexaError> {
    const row = this.findRawRow(idOrName);
    if (!row) {
      return err(
        createNexaError('E_NOT_FOUND', `Skill '${idOrName}' is not installed`, {
          details: { skillId: idOrName },
        }),
      );
    }

    const hydrated = this.hydrateRow(row);
    if (!hydrated.ok) {
      return ok({
        id: row.id,
        name: row.id,
        version: row.version,
        trustTier: (row.trust_tier as SkillTrustTier) ?? 'UNVERIFIED',
        valid: false,
        verifiedFiles: 0,
        bundleSha256: null,
        manifestSha256: row.manifest_sha256,
        errorCode: hydrated.error.code,
        message: hydrated.error.message,
      });
    }

    const rec = hydrated.value;
    const integrity = this.verifyRecordStorageIntegrity(rec);
    if (!integrity.ok) {
      return ok({
        id: rec.id,
        name: rec.name,
        version: rec.version,
        trustTier: rec.trustTier,
        valid: false,
        verifiedFiles: 0,
        bundleSha256: null,
        manifestSha256: rec.manifest.manifestSha256,
        errorCode: integrity.error.code,
        message: integrity.error.message,
      });
    }

    return ok({
      id: rec.id,
      name: rec.name,
      version: rec.version,
      trustTier: rec.trustTier,
      valid: true,
      verifiedFiles: integrity.value.verifiedFiles,
      bundleSha256: integrity.value.bundleSha256,
      manifestSha256: rec.manifest.manifestSha256,
      errorCode: null,
      message: 'Skill manifest and file bundle SHA-256 verified',
    });
  }

  public verifyAllSkills(): Result<readonly SkillVerificationResult[], NexaError> {
    const rows = this.nexaDb.db
      .prepare('SELECT id FROM installed_skills ORDER BY id ASC')
      .all() as unknown as Array<{ id: string }>;

    const results: SkillVerificationResult[] = [];
    for (const row of rows) {
      const res = this.verifySkill(row.id);
      if (!res.ok) {
        return res;
      }
      results.push(res.value);
    }
    return ok(results);
  }

  public inspectSkill(idOrName: string): Result<SkillInspectionReport, NexaError> {
    const row = this.findRawRow(idOrName);
    if (!row) {
      return err(
        createNexaError('E_NOT_FOUND', `Skill '${idOrName}' is not installed`, {
          details: { skillId: idOrName },
        }),
      );
    }
    const hydrated = this.hydrateRow(row);
    if (!hydrated.ok) {
      return hydrated;
    }
    const verRes = this.verifySkill(row.id);
    if (!verRes.ok) {
      return verRes;
    }

    let promptPreview: string | null = null;
    if (hydrated.value.rootDir !== null && verRes.value.valid) {
      const readRes = safeReadFileInside(
        hydrated.value.rootDir,
        hydrated.value.metadata.entryPoint,
      );
      if (readRes.ok) {
        promptPreview = readRes.value.toString('utf8').slice(0, 2000);
      }
    }

    return ok({
      skill: hydrated.value,
      verification: verRes.value,
      promptPreview,
    });
  }

  public evaluateSkillExecution(
    req: EvaluateSkillExecutionRequest,
  ): Result<AllowedSkillExecution, NexaError> {
    return this.evaluateSkillExecutionInternal(req, new Set<string>());
  }

  private evaluateSkillExecutionInternal(
    req: EvaluateSkillExecutionRequest,
    visitedSkillIds: Set<string>,
  ): Result<AllowedSkillExecution, NexaError> {
    const row = this.findRawRow(req.skillId);
    if (!row) {
      const notFoundErr = createNexaError(
        'E_NOT_FOUND',
        `Referenced skill '${req.skillId}' is not installed`,
        { details: { skillId: req.skillId } },
      );
      this.emitAuditEvent({
        projectId: req.projectId,
        workflowRunId: req.workflowRunId,
        taskId: req.taskId,
        recordAuditEvents: req.recordAuditEvents,
        type: 'SKILL_REJECTED',
        payload: { skillId: req.skillId, errorCode: 'E_NOT_FOUND', reason: notFoundErr.message },
      });
      return err(notFoundErr);
    }

    const hydrated = this.hydrateRow(row);
    if (!hydrated.ok) {
      this.emitAuditEvent({
        projectId: req.projectId,
        workflowRunId: req.workflowRunId,
        taskId: req.taskId,
        recordAuditEvents: req.recordAuditEvents,
        type: 'SKILL_REJECTED',
        payload: {
          skillId: row.id,
          errorCode: hydrated.error.code,
          reason: hydrated.error.message,
        },
      });
      return hydrated;
    }

    const record = hydrated.value;
    if (visitedSkillIds.has(record.id)) {
      return err(
        createNexaError('E_VALIDATION', `Cyclic skill dependency detected involving '${record.id}'`, {
          details: { skillId: record.id },
        }),
      );
    }
    visitedSkillIds.add(record.id);

    // 1. Requested write-path confinement check (S8 outside-workspace write rejection)
    if (req.requestedWritePaths && req.requestedWritePaths.length > 0) {
      for (const writePath of req.requestedWritePaths) {
        const relCheck = validateRepoRelativePath(writePath);
        if (!relCheck.ok) {
          this.emitAuditEvent({
            projectId: req.projectId,
            workflowRunId: req.workflowRunId,
            taskId: req.taskId,
            recordAuditEvents: req.recordAuditEvents,
            type: 'PERMISSION_DENIED',
            payload: {
              subject: 'SKILL',
              subjectId: record.id,
              permission: 'fs:write',
              decision: 'DENIED',
            },
          });
          return err(
            createNexaError(
              'E_PATH_ESCAPE',
              `Skill '${record.id}' requested outside-workspace write path '${writePath}'`,
              { details: { skillId: record.id, offendingPath: writePath } },
            ),
          );
        }
        if (req.workspaceRoot) {
          const confined = resolveInside(req.workspaceRoot, relCheck.value, {
            mustExist: false,
            allowRoot: false,
            allowContainedSymlinkRead: false,
            requireRelative: true,
          });
          if (!confined.ok) {
            this.emitAuditEvent({
              projectId: req.projectId,
              workflowRunId: req.workflowRunId,
              taskId: req.taskId,
              recordAuditEvents: req.recordAuditEvents,
              type: 'PERMISSION_DENIED',
              payload: {
                subject: 'SKILL',
                subjectId: record.id,
                permission: 'fs:write',
                decision: 'DENIED',
              },
            });
            return confined;
          }
        }
      }
    }

    // 2. Enabled check
    if (!record.enabled) {
      const disabledErr = createNexaError(
        'E_PERMISSION_DENIED',
        `Skill '${record.id}' is currently disabled`,
        { details: { skillId: record.id } },
      );
      this.emitAuditEvent({
        projectId: req.projectId,
        workflowRunId: req.workflowRunId,
        taskId: req.taskId,
        recordAuditEvents: req.recordAuditEvents,
        type: 'SKILL_REJECTED',
        payload: {
          skillId: record.id,
          errorCode: 'E_PERMISSION_DENIED',
          reason: disabledErr.message,
        },
      });
      return err(disabledErr);
    }

    // 3. Cryptographic SHA-256 verification BEFORE trust/permission checks so tampering ALWAYS yields E_CHECKSUM_MISMATCH
    const storageCheck = this.verifyRecordStorageIntegrity(record);
    if (!storageCheck.ok) {
      this.emitAuditEvent({
        projectId: req.projectId,
        workflowRunId: req.workflowRunId,
        taskId: req.taskId,
        recordAuditEvents: req.recordAuditEvents,
        type: 'SKILL_REJECTED',
        payload: {
          skillId: record.id,
          errorCode: storageCheck.error.code,
          reason: storageCheck.error.message,
        },
      });
      return storageCheck;
    }
    const {
      bundleSha256: verifiedBundleSha256,
      entryPointPath,
      promptContent,
    } = storageCheck.value;

    // 4. TrustTier enforcement (S8: UNVERIFIED external skills default-deny!)
    if (record.trustTier === 'UNVERIFIED') {
      const explicitlyAllowed =
        record.approvedForExecution && Boolean(req.allowApprovedUnverified);
      if (!explicitlyAllowed) {
        const unverifiedCheck = verifySkillManifestIntegrity(record.rootDir ?? '.', {
          trustTier: 'UNVERIFIED',
          files: record.manifest.files,
          expectedBundleSha256: record.metadata.integrityChecksum,
        });
        const denyError = !unverifiedCheck.ok
          ? unverifiedCheck.error
          : createNexaError('E_PERMISSION_DENIED', 'UNVERIFIED skill rejected');
        this.emitAuditEvent({
          projectId: req.projectId,
          workflowRunId: req.workflowRunId,
          taskId: req.taskId,
          recordAuditEvents: req.recordAuditEvents,
          type: 'SKILL_REJECTED',
          payload: {
            skillId: record.id,
            errorCode: denyError.code,
            reason: denyError.message,
          },
        });
        return err(denyError);
      }
    }

    // 5. External pinned skill first-run approval gate (Directive §13 / DATA_CONTRACTS §13.1)
    if (
      record.trustTier === 'EXTERNAL_PINNED' &&
      !record.approvedForExecution &&
      !req.externalSkillApproved
    ) {
      const approvalErr = createNexaError(
        'E_APPROVAL_REQUIRED',
        `External skill '${record.id}' requires explicit human approval before first execution`,
        { details: { skillId: record.id, trustTier: record.trustTier } },
      );
      this.emitAuditEvent({
        projectId: req.projectId,
        workflowRunId: req.workflowRunId,
        taskId: req.taskId,
        recordAuditEvents: req.recordAuditEvents,
        type: 'PERMISSION_DENIED',
        payload: {
          subject: 'SKILL',
          subjectId: record.id,
          permission: record.metadata.permissions[0] ?? 'fs:read',
          decision: 'APPROVAL_REQUIRED',
        },
      });
      return err(approvalErr);
    }

    // 6. Supported agent adapter check
    if (
      req.adapterId !== undefined &&
      record.metadata.supportedAgents.length > 0 &&
      !record.metadata.supportedAgents.includes(req.adapterId)
    ) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          `Skill '${record.id}' does not support agent adapter '${req.adapterId}'`,
          {
            details: {
              skillId: record.id,
              adapterId: req.adapterId,
              supportedAgents: record.metadata.supportedAgents,
            },
          },
        ),
      );
    }

    // 7.Requested permissions check via @nexaforge/security#evaluatePermissionGrant (S8!)
    const requiredPerms = [
      ...new Set<Permission>([
        ...record.metadata.permissions,
        ...record.manifest.requiredPermissions,
      ]),
    ];

    for (const perm of requiredPerms) {
      const grantRes = evaluatePermissionGrant({
        requested: perm,
        granted: req.grantedPermissions,
        ...(req.approvedPermissions ? { approvedPermissions: req.approvedPermissions } : {}),
      });
      if (!grantRes.ok) {
        const decision =
          grantRes.error.code === 'E_APPROVAL_REQUIRED' ? 'APPROVAL_REQUIRED' : 'DENIED';
        this.emitAuditEvent({
          projectId: req.projectId,
          workflowRunId: req.workflowRunId,
          taskId: req.taskId,
          recordAuditEvents: req.recordAuditEvents,
          type: 'PERMISSION_DENIED',
          payload: {
            subject: 'SKILL',
            subjectId: record.id,
            permission: perm,
            decision,
          },
        });
        return err(
          createNexaError(
            grantRes.error.code,
            `Skill '${record.id}' permission denied for '${perm}': ${grantRes.error.message}`,
            {
              retriable: false,
              details: {
                skillId: record.id,
                permission: perm,
                grantedPermissions: req.grantedPermissions,
                approvedPermissions: req.approvedPermissions ?? [],
              },
            },
          ),
        );
      }
    }

    // 8. Transitive dependency validation
    for (const depId of record.metadata.dependencies) {
      const depRes = this.evaluateSkillExecutionInternal(
        {
          ...req,
          skillId: depId,
        },
        visitedSkillIds,
      );
      if (!depRes.ok) {
        return depRes;
      }
    }

    return ok({
      skill: record,
      entryPointPath,
      promptContent,
      effectivePermissions: requiredPerms,
      bundleSha256: verifiedBundleSha256,
    });
  }
}

export function createSkillRegistry(options: SkillRegistryOptions): SkillRegistry {
  return new SkillRegistry(options);
}
