// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNexaError, err, nowIso, ok, type NexaError, type Result } from '@nexaforge/contracts';
import { resolveExecutable, resolveInside } from '@nexaforge/security';
import { z } from 'zod';

const DEFAULT_DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RUST_TOOLCHAIN_BINARIES = ['cargo', 'rustc'] as const;

const FORBIDDEN_CAPABILITY_PREFIXES = [
  'shell:',
  'process:',
  'cli:',
  'fs:allow-write',
  'fs:allow-remove',
  'fs:allow-rename',
  'fs:allow-copy',
  'http:',
  'updater:',
] as const;

const TauriWindowConfigSchema = z.object({
  label: z.string().min(1),
  title: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  minWidth: z.number().int().positive().optional(),
  minHeight: z.number().int().positive().optional(),
  resizable: z.boolean().optional(),
  fullscreen: z.boolean().optional(),
  center: z.boolean().optional(),
});

const TauriConfigFileSchema = z.object({
  $schema: z.string().optional(),
  productName: z.string().min(1),
  version: z.string().min(1),
  identifier: z.string().min(1),
  build: z.object({
    frontendDist: z.string().min(1),
    devUrl: z.string().optional(),
    beforeDevCommand: z.string().optional(),
    beforeBuildCommand: z.string().optional(),
  }),
  app: z.object({
    withGlobalTauri: z.boolean().optional(),
    windows: z.array(TauriWindowConfigSchema).min(1),
    security: z.object({
      csp: z.string().min(1),
      capabilities: z.array(z.string().min(1)).min(1),
      freezePrototype: z.boolean().optional(),
      dangerousDisableAssetCspModification: z.boolean().optional(),
    }),
  }),
});

const TauriCapabilityFileSchema = z.object({
  $schema: z.string().optional(),
  identifier: z.string().min(1),
  description: z.string().optional(),
  local: z.boolean().optional(),
  windows: z.array(z.string().min(1)).min(1),
  permissions: z.array(z.string().min(1)).min(1),
});

export type TauriConfigFile = z.infer<typeof TauriConfigFileSchema>;
export type TauriCapabilityFile = z.infer<typeof TauriCapabilityFileSchema>;

export interface TauriSecurityValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly config: TauriConfigFile | null;
  readonly defaultCapability: TauriCapabilityFile | null;
}

export type TauriBuildReadinessStatus =
  | 'READY'
  | 'RUST_TOOLCHAIN_NOT_INSTALLED'
  | 'TAURI_CONFIG_INVALID';

export interface ToolchainBinaryProbe {
  readonly binary: 'cargo' | 'rustc';
  readonly installed: boolean;
  readonly executablePath: string | null;
  readonly sha256: string | null;
  readonly errorCode: string | null;
  readonly detail: string;
}

export interface TauriBuildReadinessOptions {
  readonly desktopRootDir?: string;
  readonly excludedDirs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export interface TauriBuildReadinessReport {
  readonly ready: boolean;
  readonly status: TauriBuildReadinessStatus;
  readonly cargo: ToolchainBinaryProbe;
  readonly rustc: ToolchainBinaryProbe;
  readonly securityValidation: TauriSecurityValidationResult;
  readonly nativeArtifactPaths: readonly string[];
  readonly fallbackMode: 'NODE_CHROMIUM_APP_LAUNCHER';
  readonly skipStatus: string | null;
  readonly message: string;
  readonly checkedAt: string;
}

function parseCspDirectives(csp: string): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  for (const rawDirective of csp.split(';')) {
    const trimmed = rawDirective.trim();
    if (trimmed.length === 0) continue;
    const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
    const name = tokens[0]?.toLowerCase();
    if (!name) continue;
    map.set(name, tokens.slice(1));
  }
  return map;
}

export function getDefaultDesktopRootDir(): string {
  return DEFAULT_DESKTOP_ROOT;
}

