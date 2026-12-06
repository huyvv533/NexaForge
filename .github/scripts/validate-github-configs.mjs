#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * NexaForge GitHub YAML & Governance Configuration Validator
 *
 * Syntactically and semantically validates all `.yml`/`.yaml` files under `.github/**`
 * and `.github/PULL_REQUEST_TEMPLATE.md` without external runtime dependencies:
 * - Balanced 2-space indentation, zero tab characters, balanced quotes/brackets/expressions
 * - Duplicate-key detection per YAML mapping scope
 * - Exact verification of referenced root `package.json` scripts and repository script paths
 * - GitHub Actions workflow structure (`name`, `on`, `permissions: contents: read`, `jobs`)
 * - GitHub Issue Form structure (`name`, `description`, `body` input IDs/types) & `config.yml`
 * - Pull Request template 8-Gate (`G1`–`G8`), coverage, zero `any`/`@ts-ignore`, & `Apache-2.0` checklist
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const githubDir = path.join(rootDir, '.github');

function collectYamlFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectYamlFiles(full, out);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.yml') || entry.name.endsWith('.yaml'))
    ) {
      out.push(full);
    }
  }
  return out;
}

function checkBalancedQuotesAndFlow(line, relPath, lineNo, errors) {
  let inSingle = false;
  let inDouble = false;
  const flowStack = [];

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const prev = i > 0 ? line[i - 1] : ' ';
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(prev))) {
      break;
    }
    const atScalarStart = i === 0 || /[\s:,\-[{]/.test(prev);
    if (ch === "'" && atScalarStart) {
      inSingle = true;
    } else if (ch === '"' && atScalarStart) {
      inDouble = true;
    } else if (ch === '[' || ch === '{') {
      flowStack.push(ch);
    } else if (ch === ']') {
      if (flowStack.pop() !== '[') {
        errors.push(`${relPath}:${lineNo}: unmatched ']' in YAML flow collection`);
      }
    } else if (ch === '}') {
      if (flowStack.pop() !== '{') {
        errors.push(`${relPath}:${lineNo}: unmatched '}' in YAML flow/expression`);
      }
    }
  }

  if (inSingle || inDouble) {
    errors.push(`${relPath}:${lineNo}: unclosed quote on YAML line`);
  }
  if (flowStack.length > 0) {
    errors.push(`${relPath}:${lineNo}: unclosed YAML flow bracket/brace '${flowStack.join('')}'`);
  }
}

function parseAndValidateYamlStructure(filePath, errors) {
  const relPath = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const raw = fs.readFileSync(filePath, 'utf8');
  if (raw.trim().length === 0) {
    errors.push(`${relPath}: empty YAML file`);
    return { topKeys: new Set(), raw };
  }

  const lines = raw.split(/\r?\n/);
  const topKeys = new Set();
  const scopeStack = []; // { indent: number, kind: 'map' | 'seq', keys: Set<string> }
  let blockScalarBaseIndent = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];

    if (line.includes('\t')) {
      errors.push(`${relPath}:${lineNo}: forbidden tab character in YAML indentation`);
    }

    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const indent = line.length - line.trimStart().length;

    if (blockScalarBaseIndent !== null) {
      if (indent > blockScalarBaseIndent) {
        continue;
      }
      blockScalarBaseIndent = null;
    }

    if (indent % 2 !== 0) {
      errors.push(`${relPath}:${lineNo}: YAML indentation (${indent}) must be a multiple of 2 spaces`);
    }

    checkBalancedQuotesAndFlow(line, relPath, lineNo, errors);

    // Check balanced ${{ ... }} expressions on non-block lines
    const exprOpens = (line.match(/\$\{\{/g) ?? []).length;
    const exprCloses = (line.match(/\}\}/g) ?? []).length;
    if (exprOpens !== exprCloses) {
      errors.push(`${relPath}:${lineNo}: unbalanced GitHub Actions '\${{ ... }}' expression`);
    }

    while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1].indent > indent) {
      scopeStack.pop();
    }

    if (trimmed === '---' || trimmed === '...') {
      scopeStack.length = 0;
      continue;
    }

    if (trimmed.startsWith('- ') || trimmed === '-') {
      if (
        scopeStack.length === 0 ||
        scopeStack[scopeStack.length - 1].indent < indent ||
        scopeStack[scopeStack.length - 1].kind !== 'seq'
      ) {
        scopeStack.push({ indent, kind: 'seq', keys: new Set() });
      }
      const afterDash = trimmed.slice(1).trim();
      const inlineMapMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:(?:\s+(.*))?$/.exec(afterDash);
      if (inlineMapMatch) {
        const itemMapIndent = indent + 2;
        const itemScope = { indent: itemMapIndent, kind: 'map', keys: new Set([inlineMapMatch[1]]) };
        scopeStack.push(itemScope);
        const val = (inlineMapMatch[2] ?? '').trim();
        if (/^[|>][+-]?\d*$/.test(val)) {
          blockScalarBaseIndent = itemMapIndent;
        }
      } else if (/^[|>][+-]?\d*$/.test(afterDash)) {
        blockScalarBaseIndent = indent;
      }
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_.*-]+|"[^"]+"|'[^']+')\s*:(?:\s+(.*))?$/.exec(trimmed);
    if (!kvMatch) {
      errors.push(`${relPath}:${lineNo}: invalid YAML mapping or sequence syntax -> ${trimmed}`);
      continue;
    }

    const key = kvMatch[1].replace(/^['"]|['"]$/g, '');
    const valuePart = (kvMatch[2] ?? '').trim();

    if (indent === 0) {
      topKeys.add(key);
    }

    let currentScope = scopeStack[scopeStack.length - 1];
    if (!currentScope || currentScope.indent < indent) {
      currentScope = { indent, kind: 'map', keys: new Set() };
      scopeStack.push(currentScope);
    } else if (currentScope.indent === indent && currentScope.kind === 'seq') {
      scopeStack.pop();
      currentScope = { indent, kind: 'map', keys: new Set() };
      scopeStack.push(currentScope);
    }

    if (currentScope.keys.has(key)) {
      errors.push(`${relPath}:${lineNo}: duplicate YAML key '${key}' at indent ${indent}`);
    } else {
      currentScope.keys.add(key);
    }

    if (/^[|>][+-]?\d*$/.test(valuePart)) {
      blockScalarBaseIndent = indent;
    }
  }

  return { topKeys, raw };
}

