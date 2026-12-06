// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SkillManifest,
  canonicalJson,
  createNexaError,
  err,
  ok,
  sha256Hex,
  type NexaError,
  type Result,
  type Sha256Hex,
} from '@nexaforge/contracts';
import {
  computeSkillBundleSha256,
  detectOsWeakeningPatterns,
  detectPromptInjectionSignals,
  resolveInside,
  safeReadFileInside,
  validateRepoRelativePath,
  verifySkillManifestIntegrity,
} from '@nexaforge/security';
import {
  SKILL_MANDATORY_FIELDS,
  SkillMetadataSchema,
  SkillPackageDocumentSchema,
  type CreateSkillPackageInput,
  type SkillFileEntry,
  type SkillMetadata,
  type SkillPackageDocument,
  type ValidateSkillDirOptions,
  type ValidatedSkillBundle,
} from './types.js';

export function getDefaultBuiltinSkillsDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, '..', '..', '..', 'skills');
}

export function computeSkillManifestSha256(
  manifestWithoutSha: Omit<SkillManifest, 'manifestSha256'>,
): Sha256Hex {
  return sha256Hex(canonicalJson(manifestWithoutSha));
}

function hasPathEscapeSyntax(rawPath: unknown): boolean {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return false;
  }
  const check = validateRepoRelativePath(rawPath);
  return !check.ok;
}