export function loadTauriConfig(desktopRootDir = DEFAULT_DESKTOP_ROOT): Result<TauriConfigFile, NexaError> {
  const srcTauriDir = path.join(path.resolve(desktopRootDir), 'src-tauri');
  const resolved = resolveInside(srcTauriDir, 'tauri.conf.json', { mustExist: true });
  if (!resolved.ok) {
    return resolved;
  }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(resolved.value, 'utf8'));
    const parsed = TauriConfigFileSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid tauri.conf.json schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        ),
      );
    }
    return ok(parsed.data);
  } catch (cause: unknown) {
    return err(
      createNexaError(
        'E_VALIDATION',
        `Failed to parse tauri.conf.json: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    );
  }
}

export function loadTauriDefaultCapability(
  desktopRootDir = DEFAULT_DESKTOP_ROOT,
): Result<TauriCapabilityFile, NexaError> {
  const srcTauriDir = path.join(path.resolve(desktopRootDir), 'src-tauri');
  const resolved = resolveInside(srcTauriDir, path.join('capabilities', 'default.json'), {
    mustExist: true,
  });
  if (!resolved.ok) {
    return resolved;
  }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(resolved.value, 'utf8'));
    const parsed = TauriCapabilityFileSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid capabilities/default.json schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        ),
      );
    }
    return ok(parsed.data);
  } catch (cause: unknown) {
    return err(
      createNexaError(
        'E_VALIDATION',
        `Failed to parse capabilities/default.json: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    );
  }
}

export function validateTauriSecurityConfig(
  desktopRootDir = DEFAULT_DESKTOP_ROOT,
): TauriSecurityValidationResult {
  const errors: string[] = [];
  const resolvedRoot = path.resolve(desktopRootDir);
  const srcTauriDir = path.join(resolvedRoot, 'src-tauri');

  const requiredRustFiles = ['Cargo.toml', 'build.rs', 'src/main.rs', 'src/lib.rs'];
  for (const rel of requiredRustFiles) {
    const check = resolveInside(srcTauriDir, rel, { mustExist: true });
    if (!check.ok) {
      errors.push(`Missing required Tauri shell file: src-tauri/${rel}`);
    }
  }

  const confRes = loadTauriConfig(resolvedRoot);
  let config: TauriConfigFile | null = null;
  if (!confRes.ok) {
    errors.push(confRes.error.message);
  } else {
    config = confRes.value;
    if (config.productName !== 'NexaForge Studio') {
      errors.push(`Expected productName 'NexaForge Studio', found '${config.productName}'`);
    }
    if (config.identifier !== 'dev.nexaforge.studio') {
      errors.push(`Expected identifier 'dev.nexaforge.studio', found '${config.identifier}'`);
    }
    if (config.build.frontendDist !== '../../web/dist') {
      errors.push(`Expected build.frontendDist '../../web/dist', found '${config.build.frontendDist}'`);
    }
    if (config.app.withGlobalTauri === true) {
      errors.push('app.withGlobalTauri must be false for least-privilege isolation');
    }
    if (config.app.security.dangerousDisableAssetCspModification === true) {
      errors.push('dangerousDisableAssetCspModification must not be enabled');
    }

    const mainWin = config.app.windows.find((w) => w.label === 'main') ?? config.app.windows[0];
    if (!mainWin || mainWin.width !== 1440 || mainWin.height !== 900) {
      errors.push('Main window must configure 1440x900 default dimensions');
    }

    const csp = config.app.security.csp;
    if (csp.includes("'unsafe-eval'")) {
      errors.push("CSP must never permit 'unsafe-eval'");
    }
    const directives = parseCspDirectives(csp);
    const defaultSrc = directives.get('default-src') ?? [];
    if (defaultSrc.length !== 1 || defaultSrc[0] !== "'self'") {
      errors.push("CSP default-src must be strictly \"'self'\"");
    }

    const connectSrc = directives.get('connect-src') ?? [];
    if (!connectSrc.includes("'self'") || !connectSrc.includes('http://127.0.0.1:*')) {
      errors.push("CSP connect-src must include \"'self'\" and 'http://127.0.0.1:*'");
    }
    for (const src of connectSrc) {
      if (src !== "'self'" && src !== 'http://127.0.0.1:*' && src !== 'http://localhost:*') {
        errors.push(`CSP connect-src contains non-loopback origin '${src}'`);
      }
    }

    const imgSrc = directives.get('img-src') ?? [];
    if (!imgSrc.includes("'self'") || !imgSrc.includes('data:')) {
      errors.push("CSP img-src must include \"'self'\" and 'data:'");
    }

    const styleSrc = directives.get('style-src') ?? [];
    if (!styleSrc.includes("'self'") || !styleSrc.includes("'unsafe-inline'")) {
      errors.push("CSP style-src must include \"'self'\" and \"'unsafe-inline'\"");
    }
  }

  const capRes = loadTauriDefaultCapability(resolvedRoot);
  let defaultCapability: TauriCapabilityFile | null = null;
  if (!capRes.ok) {
    errors.push(capRes.error.message);
  } else {
    defaultCapability = capRes.value;
    if (defaultCapability.identifier !== 'default') {
      errors.push(`Expected capability identifier 'default', found '${defaultCapability.identifier}'`);
    }
    for (const perm of defaultCapability.permissions) {
      const normalized = perm.trim().toLowerCase();
      if (FORBIDDEN_CAPABILITY_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
        errors.push(`Forbidden non-least-privilege Tauri capability '${perm}'`);
      } else if (!normalized.startsWith('core:')) {
        errors.push(`Tauri capability '${perm}' must stay within least-privilege 'core:*' scope`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    config,
    defaultCapability,
  };
}

function collectRealNativeArtifacts(desktopRootDir: string): readonly string[] {
  const bundleDir = path.join(path.resolve(desktopRootDir), 'src-tauri', 'target', 'release', 'bundle');
  if (!fs.existsSync(bundleDir)) {
    return [];
  }
  const found: string[] = [];
  const artifactExtensions = new Set(['.exe', '.msi', '.dmg', '.appimage', '.deb', '.rpm']);
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && artifactExtensions.has(path.extname(entry.name).toLowerCase())) {
        found.push(full);
      }
    }
  };
  try {
    walk(bundleDir);
  } catch {
    return [];
  }
  return found;
}