function validateWorkflowSemantics(filePath, parsed, pkgScripts, expectedPkgManager, errors) {
  const relPath = path.relative(rootDir, filePath).replace(/\\/g, '/');
  for (const requiredKey of ['name', 'on', 'permissions', 'jobs']) {
    if (!parsed.topKeys.has(requiredKey)) {
      errors.push(`${relPath}: missing required top-level GitHub workflow key '${requiredKey}'`);
    }
  }

  if (!/^permissions:\s*\r?\n\s+contents:\s*read\b/m.test(parsed.raw)) {
    errors.push(`${relPath}: top-level permissions must set 'contents: read'`);
  }

  // Verify Corepack pnpm version matches root package.json packageManager
  const pnpmRefs = [...parsed.raw.matchAll(/\bpnpm@(\d+\.\d+\.\d+)\b/g)];
  for (const match of pnpmRefs) {
    if (`pnpm@${match[1]}` !== expectedPkgManager) {
      errors.push(
        `${relPath}: workflow references 'pnpm@${match[1]}', expected '${expectedPkgManager}' from root package.json`,
      );
    }
  }

  // Verify pnpm script invocations match root package.json scripts
  const builtinPnpmSubcommands = new Set([
    'install',
    'audit',
    'licenses',
    'store',
    'pack',
    '-r',
    '--filter',
    '--version',
  ]);

  // Extract only `run:` single-line and block-scalar shell bodies to validate pnpm/node commands
  const runLines = [];
  const rawLines = parsed.raw.split(/\r?\n/);
  let runBlockIndent = null;
  for (const line of rawLines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (runBlockIndent !== null) {
      if (trimmed === '' || indent > runBlockIndent) {
        runLines.push(line);
        continue;
      }
      runBlockIndent = null;
    }
    const runMatch = /^run:\s*(.*)$/.exec(trimmed);
    if (runMatch) {
      const rest = runMatch[1].trim();
      if (/^[|>][+-]?\d*$/.test(rest)) {
        runBlockIndent = indent;
      } else if (rest) {
        runLines.push(rest);
      }
    }
  }
  const runCorpus = runLines.join('\n');

  for (const match of runCorpus.matchAll(/\bpnpm\s+(?:run\s+)?([a-zA-Z0-9_:-]+)\b/g)) {
    const cmd = match[1];
    if (builtinPnpmSubcommands.has(cmd)) continue;
    if (!pkgScripts.has(cmd)) {
      errors.push(`${relPath}: 'pnpm ${cmd}' does not match any script in root package.json`);
    }
  }

  // Verify referenced repository script paths exist on disk (excluding dist/* built during workflow)
  for (const match of runCorpus.matchAll(
    /\bnode\s+((?:scripts|\.github\/scripts)\/[A-Za-z0-9_./-]+\.mjs)\b/g,
  )) {
    const scriptRel = match[1];
    if (!fs.existsSync(path.join(rootDir, scriptRel))) {
      errors.push(`${relPath}: referenced script '${scriptRel}' does not exist in repository`);
    }
  }
}

