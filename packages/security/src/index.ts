export { err, makeSecurityError, ok } from './errors.js';

export {
  isContainedPath,
  isProtectedRepoPath,
  openContainedFile,
  resolveInside,
  safeReadFileInside,
  safeWriteFileInside,
  stripWindowsExtendedPrefix,
  validateRepoRelativePath,
  validateWindowsPathSegment,
  validateWorkspaceRoot,
  type ResolveInsideOptions,
} from './path-guard.js';

export {
  ALWAYS_BLOCKED_ENV_KEYS,
  BASE_ENV_ALLOWLIST_POSIX,
  BASE_ENV_ALLOWLIST_WIN32,
  buildChildEnv,
  buildHardenedGitEnv,
  filterSafePathEntries,
  isBlockedEnvKey,
  type BuildChildEnvOptions,
} from './env-guard.js';

export {
  assertCmdSafeArg,
  assertSafeArg,
  buildHardenedGitArgs,
  checkHostElevation,
  DEFAULT_ALLOWED_BINARIES,
  killProcessTree,
  parseWhoamiGroupsOutput,
  resolveBinary,
  resolveExecutable,
  safeSpawn,
  unwrapWindowsCmdShim,
  validateGitRef,
  type KillProcessTreeOptions,
  type KillProcessTreeResult,
  type ProcessKillMethod,
  type ResolvedExecutable,
  type ResolveExecutableOptions,
  type SafeSpawnHandle,
  type SafeSpawnRequest,
  type UnwrappedCmdShim,
} from './cmd-guard.js';

export {
  clearKnownSecrets,
  computeSecretFingerprint,
  createRedactingTransform,
  enforceSecretFreeExport,
  getDefaultSecretRegistry,
  isSecretExcludedPath,
  KnownSecretRegistry,
  redactObject,
  redactSecrets,
  redactString,
  registerKnownSecret,
  scanForSecrets,
  shannonEntropy,
  type RedactSecretsOptions,
  type RedactionResult,
  type ScanSecretsOptions,
  type SecretConfidence,
  type SecretFindingInfo,
} from './secret-redactor.js';

export { normalizeDisplayPath, stripControlSequences } from './log-sanitizer.js';

export {
  computeSkillBundleSha256,
  createTrustEnvelope,
  detectOsWeakeningPatterns,
  detectPromptInjectionSignals,
  evaluatePermissionGrant,
  generateSessionToken,
  TrustEnvelope,
  validateStudioHeaders,
  verifyBearerToken,
  verifySkillManifestIntegrity,
  wrapUntrustedEnvelope,
  type OsWeakeningFinding,
  type PermissionCheckRequest,
  type PromptInjectionSignal,
  type SkillIntegrityInput,
  type TrustEnvelopeMetadata,
  type TrustEnvelopeResult,
  type UntrustedTrustLabel,
} from './trust-policy.js';