function probeRustBinary(
  binary: 'cargo' | 'rustc',
  opts: {
    readonly excludedDirs: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly platform: NodeJS.Platform;
  },
): ToolchainBinaryProbe {
  const res = resolveExecutable(binary, {
    allowedBinaries: RUST_TOOLCHAIN_BINARIES,
    excludedDirs: opts.excludedDirs,
    env: opts.env,
    platform: opts.platform,
  });

  if (!res.ok) {
    return {
      binary,
      installed: false,
      executablePath: null,
      sha256: null,
      errorCode: res.error.code,
      detail: res.error.message,
    };
  }

  return {
    binary,
    installed: true,
    executablePath: res.value.executablePath,
    sha256: res.value.sha256,
    errorCode: null,
    detail: `Resolved ${binary} at ${res.value.executablePath}`,
  };
}

export function checkTauriBuildReadiness(
  options: TauriBuildReadinessOptions = {},
): TauriBuildReadinessReport {
  const desktopRootDir = path.resolve(options.desktopRootDir ?? DEFAULT_DESKTOP_ROOT);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const excludedDirs = options.excludedDirs ?? [desktopRootDir];

  const securityValidation = validateTauriSecurityConfig(desktopRootDir);
  const cargo = probeRustBinary('cargo', { excludedDirs, env, platform });
  const rustc = probeRustBinary('rustc', { excludedDirs, env, platform });
  const nativeArtifactPaths = collectRealNativeArtifacts(desktopRootDir);

  if (!cargo.installed || !rustc.installed) {
    const missing: string[] = [];
    if (!cargo.installed) missing.push('cargo');
    if (!rustc.installed) missing.push('rustc');
    return {
      ready: false,
      status: 'RUST_TOOLCHAIN_NOT_INSTALLED',
      cargo,
      rustc,
      securityValidation,
      nativeArtifactPaths,
      fallbackMode: 'NODE_CHROMIUM_APP_LAUNCHER',
      skipStatus: 'SKIPPED_NATIVE_RUST_BUNDLE (reason: cargo toolchain not installed on host)',
      message: `Rust toolchain (${missing.join(', ')}) is not installed on this host; native Tauri bundle compilation is honestly skipped and Node-native Chromium desktop app-mode launcher is active.`,
      checkedAt: nowIso(),
    };
  }

  if (!securityValidation.valid) {
    return {
      ready: false,
      status: 'TAURI_CONFIG_INVALID',
      cargo,
      rustc,
      securityValidation,
      nativeArtifactPaths,
      fallbackMode: 'NODE_CHROMIUM_APP_LAUNCHER',
      skipStatus: null,
      message: `Tauri v2 configuration failed security validation: ${securityValidation.errors.join('; ')}`,
      checkedAt: nowIso(),
    };
  }

  return {
    ready: true,
    status: 'READY',
    cargo,
    rustc,
    securityValidation,
    nativeArtifactPaths,
    fallbackMode: 'NODE_CHROMIUM_APP_LAUNCHER',
    skipStatus: null,
    message: 'Rust cargo + rustc toolchain and Tauri v2 security configuration are ready for native bundle compilation.',
    checkedAt: nowIso(),
  };
}