function collectRelativeFilesRecursive(rootDir: string, currentRel = ''): string[] {
  const fullDir = currentRel.length === 0 ? rootDir : path.join(rootDir, currentRel);
  const entries = fs.readdirSync(fullDir, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    if (entry.name === 'skill.json' && currentRel.length === 0) {
      continue;
    }
    const relPosix = currentRel.length === 0 ? entry.name : `${currentRel}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...collectRelativeFilesRecursive(rootDir, relPosix));
    } else if (entry.isFile()) {
      results.push(relPosix);
    }
  }

  return results.sort();
}

export function buildSkillPackageDocument(
  input: CreateSkillPackageInput,
): Result<SkillPackageDocument, NexaError> {
  if (!fs.existsSync(input.skillDir) || !fs.statSync(input.skillDir).isDirectory()) {
    return err(
      createNexaError('E_NOT_FOUND', `Skill directory does not exist: ${input.skillDir}`, {
        details: { skillDir: input.skillDir },
      }),
    );
  }

  const realRoot = fs.realpathSync.native(input.skillDir);
  const relFiles = input.includeFiles
    ? [...input.includeFiles]
    : collectRelativeFilesRecursive(realRoot);

  if (relFiles.length === 0) {
    return err(
      createNexaError('E_VALIDATION', 'Skill directory must contain at least one payload file'),
    );
  }

  const fileEntries: SkillFileEntry[] = [];
  for (const rel of relFiles) {
    const relCheck = validateRepoRelativePath(rel);
    if (!relCheck.ok) {
      return relCheck;
    }
    const resolved = resolveInside(realRoot, relCheck.value, {
      mustExist: true,
      allowRoot: false,
      allowContainedSymlinkRead: false,
      requireRelative: true,
    });
    if (!resolved.ok) {
      return resolved;
    }
    const st = fs.lstatSync(resolved.value);
    if (st.isSymbolicLink() || !st.isFile()) {
      return err(
        createNexaError('E_VALIDATION', `Skill entry '${relCheck.value}' must be a regular file`),
      );
    }
    const buf = fs.readFileSync(resolved.value);
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    fileEntries.push({
      path: relCheck.value,
      sha256: digest,
      bytes: st.size,
    });
  }

  fileEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const entryCheck = validateRepoRelativePath(input.entryPoint);
  if (!entryCheck.ok) {
    return entryCheck;
  }

  if (!fileEntries.some((f) => f.path === entryCheck.value)) {
    return err(
      createNexaError(
        'E_VALIDATION',
        `Skill entryPoint '${entryCheck.value}' must be included in skill files`,
      ),
    );
  }

  const integrityChecksum = computeSkillBundleSha256(fileEntries);
  const skillId = input.id ?? `${input.name}@${input.version}`;
  const license = input.license ?? 'Apache-2.0';
  const preferredCategories = input.preferredCategories ? [...input.preferredCategories] : [];
  const dependencies = input.dependencies ? [...input.dependencies] : [];

  const manifestWithoutSha: Omit<SkillManifest, 'manifestSha256'> = {
    id: skillId,
    name: input.name,
    version: input.version,
    description: input.description,
    license,
    trustTier: input.trustTier,
    requiredPermissions: [...input.permissions],
    preferredCategories,
    entrypointPromptFile: entryCheck.value,
    files: fileEntries,
  };
  const manifestSha256 = computeSkillManifestSha256(manifestWithoutSha);

  const parsedDoc = SkillPackageDocumentSchema.safeParse({
    id: skillId,
    name: input.name,
    version: input.version,
    description: input.description,
    author: input.author,
    license,
    trustTier: input.trustTier,
    capabilities: [...input.capabilities],
    supportedAgents: [...input.supportedAgents],
    permissions: [...input.permissions],
    dependencies,
    preferredCategories,
    entryPoint: entryCheck.value,
    integrityChecksum,
    files: fileEntries,
    manifestSha256,
  });

  if (!parsedDoc.success) {
    return err(
      createNexaError(
        'E_VALIDATION',
        `Invalid skill package specification: ${parsedDoc.error.issues.map((i) => i.message).join('; ')}`,
        { details: { issues: parsedDoc.error.issues } },
      ),
    );
  }

  return ok(parsedDoc.data);
}

export class SkillValidator {
  public validateMetadata(raw: unknown): Result<SkillMetadata, NexaError> {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return err(createNexaError('E_VALIDATION', 'Skill metadata must be a JSON object'));
    }

    const record = raw as Record<string, unknown>;
    const missingFields = SKILL_MANDATORY_FIELDS.filter((field) => record[field] === undefined);
    if (missingFields.length > 0) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Skill metadata missing mandatory field(s): ${missingFields.join(', ')}`,
          { details: { missingFields } },
        ),
      );
    }

    if (hasPathEscapeSyntax(record['entryPoint'])) {
      return err(
        createNexaError(
          'E_PATH_ESCAPE',
          `Skill entryPoint '${String(record['entryPoint'])}' attempts path escape outside skill root`,
          { details: { entryPoint: record['entryPoint'] } },
        ),
      );
    }

    const candidate: Record<string, unknown> = {};
    for (const field of SKILL_MANDATORY_FIELDS) {
      candidate[field] = record[field];
    }

    const parsed = SkillMetadataSchema.safeParse(candidate);
    if (!parsed.success) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid skill metadata: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          { details: { issues: parsed.error.issues } },
        ),
      );
    }

    return ok(parsed.data);
  }

  public validateContractManifest(raw: unknown): Result<SkillManifest, NexaError> {
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      if (hasPathEscapeSyntax(rec['entrypointPromptFile'])) {
        return err(
          createNexaError(
            'E_PATH_ESCAPE',
            `Skill entrypointPromptFile '${String(rec['entrypointPromptFile'])}' attempts path escape`,
            { details: { entrypointPromptFile: rec['entrypointPromptFile'] } },
          ),
        );
      }
      if (Array.isArray(rec['files'])) {
        for (const item of rec['files']) {
          if (
            item !== null &&
            typeof item === 'object' &&
            hasPathEscapeSyntax((item as Record<string, unknown>)['path'])
          ) {
            const badPath = (item as Record<string, unknown>)['path'];
            return err(
              createNexaError(
                'E_PATH_ESCAPE',
                `Skill file path '${String(badPath)}' attempts path escape`,
                { details: { path: badPath } },
              ),
            );
          }
        }
      }
    }

    const parsed = SkillManifest.safeParse(raw);
    if (!parsed.success) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid SkillManifest: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          { details: { issues: parsed.error.issues } },
        ),
      );
    }

    const manifest = parsed.data;
    if (!manifest.files.some((f) => f.path === manifest.entrypointPromptFile)) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `SkillManifest entrypointPromptFile '${manifest.entrypointPromptFile}' is not listed in files[]`,
          { details: { entrypointPromptFile: manifest.entrypointPromptFile } },
        ),
      );
    }

    const { manifestSha256, ...withoutSha } = manifest;
    const expectedSha = computeSkillManifestSha256(withoutSha);
    if (expectedSha !== manifestSha256.toLowerCase()) {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          `SkillManifest manifestSha256 mismatch (expected ${expectedSha}, got ${manifestSha256})`,
          {
            details: {
              skillId: manifest.id,
              expectedManifestSha256: expectedSha,
              actualManifestSha256: manifestSha256,
            },
          },
        ),
      );
    }

    return ok(manifest);
  }

  public validateSkillDirectory(
    skillDir: string,
    opts?: ValidateSkillDirOptions,
  ): Result<ValidatedSkillBundle, NexaError> {
    if (!fs.existsSync(skillDir)) {
      return err(
        createNexaError('E_NOT_FOUND', `Skill directory not found: ${skillDir}`, {
          details: { skillDir },
        }),
      );
    }
    const stat = fs.lstatSync(skillDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return err(
        createNexaError(
          'E_PATH_ESCAPE',
          `Skill root must be a real directory (not file or symlink): ${skillDir}`,
          { details: { skillDir } },
        ),
      );
    }

    const realSkillDir = fs.realpathSync.native(skillDir);
    const manifestJsonRead = safeReadFileInside(realSkillDir, 'skill.json');
    if (!manifestJsonRead.ok) {
      return manifestJsonRead;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(manifestJsonRead.value.toString('utf8')) as unknown;
    } catch (parseErr: unknown) {
      return err(
        createNexaError('E_VALIDATION', 'Malformed JSON in skill.json', {
          details: {
            skillDir: realSkillDir,
            parseError: parseErr instanceof Error ? parseErr.message : String(parseErr),
          },
        }),
      );
    }

    const metaRes = this.validateMetadata(rawJson);
    if (!metaRes.ok) {
      return metaRes;
    }
    const metadata = metaRes.value;

    if (rawJson !== null && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
      const rec = rawJson as Record<string, unknown>;
      if (Array.isArray(rec['files'])) {
        for (const f of rec['files']) {
          if (
            f !== null &&
            typeof f === 'object' &&
            hasPathEscapeSyntax((f as Record<string, unknown>)['path'])
          ) {
            const badPath = (f as Record<string, unknown>)['path'];
            return err(
              createNexaError(
                'E_PATH_ESCAPE',
                `Skill file entry '${String(badPath)}' attempts path escape`,
                { details: { path: badPath } },
              ),
            );
          }
        }
      }
    }

    const docParsed = SkillPackageDocumentSchema.safeParse(rawJson);
    if (!docParsed.success) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid skill.json schema: ${docParsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          { details: { issues: docParsed.error.issues } },
        ),
      );
    }
    const doc = docParsed.data;

    if (opts?.expectedTrustTier && doc.trustTier !== opts.expectedTrustTier) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          `Skill '${doc.id}' trustTier '${doc.trustTier}' does not match expected '${opts.expectedTrustTier}'`,
          { details: { skillId: doc.id, actualTrustTier: doc.trustTier, expectedTrustTier: opts.expectedTrustTier } },
        ),
      );
    }

    const contractCandidate: SkillManifest = {
      id: doc.id,
      name: doc.name,
      version: doc.version,
      description: doc.description,
      license: doc.license,
      trustTier: doc.trustTier,
      requiredPermissions: [...doc.permissions],
      preferredCategories: [...doc.preferredCategories],
      entrypointPromptFile: doc.entryPoint,
      files: doc.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })),
      manifestSha256: doc.manifestSha256,
    };

    const contractRes = this.validateContractManifest(contractCandidate);
    if (!contractRes.ok) {
      return contractRes;
    }
    const manifest = contractRes.value;

    // Verify cryptographic file & bundle integrity first so tampered UNVERIFIED skills still fail with E_CHECKSUM_MISMATCH
    const cryptoIntegrity = verifySkillManifestIntegrity(realSkillDir, {
      trustTier: manifest.trustTier === 'UNVERIFIED' ? 'EXTERNAL_PINNED' : manifest.trustTier,
      files: manifest.files,
      expectedBundleSha256: metadata.integrityChecksum,
    });
    if (!cryptoIntegrity.ok) {
      return cryptoIntegrity;
    }

    if (opts?.disallowUnverified && manifest.trustTier === 'UNVERIFIED') {
      const unverifiedCheck = verifySkillManifestIntegrity(realSkillDir, {
        trustTier: 'UNVERIFIED',
        files: manifest.files,
        expectedBundleSha256: metadata.integrityChecksum,
      });
      if (!unverifiedCheck.ok) {
        return unverifiedCheck;
      }
    }

    const entryRead = safeReadFileInside(realSkillDir, metadata.entryPoint);
    if (!entryRead.ok) {
      return entryRead;
    }
    const entryPointContent = entryRead.value.toString('utf8');

    const osWeakening = detectOsWeakeningPatterns(entryPointContent);
    if (osWeakening.length > 0) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          `Skill '${doc.id}' entryPoint contains prohibited OS-weakening instructions (${osWeakening[0]?.ruleId ?? 'SC-OS'})`,
          { details: { skillId: doc.id, findings: osWeakening } },
        ),
      );
    }

    if (!opts?.allowPromptInjectionSignals) {
      const piSignals = detectPromptInjectionSignals(entryPointContent);
      if (piSignals.length > 0) {
        return err(
          createNexaError(
            'E_PERMISSION_DENIED',
            `Skill '${doc.id}' entryPoint contains prompt-injection override pattern (${piSignals[0]?.ruleId ?? 'SC-PI'})`,
            { details: { skillId: doc.id, signals: piSignals } },
          ),
        );
      }
    }

    return ok({
      rootDir: realSkillDir,
      document: doc,
      manifest,
      metadata,
      bundleSha256: cryptoIntegrity.value.bundleSha256,
      verifiedFiles: cryptoIntegrity.value.verifiedFiles,
      entryPointContent,
    });
  }
}

export function createSkillValidator(): SkillValidator {
  return new SkillValidator();
}
