#!/usr/bin/env node
/**
 * Enforces strict topological tier acyclicity across all workspace packages
 * per docs/ARCHITECTURE.md §3.2 (`tier(importer) > tier(imported)`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TIERS = new Map([
  ['@nexaforge/contracts', 0],
  ['@nexaforge/security', 10],
  ['@nexaforge/telemetry', 11],
  ['@nexaforge/event-bus', 12],
  ['@nexaforge/database', 13],
  ['@nexaforge/sandbox', 20],
  ['@nexaforge/workspace', 21],
  ['@nexaforge/memory', 22],
  ['@nexaforge/budget', 22],
  ['@nexaforge/benchmark', 22],
  ['@nexaforge/skills', 22],
  ['@nexaforge/workflows', 22],
  ['@nexaforge/registry', 22],
  ['@nexaforge/router', 30],
  ['@nexaforge/verifier', 30],
  ['@nexaforge/scheduler', 30],
  ['@nexaforge/sdk', 40],
  ['@nexaforge/core', 42],
  ['@nexaforge/cli', 50],
  ['@nexaforge/web', 50],
  ['@nexaforge/desktop', 51],
]);

function getTier(pkgName) {
  if (TIERS.has(pkgName)) return TIERS.get(pkgName);
  if (pkgName.startsWith('@nexaforge/adapter-')) return 41;
  if (pkgName.startsWith('@nexaforge/example-')) return 52;
  return undefined;
}

const searchRoots = ['packages', 'adapters', 'apps', 'examples'];
const packageFiles = [];

for (const dir of searchRoots) {
  const fullDir = path.join(rootDir, dir);
  if (!fs.existsSync(fullDir)) continue;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgJson = path.join(fullDir, entry.name, 'package.json');
    if (fs.existsSync(pkgJson)) packageFiles.push(pkgJson);
  }
}

const violations = [];
for (const pkgFile of packageFiles) {
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  if (!String(pkg.name || '').startsWith('@nexaforge/')) {
    // Standalone sample target repos under examples/ (e.g. sample-buggy-repo) are not internal monorepo packages
    continue;
  }
  const importerTier = getTier(pkg.name);
  if (importerTier === undefined) {
    violations.push(`Unknown package in tier table: ${pkg.name} (${pkgFile})`);
    continue;
  }
  const allDeps = { ...pkg.dependencies, ...pkg.peerDependencies };
  for (const dep of Object.keys(allDeps)) {
    if (!dep.startsWith('@nexaforge/')) continue;
    const depTier = getTier(dep);
    if (depTier === undefined) {
      violations.push(`${pkg.name} depends on unknown internal package ${dep}`);
      continue;
    }
    if (importerTier <= depTier) {
      violations.push(
        `Tier violation: ${pkg.name} (tier ${importerTier}) -> ${dep} (tier ${depTier}); requires importerTier > depTier`,
      );
    }
  }
}

if (violations.length > 0) {
  console.error('Dependency graph check FAILED:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`Dependency graph OK (${packageFiles.length} workspace packages checked, 0 cycles/tier violations).`);