function validateIssueTemplateSemantics(filePath, parsed, errors) {
  const relPath = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const baseName = path.basename(filePath);

  if (baseName === 'config.yml' || baseName === 'config.yaml') {
    if (!parsed.topKeys.has('blank_issues_enabled')) {
      errors.push(`${relPath}: missing 'blank_issues_enabled' in ISSUE_TEMPLATE/config.yml`);
    }
    for (const urlMatch of parsed.raw.matchAll(/^\s*url:\s*(.+)$/gm)) {
      const urlVal = urlMatch[1].trim().replace(/^['"]|['"]$/g, '');
      if (!urlVal.startsWith('https://')) {
        errors.push(`${relPath}: contact_links url must start with 'https://', got '${urlVal}'`);
      }
    }
    return;
  }

  for (const reqKey of ['name', 'description', 'body']) {
    if (!parsed.topKeys.has(reqKey)) {
      errors.push(`${relPath}: missing required GitHub Issue Form key '${reqKey}'`);
    }
  }

  const validFieldTypes = new Set(['markdown', 'textarea', 'input', 'dropdown', 'checkboxes']);
  for (const typeMatch of parsed.raw.matchAll(/^\s*-\s*type:\s*([a-z_]+)\s*$/gm)) {
    if (!validFieldTypes.has(typeMatch[1])) {
      errors.push(`${relPath}: invalid GitHub Issue Form input type '${typeMatch[1]}'`);
    }
  }

  const fieldIds = new Set();
  for (const idMatch of parsed.raw.matchAll(/^\s*id:\s*([A-Za-z0-9_-]+)\s*$/gm)) {
    const fieldId = idMatch[1];
    if (fieldIds.has(fieldId)) {
      errors.push(`${relPath}: duplicate Issue Form field id '${fieldId}'`);
    }
    fieldIds.add(fieldId);
  }
}

function validatePrTemplate(errors) {
  const prTemplatePath = path.join(githubDir, 'PULL_REQUEST_TEMPLATE.md');
  if (!fs.existsSync(prTemplatePath)) {
    errors.push('.github/PULL_REQUEST_TEMPLATE.md: missing file');
    return;
  }
  const content = fs.readFileSync(prTemplatePath, 'utf8');
  const requiredTokens = [
    'G1_EXECUTION_PROOF',
    'G2_FILE_SCOPE',
    'G3_TEST_EXECUTION',
    'G4_REGRESSION',
    'G5_SECURITY_SCAN',
    'G6_INDEPENDENT_REVIEW',
    'G7_ACCEPTANCE_CRITERIA',
    'G8_FINAL_DECISION',
    'test:coverage',
    'any',
    '@ts-ignore',
    'Apache-2.0',
  ];
  for (const token of requiredTokens) {
    if (!content.includes(token)) {
      errors.push(`.github/PULL_REQUEST_TEMPLATE.md: missing required governance token '${token}'`);
    }
  }
}

const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const pkgScripts = new Set(Object.keys(rootPkg.scripts ?? {}));
const expectedPkgManager = String(rootPkg.packageManager ?? 'pnpm@9.15.9');

const yamlFiles = collectYamlFiles(githubDir);
const errors = [];

if (yamlFiles.length === 0) {
  errors.push('No .yml/.yaml files found under .github/');
}

for (const yamlFile of yamlFiles) {
  const parsed = parseAndValidateYamlStructure(yamlFile, errors);
  const rel = path.relative(rootDir, yamlFile).replace(/\\/g, '/');
  if (rel.startsWith('.github/workflows/')) {
    validateWorkflowSemantics(yamlFile, parsed, pkgScripts, expectedPkgManager, errors);
  } else if (rel.startsWith('.github/ISSUE_TEMPLATE/')) {
    validateIssueTemplateSemantics(yamlFile, parsed, errors);
  }
}

validatePrTemplate(errors);

if (errors.length > 0) {
  console.error(`GitHub configuration validation FAILED (${errors.length} error(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `GitHub configuration validation OK (${yamlFiles.length} YAML files + PULL_REQUEST_TEMPLATE.md verified against package.json scripts & Apache-2.0 governance).`,
);
