#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * NexaForge Security & Open-Source License Compliance Verifier
 *
 * Enforces:
 * 1. Secret-Guard Scan (SC-SECRET): Zero leaked credentials, private keys, or API tokens
 *    across repository source/config/docs (honoring SC-SECRET-02 placeholder allowlist).
 * 2. Workflow Least-Privilege & Expression Hardening: Every .github/workflows/*.yml
 *    must declare least-privilege `permissions` (`contents: read`) and never interpolate
 *    untrusted event titles/bodies directly into `run:` shell blocks.
 * 3. Apache-2.0 Workspace & Dependency License Gate:
 *    - Root `LICENSE` contains Apache License, Version 2.0 (January 2004).
 *    - Every workspace `package.json` (`root`, `packages/*`, `adapters/*`, `apps/*`)
 *      declares `"license": "Apache-2.0"` and `"type": "module"`.
 *    - Zero Category-X / strong copyleft packages (`AGPL-*`, `GPL-*`, `LGPL-*`, `SSPL*`,
 *      `CC-BY-NC*`, `CC-BY-SA*`, `UNLICENSED`) and zero quarantined `firecrawl` server code.
 *    - Production runtime dependencies strictly match ASF Category A permissive licenses.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const ASF_CATEGORY_A_LICENSES = new Set([
  'Apache-2.0',
  'MIT',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'CC0-1.0',
  'Unlicense',
  'BlueOak-1.0.0',
  'Python-2.0',
  'MIT OR Apache-2.0',
  '(MIT OR Apache-2.0)',
  '(MIT OR CC0-1.0)',
  'MIT AND ISC',
]);

const DEV_BUILD_CATEGORY_B_ALLOWLIST = new Map([
  ['caniuse-lite', new Set(['CC-BY-4.0'])],
  ['lightningcss', new Set(['MPL-2.0'])],
]);

const FORBIDDEN_LICENSE_RE =
  /\b(AGPL|GPL|LGPL|SSPL|EUPL|OSL|CPAL|CC-BY-NC|CC-BY-SA|UNLICENSED|PROPRIETARY)\b/i;

const SECRET_RULES = [
  {
    id: 'private_key_pem',
    re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    id: 'aws_access_key_id',
    re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
  },
  {
    id: 'github_pat',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\b|\bgithub_pat_[A-Za-z0-9_]{22,255}\b/,
  },
  {
    id: 'openai_api_key',
    re: /\bsk-(?:proj-|svcacct-|admin-)[A-Za-z0-9_-]{24,}\b/,
  },
  {
    id: 'anthropic_api_key',
    re: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{24,}\b/,
  },
  {
    id: 'google_api_key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    id: 'slack_token',
    re: /\bxox[abposr]-[0-9]{10,13}-[0-9]{10,13}-[A-Za-z0-9]{24,}\b/,
  },
  {
    id: 'stripe_live_key',
    re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/,
  },
  {
    id: 'npm_automation_token',
    re: /\bnpm_[A-Za-z0-9]{36}\b/,
  },
];

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-release',
  'coverage',
  'target',
  '.nexaforge',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.pdf',
  '.zip',
  '.gz',
  '.tgz',
  '.db',
  '.sqlite',
  '.wasm',
]);

function parseCliOptions(argv) {
  let mode = 'all';
  let prodLicensesJson = null;
  let allLicensesJson = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg === '--mode' && i + 1 < argv.length) {
      mode = argv[++i];
    } else if (arg === '--prod-licenses-json' && i + 1 < argv.length) {
      prodLicensesJson = argv[++i];
    } else if (arg === '--all-licenses-json' && i + 1 < argv.length) {
      allLicensesJson = argv[++i];
    }
  }
  return { mode, prodLicensesJson, allLicensesJson };
}

function isPlaceholderToken(matchText, fullLine, relPath) {
  if (matchText.endsWith('EXAMPLE')) return true;
  if (
    /xxxx|changeme|placeholder|dummy|fake|test_fixture|redacted|<YOUR_|ABCDEFGHIJKLMNOP|1234567890/i.test(
      matchText,
    )
  ) {
    return true;
  }
  const body = matchText.replace(/^[A-Za-z_-]+/, '');
  if (body.length >= 8 && new Set(body.split('')).size <= 2) {
    return true;
  }
  // Ignore regex table documentation rows in docs/security/SECURITY_CONTROLS_SPEC.md
  if (fullLine.includes('\\b') || fullLine.includes('(?:')) {
    return true;
  }
  // Allow explicit synthetic redaction test variables in unit/E2E test files
  if (
    /\.test\.tsx?$/.test(relPath) &&
    /\b(?:fake|mock|dummy|synthetic|fixture|redact|canary)/i.test(fullLine)
  ) {
    return true;
  }
  return false;
}

function isSyntheticSecurityTestFile(relPath) {
  return (
    relPath === '.github/scripts/verify-security-and-licenses.mjs' ||
    relPath.startsWith('packages/security/test/') ||
    relPath.startsWith('packages/verifier/test/') ||
    relPath.startsWith('packages/telemetry/test/')
  );
}

function walkRepoFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRepoFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!BINARY_EXTENSIONS.has(ext)) {
        out.push(full);
      }
    }
  }
  return out;
}

function runSecretScan() {
  const files = walkRepoFiles(rootDir);
  const findings = [];

  for (const file of files) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    if (isSyntheticSecurityTestFile(rel)) continue;

    const content = fs.readFileSync(file, 'utf8');
    const lines = content.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      for (const rule of SECRET_RULES) {
        const match = rule.re.exec(line);
        if (match && !isPlaceholderToken(match[0], line, rel)) {
          const redactedPrefix = `${match[0].slice(0, 6)}...[REDACTED]`;
          findings.push(`${rel}:${idx + 1}: rule=${rule.id} match=${redactedPrefix}`);
        }
      }
    }
  }

  return { scannedFiles: files.length, findings };
}

function runWorkflowSecurityScan() {
  const workflowsDir = path.join(rootDir, '.github', 'workflows');
  const violations = [];
  if (!fs.existsSync(workflowsDir)) {
    return { workflowCount: 0, violations };
  }

  const files = fs
    .readdirSync(workflowsDir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .sort();

  const unsafeExprRe =
    /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review|discussion|commits|head_commit)\.(?:title|body|message)/;

  for (const file of files) {
    const full = path.join(workflowsDir, file);
    const text = fs.readFileSync(full, 'utf8');
    if (!/^permissions:\s*\r?\n\s+contents:\s*read\b/m.test(text)) {
      violations.push(
        `.github/workflows/${file}: missing top-level least-privilege 'permissions: contents: read'`,
      );
    }
    if (/\bpermissions:\s*write-all\b/i.test(text)) {
      violations.push(`.github/workflows/${file}: forbidden 'permissions: write-all'`);
    }
    const lines = text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (unsafeExprRe.test(line)) {
        violations.push(
          `.github/workflows/${file}:${idx + 1}: unsafe untrusted GitHub event expression interpolation`,
        );
      }
    });
  }

  return { workflowCount: files.length, violations };
}

function isAllowedDevCategoryB(pkgName, license) {
  if (pkgName.startsWith('lightningcss-') && license === 'MPL-2.0') {
    return true;
  }
  const allowed = DEV_BUILD_CATEGORY_B_ALLOWLIST.get(pkgName);
  return allowed ? allowed.has(license) : false;
}

function verifyLicensesJsonMap(jsonPath, isProdOnly, violations) {
  const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, ''));
  let packageCount = 0;

  for (const [licenseKey, entries] of Object.entries(raw)) {
    const pkgList = Array.isArray(entries) ? entries : [];
    for (const pkg of pkgList) {
      packageCount += 1;
      const pkgName = String(pkg.name ?? '');
      if (pkgName.toLowerCase().includes('firecrawl')) {
        violations.push(
          `Quarantine violation (${isProdOnly ? 'prod' : 'all'}): forbidden AGPL package '${pkgName}' detected`,
        );
      }
      if (FORBIDDEN_LICENSE_RE.test(licenseKey)) {
        violations.push(
          `Forbidden copyleft/proprietary license '${licenseKey}' on package '${pkgName}'`,
        );
        continue;
      }
      if (ASF_CATEGORY_A_LICENSES.has(licenseKey)) {
        continue;
      }
      if (!isProdOnly && isAllowedDevCategoryB(pkgName, licenseKey)) {
        continue;
      }
      violations.push(
        `Unapproved ${isProdOnly ? 'production' : 'workspace'} dependency license '${licenseKey}' on '${pkgName}'`,
      );
    }
  }
  return packageCount;
}

function runLicenseComplianceCheck(options) {
  const violations = [];

  const rootLicensePath = path.join(rootDir, 'LICENSE');
  if (!fs.existsSync(rootLicensePath)) {
    violations.push('Missing root LICENSE file');
  } else {
    const licenseText = fs.readFileSync(rootLicensePath, 'utf8');
    if (
      !licenseText.includes('Apache License') ||
      !licenseText.includes('Version 2.0, January 2004')
    ) {
      violations.push('Root LICENSE does not contain unmodified Apache License, Version 2.0');
    }
  }

  const workspacePkgPaths = [path.join(rootDir, 'package.json')];
  for (const group of ['packages', 'adapters', 'apps', 'examples']) {
    const groupDir = path.join(rootDir, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(groupDir, entry.name, 'package.json');
      if (fs.existsSync(pkgPath)) {
        workspacePkgPaths.push(pkgPath);
      }
    }
  }

  for (const pkgPath of workspacePkgPaths) {
    const rel = path.relative(rootDir, pkgPath).replace(/\\/g, '/');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.license !== 'Apache-2.0') {
      violations.push(`${rel}: expected "license": "Apache-2.0", found "${String(pkg.license)}"`);
    }
    if (pkg.type !== 'module') {
      violations.push(`${rel}: expected "type": "module", found "${String(pkg.type)}"`);
    }
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    };
    for (const depName of Object.keys(allDeps)) {
      if (depName.toLowerCase().includes('firecrawl')) {
        violations.push(`${rel}: forbidden dependency '${depName}' (AGPL quarantine wall)`);
      }
    }
  }

  let prodChecked = 0;
  let allChecked = 0;
  if (options.prodLicensesJson && fs.existsSync(options.prodLicensesJson)) {
    prodChecked = verifyLicensesJsonMap(options.prodLicensesJson, true, violations);
  }
  if (options.allLicensesJson && fs.existsSync(options.allLicensesJson)) {
    allChecked = verifyLicensesJsonMap(options.allLicensesJson, false, violations);
  }

  // Also scan installed node_modules/.pnpm/*/node_modules/*/package.json directly when present
  let pnpmScanned = 0;
  const pnpmDir = path.join(rootDir, 'node_modules', '.pnpm');
  if (fs.existsSync(pnpmDir)) {
    for (const storeEntry of fs.readdirSync(pnpmDir, { withFileTypes: true })) {
      if (!storeEntry.isDirectory() || storeEntry.name === 'node_modules') continue;
      const innerNm = path.join(pnpmDir, storeEntry.name, 'node_modules');
      if (!fs.existsSync(innerNm)) continue;
      for (const pkgEntry of fs.readdirSync(innerNm, { withFileTypes: true })) {
        if (!pkgEntry.isDirectory() && !pkgEntry.isSymbolicLink()) continue;
        if (pkgEntry.name.startsWith('@')) {
          const scopeDir = path.join(innerNm, pkgEntry.name);
          if (!fs.existsSync(scopeDir)) continue;
          for (const scoped of fs.readdirSync(scopeDir, { withFileTypes: true })) {
            const pJson = path.join(scopeDir, scoped.name, 'package.json');
            if (fs.existsSync(pJson)) {
              pnpmScanned += 1;
              checkInstalledPackageJson(pJson, violations);
            }
          }
        } else {
          const pJson = path.join(innerNm, pkgEntry.name, 'package.json');
          if (fs.existsSync(pJson)) {
            pnpmScanned += 1;
            checkInstalledPackageJson(pJson, violations);
          }
        }
      }
    }
  }

  return {
    workspacePackagesChecked: workspacePkgPaths.length,
    pnpmPackagesScanned: pnpmScanned,
    prodChecked,
    allChecked,
    violations,
  };
}

function checkInstalledPackageJson(pkgJsonPath, violations) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return;
  }
  const name = String(pkg.name ?? '');
  if (!name || name.startsWith('@nexaforge/')) return;

  if (name.toLowerCase().includes('firecrawl')) {
    violations.push(`Installed package quarantine violation: '${name}'`);
  }

  const rawLicense =
    typeof pkg.license === 'string'
      ? pkg.license
      : pkg.license && typeof pkg.license.type === 'string'
        ? pkg.license.type
        : '';

  if (rawLicense && FORBIDDEN_LICENSE_RE.test(rawLicense)) {
    violations.push(`Installed package '${name}@${String(pkg.version)}' has forbidden license '${rawLicense}'`);
  }
}

const options = parseCliOptions(process.argv.slice(2));
const errors = [];

if (options.mode === 'all' || options.mode === 'secrets') {
  const secretResult = runSecretScan();
  if (secretResult.findings.length > 0) {
    errors.push(...secretResult.findings.map((f) => `[SECRET] ${f}`));
  } else {
    console.log(`Secret-guard scan OK (${secretResult.scannedFiles} repository files scanned, 0 leaked secrets).`);
  }
}

if (options.mode === 'all' || options.mode === 'workflows') {
  const wfResult = runWorkflowSecurityScan();
  if (wfResult.violations.length > 0) {
    errors.push(...wfResult.violations.map((v) => `[WORKFLOW-SECURITY] ${v}`));
  } else {
    console.log(
      `Workflow least-privilege & injection scan OK (${wfResult.workflowCount} workflow files verified).`,
    );
  }
}

if (options.mode === 'all' || options.mode === 'licenses') {
  const licResult = runLicenseComplianceCheck(options);
  if (licResult.violations.length > 0) {
    errors.push(...licResult.violations.map((v) => `[LICENSE] ${v}`));
  } else {
    console.log(
      `Apache-2.0 license gate OK (${licResult.workspacePackagesChecked} workspace package.json files, ${licResult.pnpmPackagesScanned} installed store entries, 0 copyleft/quarantine violations).`,
    );
  }
}

if (errors.length > 0) {
  console.error(`Security & license verification FAILED (${errors.length} violation(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}
