import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));

export default defineConfig({
  root: rootDir,
  resolve: {
    alias: [
      {
        find: /^@nexaforge\/adapter-mock$/,
        replacement: path.resolve(rootDir, 'adapters/mock/src/index.ts'),
      },
      {
        find: /^@nexaforge\/adapter-([a-z0-9-]+)$/,
        replacement: path.resolve(rootDir, 'adapters/$1/src/index.ts'),
      },
      {
        find: /^@nexaforge\/cli$/,
        replacement: path.resolve(rootDir, 'apps/cli/src/index.ts'),
      },
      {
        find: /^@nexaforge\/web$/,
        replacement: path.resolve(rootDir, 'apps/web/src/index.ts'),
      },
      {
        find: /^@nexaforge\/desktop$/,
        replacement: path.resolve(rootDir, 'apps/desktop/src/index.ts'),
      },
      {
        find: /^@nexaforge\/example-([a-z0-9-]+)$/,
        replacement: path.resolve(rootDir, 'examples/$1/src/index.ts'),
      },
      {
        find: /^@nexaforge\/sdk\/conformance$/,
        replacement: path.resolve(rootDir, 'packages/sdk/src/conformance.ts'),
      },
      {
        find: /^@nexaforge\/([a-z0-9-]+)$/,
        replacement: path.resolve(rootDir, 'packages/$1/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: [
      'packages/**/test/**/*.test.ts',
      'packages/**/src/**/*.test.ts',
      'adapters/**/test/**/*.test.ts',
      'adapters/**/src/**/*.test.ts',
      'apps/**/test/**/*.test.{ts,tsx}',
      'apps/**/src/**/*.test.{ts,tsx}',
      'tests/**/*.test.ts',
    ],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    maxWorkers: 4,
    minWorkers: 1,
    allowOnly: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'lcov'],
      include: [
        'packages/*/src/**/*.ts',
        'adapters/*/src/**/*.ts',
        'apps/*/src/**/*.{ts,tsx}',
      ],
      exclude: [
        '**/*.test.ts',
        '**/*.test.tsx',
        '**/*.d.ts',
        'apps/cli/src/bin.ts',
        'apps/desktop/src/bin.ts',
        'apps/web/src/main.tsx',
      ],
    },
  },
});
