#!/usr/bin/env node
/**
 * Enforces strict code quality invariants across all workspace packages and tests:
 * - Scans both `.ts` and `.tsx` source/test files
 * - Zero `@ts-ignore` or `@ts-nocheck`
 * - Zero explicit `any` (`: any`, `as any`, `<any>`, `Array<any>`)
 * - Zero `dangerouslySetInnerHTML`
 * - Zero skipped/focused tests (`.skip(`, `.only(`, `xit(`, `xdescribe(`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const roots = ['packages', 'adapters', 'apps', 'examples', 'tests'];

function collectSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'coverage' ||
      entry.name === 'target'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

const files = roots.flatMap((r) => collectSourceFiles(path.join(rootDir, r)));
const issues = [];

const FORBIDDEN_PATTERNS = [
  { name: '@ts-ignore / @ts-nocheck', re: /@ts-(ignore|nocheck)\b/ },
  { name: 'explicit any', re: /(:\s*any\b|\bas\s+any\b|\bArray<\s*any\s*>)/ },
  { name: 'dangerouslySetInnerHTML', re: /\bdangerouslySetInnerHTML\b/ },
  {
    name: 'skipped/focused test (.skip/.only/xit/xdescribe)',
    re: /\b(it|test|describe)\.(skip|only)\s*\(|\b(xit|xdescribe)\s*\(/,
  },
];

for (const file of files) {
  const rel = path.relative(rootDir, file).replace(/\\/g, '/');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) {
      if (/@ts-(ignore|nocheck)\b/.test(line)) {
        issues.push(`${rel}:${idx + 1}: forbidden @ts-ignore/@ts-nocheck`);
      }
      return;
    }
    const codeWithoutStrings = line
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/`(?:\\.|[^`\\])*`/g, '``');

    for (const check of FORBIDDEN_PATTERNS) {
      if (check.re.test(codeWithoutStrings)) {
        issues.push(`${rel}:${idx + 1}: forbidden ${check.name} -> ${trimmed.slice(0, 120)}`);
      }
    }
  });
}

if (issues.length > 0) {
  console.error(`Code quality check FAILED (${issues.length} issue(s)):`);
  for (const issue of issues) console.error(`  - ${issue}`);
  process.exit(1);
}

console.log(
  `Code quality check OK (${files.length} .ts/.tsx files scanned: zero any, zero @ts-ignore, zero dangerouslySetInnerHTML, zero .skip/.only).`,
);
