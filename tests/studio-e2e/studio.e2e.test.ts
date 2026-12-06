// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAntigravityAdapter } from '@nexaforge/adapter-antigravity';
import { createClaudeCodeAdapter } from '@nexaforge/adapter-claude-code';
import { createCodexAdapter } from '@nexaforge/adapter-codex';
import { createCursorAdapter } from '@nexaforge/adapter-cursor';
import { createGeminiAdapter } from '@nexaforge/adapter-gemini';
import { MockAgentAdapter, encodeMockScenarioPrompt } from '@nexaforge/adapter-mock';
import { createOllamaAdapter } from '@nexaforge/adapter-ollama';
import { createOpenCodeAdapter } from '@nexaforge/adapter-opencode';
import { TaskSpec, newId, nowIso, ok } from '@nexaforge/contracts';
import {
  createOrchestrator,
  createStudioServer,
  type StudioServer,
  type TaskPromptContext,
} from '@nexaforge/core';
import {
  closeDatabase,
  createRepositories,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import { AdapterRegistry } from '@nexaforge/sdk';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MONOREPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WEB_DIST_DIR = path.join(MONOREPO_ROOT, 'apps', 'web', 'dist');

function resolveHostChromiumExecutable(): string {
  const envOverride = process.env['NEXAFORGE_E2E_CHROME_BIN'];
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }

  const candidates: readonly string[] =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `No Chromium-based browser executable found for Playwright Studio E2E. Checked: ${candidates.join(', ')}`,
  );
}

function initSampleGitRepository(baseDir: string): string {
  const repoDir = path.join(baseDir, 'target-repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'NexaForge Studio E2E']);
  git(['config', 'user.email', 'studio-e2e@nexaforge.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.longpaths', 'true']);

  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.nexaforge/\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'studio-e2e-target',
        version: '0.1.0',
        type: 'module',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'README.md'),
    '# Studio E2E Target Repo\n\nInitial baseline repository for live browser orchestration.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'index.mjs'),
    'export function computeTotalCents(subtotalCents, taxRate) {\n  return Math.round(subtotalCents * (1 + taxRate));\n}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'test', 'index.test.mjs'),
    'import assert from "node:assert/strict";\nimport { computeTotalCents } from "../src/index.mjs";\nassert.equal(computeTotalCents(1000, 0.1), 1100);\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'docs', 'ARCHITECTURE.md'),
    '# Architecture\n\nBaseline pricing module specification.\n',
    'utf8',
  );

  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial baseline repository']);

  return fs.realpathSync.native(repoDir);
}

function buildDeterministicStudioPrompt(ctx: TaskPromptContext): string {
  const writeScopes = ctx.task.spec.ownership.write;
  if (ctx.agent.profile.adapterId !== 'mock') {
    return ctx.task.spec.goal;
  }

  if (writeScopes.some((glob) => glob.startsWith('src/api/') || glob.startsWith('src/server/'))) {
    return encodeMockScenarioPrompt(
      {
        kind: 'write_files',
        files: [
          {
            path: 'src/api/routes.mjs',
            content:
              'export function validateDiscountPayload(input) {\n  return typeof input?.discountPct === "number" && input.discountPct >= 0 && input.discountPct <= 100;\n}\n',
            overwrite: true,
          },
        ],
        stdoutLines: ['Implemented scoped src/api/routes.mjs handler cleanly.'],
        finalMessage: 'Backend API handler completed within src/api/** ownership.',
      },
      ctx.task.spec.goal,
    );
  }

  if (writeScopes.some((glob) => glob.startsWith('src/web/') || glob.startsWith('src/components/'))) {
    return encodeMockScenarioPrompt(
      {
        kind: 'write_files',
        files: [
          {
            path: 'src/web/panel.mjs',
            content:
              'export function formatPriceLabel(cents) {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n',
            overwrite: true,
          },
        ],
        stdoutLines: ['Implemented scoped src/web/panel.mjs view module cleanly.'],
        finalMessage: 'Frontend view module completed within src/web/** ownership.',
      },
      ctx.task.spec.goal,
    );
  }

  if (writeScopes.some((glob) => glob.startsWith('src/'))) {
    return encodeMockScenarioPrompt(
      {
        kind: 'write_files',
        files: [
          {
            path: 'src/discount.mjs',
            content:
              'export function applyDiscountCents(subtotalCents, discountPct) {\n  const clamped = Math.max(0, Math.min(100, discountPct));\n  return Math.max(0, Math.round(subtotalCents * (1 - clamped / 100)));\n}\n',
            overwrite: true,
          },
        ],
        stdoutLines: ['Implemented scoped src/discount.mjs module cleanly.'],
        finalMessage: 'Source implementation completed within src/** ownership.',
      },
      ctx.task.spec.goal,
    );
  }

  if (writeScopes.some((glob) => glob.startsWith('test/web/'))) {
    return encodeMockScenarioPrompt(
      {
        kind: 'write_files',
        files: [
          {
            path: 'test/web/panel.test.mjs',
            content:
              'import assert from "node:assert/strict";\nassert.equal(Math.max(0, 1000 - 100), 900);\n',
            overwrite: true,
          },
        ],
        stdoutLines: ['Authored deterministic integration test suite in test/web/**.'],
        finalMessage: 'Integration test authoring completed.',
      },
      ctx.task.spec.goal,
    );
  }

  if (writeScopes.some((glob) => glob.startsWith('test/'))) {
    return encodeMockScenarioPrompt(
      {
        kind: 'write_files',
        files: [
          {
            path: 'test/discount.regression.test.mjs',
            content:
              'import assert from "node:assert/strict";\nassert.equal(Math.max(0, 1000 - 100), 900);\n',
            overwrite: true,
          },
        ],
        stdoutLines: ['Authored deterministic regression test suite in test/**.'],
        finalMessage: 'Regression test authoring completed.',
      },
      ctx.task.spec.goal,
    );
  }

  if (
    writeScopes.some(
      (glob) => glob.startsWith('docs/') || glob === 'README.md',
    )
  ) {
    return encodeMockScenarioPrompt(
      {
        kind: 'write_files',
        files: [
          {
            path: 'docs/DISCOUNT_SPEC.md',
            content:
              '# Discount Calculation Specification\n\nDiscounts clamp cleanly between 0% and 100% before tax calculation.\n',
            overwrite: true,
          },
        ],
        stdoutLines: ['Synchronized technical documentation under docs/**.'],
        finalMessage: 'Documentation synchronization completed.',
      },
      ctx.task.spec.goal,
    );
  }

  return encodeMockScenarioPrompt(
    {
      kind: 'write_files',
      files: [],
      stdoutLines: [`Completed ${ctx.task.spec.kind} inspection for ${ctx.task.key}.`],
      finalMessage: 'Read-only analysis/review completed.',
    },
    ctx.task.spec.goal,
  );
}

function assertValidPngFile(filePath: string): void {
  expect(fs.existsSync(filePath)).toBe(true);
  const bytes = fs.readFileSync(filePath);
  expect(bytes.byteLength).toBeGreaterThan(4_096);
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  expect(bytes[0]).toBe(0x89);
  expect(bytes[1]).toBe(0x50);
  expect(bytes[2]).toBe(0x4e);
  expect(bytes[3]).toBe(0x47);
}

describe('Wave 4 Forge Studio Live Browser E2E (Playwright + Real StudioServer + SQLite WAL + Git)', () => {
  let tempBase = '';
  let db: NexaDatabase | null = null;
  let studio: StudioServer | null = null;
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-studio-e2e-'));
  });

  afterEach(async () => {
    if (page) {
      await page.close().catch(() => undefined);
      page = null;
    }
    if (context) {
      await context.close().catch(() => undefined);
      context = null;
    }
    if (browser) {
      await browser.close().catch(() => undefined);
      browser = null;
    }
    if (studio) {
      await studio.stop();
      studio = null;
    }
    if (db && db.isOpen()) {
      closeDatabase(db);
    }
    db = null;
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (tempBase && fs.existsSync(tempBase)) {
      try {
        fs.rmSync(tempBase, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
      } catch {
        // Ignore transient Windows Defender directory handle lag on temp cleanup
      }
    }
  });

  it(
    'renders all 14 Forge Studio views, exercises theme/Cmd+K/FTS5/fleet/workflow-run/approval controls, and emits 0 console or page errors',
    async () => {
      expect(fs.existsSync(path.join(WEB_DIST_DIR, 'index.html'))).toBe(true);

      const repoRoot = initSampleGitRepository(tempBase);
      const nexaforgeDir = path.join(repoRoot, '.nexaforge');
      const dbPath = path.join(nexaforgeDir, 'state', 'nexaforge.db');
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });

      db = openDatabase({ dbPath, autoMigrate: true });
      const repos = createRepositories(db);
      const project = repos.projects.upsertProject({
        id: newId('proj'),
        name: 'studio-e2e-target',
        rootRealpath: repoRoot,
        defaultBranch: 'main',
        isolationTier: 'T1_RESTRICTED_ENV',
        nowIso: nowIso(),
      });

      // Register all 8 canonical adapters; isolate external CLI probe PATH so /api/v1/doctor resolves deterministically in <20ms without spawning host Electron/Rust CLIs on every UI refresh
      const isolatedAdapterEnv: Readonly<Record<string, string | undefined>> = {
        PATH: path.dirname(process.execPath),
        PATHEXT: process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD',
        SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows',
      };
      const adapterRegistry = new AdapterRegistry();
      adapterRegistry.register(createCodexAdapter({ env: isolatedAdapterEnv }));
      adapterRegistry.register(createAntigravityAdapter({ env: isolatedAdapterEnv }));
      adapterRegistry.register(createClaudeCodeAdapter({ env: isolatedAdapterEnv }));
      adapterRegistry.register(createGeminiAdapter({ env: isolatedAdapterEnv }));
      adapterRegistry.register(createOpenCodeAdapter({ env: isolatedAdapterEnv }));
      adapterRegistry.register(createCursorAdapter({ env: isolatedAdapterEnv }));
      adapterRegistry.register(
        createOllamaAdapter({ baseUrl: 'http://127.0.0.1:1', discoveryTimeoutMs: 5 }),
      );
      adapterRegistry.register(
        new MockAgentAdapter({
          allowMock: true,
        }),
      );

      const orchestrator = createOrchestrator({
        db,
        repoRoot,
        adapterRegistry,
        allowMock: true,
        isolationTier: project.isolationTier,
        retryBackoffOverrideMs: 10,
        pollIntervalMs: 20,
        promptBuilder: buildDeterministicStudioPrompt,
        independentReviewer: async (req) =>
          ok({
            id: newId('art'),
            taskId: req.task.id,
            attemptId: req.attempt.id,
            authorAgentId: req.authorAgentId,
            reviewerAgentId: req.reviewerAgentId,
            independence: req.independence,
            verdict: 'APPROVE',
            summary: 'Independent cross-provider review verified scoped diff and test gates.',
            findings: [],
            criteriaChecks: req.task.spec.acceptanceCriteria.map((ac) => ({
              criterionId: ac.id,
              passed: true,
              rationale: 'Verified deterministically during Studio E2E run.',
            })),
            createdAt: nowIso(),
          }),
      });

      // Seed all 8 neutral adapter profiles; mark external CLIs uninstalled so deterministic routing selects mock
      const profileRegistry = orchestrator.getProfileRegistry();
      profileRegistry.seedDefaultProfiles({
        includeMock: true,
        installedAdapters: {
          codex: false,
          'claude-code': false,
          antigravity: false,
          gemini: false,
          opencode: false,
          cursor: false,
          ollama: false,
          mock: true,
        },
      });

      const mockAuthor = profileRegistry.listProfiles({
        adapterId: 'mock',
        includeMock: true,
      })[0];
      expect(mockAuthor).toBeDefined();
      profileRegistry.upsertProfile({
        ...mockAuthor!.profile,
        displayName: 'Mock Deterministic Author',
        provider: 'mock-provider-alpha',
        roles: ['AUTHOR', 'ANALYST'],
        enabled: true,
        maxConcurrent: 4,
        costModel: {
          inputUsdPerMTok: 2.0,
          outputUsdPerMTok: 8.0,
          flatUsdPerTask: null,
          provenance: 'ESTIMATED',
        },
        installed: true,
        healthy: true,
        settings: { ...mockAuthor!.profile.settings, allowMock: true },
      });

      // Second independent mock profile on a distinct provider so G6_INDEPENDENT_REVIEW achieves DIFFERENT_PROVIDER -> INDEPENDENTLY_VERIFIED
      profileRegistry.upsertProfile({
        displayName: 'Mock Cross-Provider Reviewer',
        adapterId: 'mock',
        provider: 'mock-provider-beta',
        roles: ['REVIEWER'],
        enabled: true,
        maxConcurrent: 4,
        installed: true,
        healthy: true,
        settings: { allowMock: true },
      });

      // Seed the 4 SHA-256 pinned built-in skills so software-development skill gates pass cleanly
      orchestrator.getSkillRegistry().seedBuiltinSkills();

      studio = createStudioServer({
        db,
        repoRoot,
        nexaforgeDir,
        host: '127.0.0.1',
        port: 0,
        staticDistDir: WEB_DIST_DIR,
        orchestrator,
        adapterRegistry,
        allowMock: true,
      });

      const started = await studio.start();
      expect(started.ok).toBe(true);
      if (!started.ok) {
        throw new Error(`Failed to start StudioServer: ${started.error.message}`);
      }

      const chromeExecutable = resolveHostChromiumExecutable();
      browser = await chromium.launch({
        executablePath: chromeExecutable,
        headless: true,
        args:
          process.platform === 'linux' && process.env['CI'] === 'true'
            ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
            : [],
      });
      context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      page = await context.newPage();

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const serverErrors: string[] = [];
      const apiFailures: string[] = [];

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });
      page.on('response', (res) => {
        if (res.status() >= 500) {
          serverErrors.push(`${String(res.status())} ${res.url()}`);
        }
        if (res.url().includes('/api/') && res.status() >= 400) {
          void res
            .text()
            .then((body) => {
              apiFailures.push(`${String(res.status())} ${res.request().method()} ${res.url()} :: ${body.trim()}`);
            })
            .catch(() => undefined);
        }
      });

      // 1. Bootstrap authenticated Studio session in 1440x900 Light theme
      await page.goto(started.value.authenticatedUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-testid="view-overview"]').waitFor({ state: 'visible' });
      expect(await page.locator('html').getAttribute('data-theme')).toBe('light');

      // 2. Interactive Control: Light <-> Dark theme toggle + localStorage persistence
      await page.locator('[data-testid="theme-toggle"]').click();
      await expect
        .poll(async () => page!.locator('html').getAttribute('data-theme'))
        .toBe('dark');
      const persistedDark = await page.evaluate(
        'window.localStorage.getItem("nexaforge.studio.theme")',
      );
      expect(persistedDark).toBe('dark');

      await page.locator('[data-testid="theme-toggle"]').click();
      await expect
        .poll(async () => page!.locator('html').getAttribute('data-theme'))
        .toBe('light');

      // 3. Interactive Control: Command Palette (Control+k) -> jump to Memory Explorer
      await page.keyboard.press('Control+k');
      const paletteDialog = page.locator('[role="dialog"][aria-label="Forge Studio Command Palette"]');
      await paletteDialog.waitFor({ state: 'visible' });
      const paletteInput = paletteDialog.locator('[aria-label="Command Palette Search"]');
      await paletteInput.fill('Memory Explorer');
      await paletteInput.press('Enter');
      await paletteDialog.waitFor({ state: 'hidden' });
      await page.locator('[data-testid="view-memory"]').waitFor({ state: 'visible' });

      // 4. Interactive Control: Add & FTS5-search a Memory entry in Memory Explorer (#10)
      await page.locator('[data-testid="memory-key-input"]').fill('arch:eight-gate-invariant');
      await page.locator('[data-testid="memory-title-input"]').fill('Deterministic Eight-Gate Invariant');
      await page
        .locator('[data-testid="memory-body-input"]')
        .fill(
          'Every coding agent task must pass G1 through G8 deterministic verification with lexical FTS5 provenance.',
        );
      await page.locator('[data-testid="add-memory-submit"]').click();

      const memoryCard = page.locator('[data-testid="memory-entry-arch:eight-gate-invariant"]');
      await memoryCard.waitFor({ state: 'visible' });
      expect(await memoryCard.textContent()).toContain('Deterministic Eight-Gate Invariant');

      await page.locator('[data-testid="memory-search-input"]').fill('lexical');
      await page.locator('[data-testid="memory-search-submit"]').click();
      await expect
        .poll(async () => (await memoryCard.textContent()) ?? '')
        .toContain('BM25');

      // 5. Interactive Control: Agent Fleet (#3) — verify all 8 adapters & toggle an agent via POST /api/v1/agents
      await page.locator('[data-testid="nav-agents"]').click();
      const agentsView = page.locator('[data-testid="view-agents"]');
      await agentsView.waitFor({ state: 'visible' });
      const agentsText = (await agentsView.textContent()) ?? '';
      for (const adapterId of [
        'codex',
        'antigravity',
        'claude-code',
        'gemini',
        'opencode',
        'cursor',
        'ollama',
        'mock',
      ]) {
        expect(agentsText).toContain(adapterId);
      }

      const ollamaToggle = page.locator('[data-testid="toggle-agent-ollama"]');
      expect(await ollamaToggle.getAttribute('aria-checked')).toBe('true');
      await ollamaToggle.click();
      await expect
        .poll(async () => ollamaToggle.getAttribute('aria-checked'))
        .toBe('false');
      const ollamaRowDisabled = profileRegistry.listProfiles({ adapterId: 'ollama' })[0];
      expect(ollamaRowDisabled?.profile.enabled).toBe(false);

      await ollamaToggle.click();
      await expect
        .poll(async () => ollamaToggle.getAttribute('aria-checked'))
        .toBe('true');

      // 6. Interactive Control: Workflow Builder (#6) — inspect all 10 workflows & launch real software-development run
      await page.locator('[data-testid="nav-workflows"]').click();
      const workflowsView = page.locator('[data-testid="view-workflows"]');
      await workflowsView.waitFor({ state: 'visible' });
      for (const wfId of [
        'software-development',
        'game-studio',
        'game-localization',
        'web-development',
        'mobile-development',
        'ui-ux-design',
        'code-review',
        'security-audit',
        'legacy-migration',
        'repository-maintenance',
      ]) {
        await page.locator(`[data-testid="workflow-item-${wfId}"]`).waitFor({ state: 'visible' });
      }

      await page.locator('[data-testid="workflow-item-software-development"]').click();
      expect((await workflowsView.textContent()) ?? '').toContain(
        'Multi-Agent Software Development Lifecycle',
      );
      await page.locator('[data-testid="workflow-item-web-development"]').click();
      expect((await workflowsView.textContent()) ?? '').toContain(
        'Full-Stack Web Application Delivery',
      );
      const launchBtn = page.locator('[data-testid="launch-workflow-btn"]');
      const runPostPromise = page.waitForResponse(
        (res) => res.url().includes('/api/v1/runs') && res.request().method() === 'POST',
        { timeout: 150_000 },
      );
      await launchBtn.click();
      const runPostRes = await runPostPromise;
      const runPostBodyText = await runPostRes.text();
      expect(
        runPostRes.status(),
        `POST /api/v1/runs failed (${String(runPostRes.status())}): ${runPostBodyText} | apiFailures=${apiFailures.join('; ')}`,
      ).toBeLessThan(300);

      // Wait for POST /api/v1/runs + refreshAllData() to settle cleanly
      await expect
        .poll(
          async () => {
            const text = (await workflowsView.textContent()) ?? '';
            const busy = await launchBtn.isDisabled();
            return text.includes('Run wfr_') && !busy;
          },
          {
            timeout: 30_000,
            interval: 200,
          },
        )
        .toBe(true);

      const launchedWfRow = db.db
        .prepare(`SELECT id FROM workflow_runs ORDER BY started_at DESC LIMIT 1`)
        .get() as { readonly id: string } | undefined;
      expect(launchedWfRow).toBeDefined();
      const launchedWfTasks = repos.tasks.listTasksByRun(launchedWfRow!.id);
      expect(launchedWfTasks).toHaveLength(6);
      expect(
        launchedWfTasks.filter(
          (t) => t.state === 'COMPLETED' && t.verificationLevel === 'INDEPENDENTLY_VERIFIED',
        ).length,
      ).toBeGreaterThanOrEqual(4);

      // Seed a real AWAITING_APPROVAL human signoff gate so we also exercise the live Approve button in Task Board
      const approvalRun = await orchestrator.runWorkflow({
        goal: 'Release deployment signoff gate',
        allowDirtyRepo: true,
        explicitTasks: [
          TaskSpec.parse({
            key: 'release-signoff-gate',
            title: 'Human release signoff gate',
            goal: 'Verify operator approval flow in Forge Studio Task Board',
            kind: 'APPROVAL',
            riskTier: 'HIGH',
            category: 'CODE_REVIEW',
            dependsOn: [],
            ownership: { write: [], read: ['**'] },
            acceptanceCriteria: [
              { id: 'AC-1', type: 'REVIEWER_CHECK', description: 'Operator signoff recorded' },
            ],
            verification: { commands: [], regressionCommands: [] },
          }),
        ],
      });
      expect(approvalRun.ok).toBe(true);
      await page.locator('[aria-label="Refresh Studio Data"]').click();

      // 7. Task Board (#4) — verify COMPLETED + INDEPENDENTLY_VERIFIED tasks & approve release-signoff-gate!
      await page.locator('[data-testid="nav-tasks"]').click();
      const tasksView = page.locator('[data-testid="view-tasks"]');
      await tasksView.waitFor({ state: 'visible' });

      const implementCard = page.locator('[data-testid="task-card-backend-api-handlers"]');
      await implementCard.waitFor({ state: 'visible' });
      expect((await implementCard.textContent()) ?? '').toContain('COMPLETED');
      expect((await implementCard.textContent()) ?? '').toContain('INDEPENDENTLY_VERIFIED');

      const releaseCard = page.locator('[data-testid="task-card-release-signoff-gate"]');
      await releaseCard.waitFor({ state: 'visible' });
      expect((await releaseCard.textContent()) ?? '').toContain('AWAITING_APPROVAL');
      await releaseCard.getByRole('button', { name: 'Approve', exact: true }).click();

      await expect
        .poll(async () => (await releaseCard.textContent()) ?? '', { timeout: 15_000 })
        .toContain('COMPLETED');
      expect((await releaseCard.textContent()) ?? '').toContain('HUMAN_APPROVED');

      // Inspect task detail drawer on backend-api-handlers and close cleanly with Escape
      await implementCard.getByRole('button', { name: 'Inspect', exact: true }).click();
      const detailDrawer = page.locator('[role="dialog"]');
      await detailDrawer.waitFor({ state: 'visible' });
      const drawerText = (await detailDrawer.textContent()) ?? '';
      expect(drawerText).toContain('8-Gate Verification Evidence');
      expect(drawerText).toContain('Execution Proof');
      expect(drawerText).toContain('Final Gate Decision');
      await page.keyboard.press('Escape');
      await detailDrawer.waitFor({ state: 'hidden' });

      // Prepare screenshot output directory (honors NEXAFORGE_E2E_SCREENSHOT_DIR for swarm timeline artifacts)
      const screenshotDir =
        process.env['NEXAFORGE_E2E_SCREENSHOT_DIR'] &&
        process.env['NEXAFORGE_E2E_SCREENSHOT_DIR'].trim().length > 0
          ? process.env['NEXAFORGE_E2E_SCREENSHOT_DIR'].trim()
          : path.join(tempBase, 'screenshots');
      fs.mkdirSync(screenshotDir, { recursive: true });

      // 8. Visit & assert real backend data across ALL remaining 14 mandatory views + capture 1440x900 screenshots!
      // View #1: Overview (Light theme — also launch a full Quick-Run Custom Goal Decomposition to COMPLETED!)
      await page.locator('[data-testid="nav-overview"]').click();
      const overviewView = page.locator('[data-testid="view-overview"]');
      await overviewView.waitFor({ state: 'visible' });
      await overviewView.locator('[aria-label="Quick Run Workflow Template"]').selectOption('');
      await overviewView
        .locator('input[placeholder*="Harden input validation"]')
        .fill('Add bounds validation and regression tests');
      const overviewLaunchBtn = overviewView.locator('button[type="submit"]');
      await overviewLaunchBtn.click();
      await expect
        .poll(
          async () => {
            const runs = db!.db
              .prepare(`SELECT status FROM workflow_runs WHERE status = 'COMPLETED'`)
              .all() as Array<{ readonly status: string }>;
            const stillBusy = await overviewLaunchBtn.isDisabled();
            const text = (await overviewView.textContent()) ?? '';
            return (
              runs.length >= 2 &&
              !stillBusy &&
              text.includes('7 of 8 tasks at L3/L4') &&
              !text.includes('Dispatching')
            );
          },
          { timeout: 45_000, interval: 200 },
        )
        .toBe(true);

      const overviewLightShot = path.join(screenshotDir, 'forge-studio-overview-light.png');
      await page.screenshot({ path: overviewLightShot, fullPage: false });
      assertValidPngFile(overviewLightShot);

      // View #2: Projects
      await page.locator('[data-testid="nav-projects"]').click();
      const projectsView = page.locator('[data-testid="view-projects"]');
      await projectsView.waitFor({ state: 'visible' });
      const projectsText = (await projectsView.textContent()) ?? '';
      expect(projectsText).toContain('target-repo');
      expect(projectsText).toContain('main');
      expect(projectsText).toContain('T1_RESTRICTED_ENV');

      // View #5: Swarm Monitor (switch to Dark theme + capture full-window 1440x900 screenshot!)
      await page.locator('[data-testid="theme-toggle"]').click();
      await expect
        .poll(async () => page!.locator('html').getAttribute('data-theme'))
        .toBe('dark');

      await page.locator('[data-testid="nav-swarm"]').click();
      const swarmView = page.locator('[data-testid="view-swarm"]');
      await swarmView.waitFor({ state: 'visible' });
      await swarmView
        .locator('[aria-label="Select Swarm Workflow Run"]')
        .selectOption(launchedWfRow!.id);
      await expect
        .poll(async () => (await swarmView.textContent()) ?? '')
        .toContain('Execution DAG (6 Tasks');
      const swarmText = (await swarmView.textContent()) ?? '';
      expect(swarmText).toContain('Swarm Orchestration & Topological DAG Monitor');
      expect(swarmText).toContain('Total Score:');

      const swarmDarkShot = path.join(screenshotDir, 'forge-studio-swarm-dark.png');
      await page.screenshot({ path: swarmDarkShot, fullPage: false });
      assertValidPngFile(swarmDarkShot);

      // View #7: Agent Benchmark (UNRATED/INSUFFICIENT_DATA + opt-in DEMO toggle)
      await page.locator('[data-testid="nav-benchmarks"]').click();
      const benchmarksView = page.locator('[data-testid="view-benchmarks"]');
      await benchmarksView.waitFor({ state: 'visible' });
      expect((await benchmarksView.textContent()) ?? '').toContain(
        '13-Category Agent Benchmark Scorecard',
      );
      await page.locator('[data-testid="toggle-benchmark-demo"]').click();
      await expect
        .poll(async () => (await benchmarksView.textContent()) ?? '')
        .toContain('DEMO MODE ACTIVE');

      // View #8: Verification Center (8 Gates + 5 distinct VerificationLevels + screenshot!)
      await page.locator('[data-testid="nav-verification"]').click();
      const verificationView = page.locator('[data-testid="view-verification"]');
      await verificationView.waitFor({ state: 'visible' });
      const verificationText = (await verificationView.textContent()) ?? '';
      expect(verificationText).toContain('AGENT_REPORTED_SUCCESS');
      expect(verificationText).toContain('INDEPENDENTLY_VERIFIED');
      expect(verificationText).toContain('HUMAN_APPROVED');
      expect(verificationText).toContain('ACCEPT');

      const verificationDarkShot = path.join(
        screenshotDir,
        'forge-studio-verification-dark.png',
      );
      await page.screenshot({ path: verificationDarkShot, fullPage: false });
      assertValidPngFile(verificationDarkShot);

      // View #9: Git Workspaces
      await page.locator('[data-testid="nav-workspaces"]').click();
      const workspacesView = page.locator('[data-testid="view-workspaces"]');
      await workspacesView.waitFor({ state: 'visible' });
      const workspacesText = (await workspacesView.textContent()) ?? '';
      expect(workspacesText).toContain('T1_RESTRICTED_ENV');
      expect(workspacesText).toContain('Active File Ownership Locks');

      // View #10: Memory Explorer (verify downstream HandoffPackages generated during DAG run)
      await page.locator('[data-testid="nav-memory"]').click();
      const memoryViewAfterRun = page.locator('[data-testid="view-memory"]');
      await memoryViewAfterRun.waitFor({ state: 'visible' });
      expect((await memoryViewAfterRun.textContent()) ?? '').toContain(
        'Secret-Free HandoffPackage Inspector',
      );

      // View #11: Skills Registry (4 built-in skills + SHA-256 verification action)
      await page.locator('[data-testid="nav-skills"]').click();
      const skillsView = page.locator('[data-testid="view-skills"]');
      await skillsView.waitFor({ state: 'visible' });
      const skillsText = (await skillsView.textContent()) ?? '';
      expect(skillsText).toContain('code-analyzer');
      expect(skillsText).toContain('tdd-bugfix');
      expect(skillsText).toContain('security-scanner');
      expect(skillsText).toContain('doc-synchronizer');
      await skillsView.getByRole('button', { name: 'Verify SHA-256' }).first().click();
      await expect
        .poll(async () => (await skillsView.textContent()) ?? '')
        .toContain('Checksum Verification');

      // View #12: Budget Analytics (4 provenance tiers + save policy via POST /api/v1/budget)
      await page.locator('[data-testid="nav-budget"]').click();
      const budgetView = page.locator('[data-testid="view-budget"]');
      await budgetView.waitFor({ state: 'visible' });
      const budgetText = (await budgetView.textContent()) ?? '';
      expect(budgetText).toContain('MEASURED Spend');
      expect(budgetText).toContain('ESTIMATED Spend');
      expect(budgetText).toContain('USER_CONFIGURED Spend');
      expect(budgetText).toContain('UNKNOWN Cost Entries');
      await budgetView.locator('button[type="submit"]').click();
      await expect
        .poll(async () => (await budgetView.textContent()) ?? '')
        .toContain('Total Accounted:');

      // View #13: Execution Logs (append-only hash-chained events + CHAIN VALID badge)
      await page.locator('[data-testid="nav-logs"]').click();
      const logsView = page.locator('[data-testid="view-logs"]');
      await logsView.waitFor({ state: 'visible' });
      const logsText = (await logsView.textContent()) ?? '';
      expect(logsText).toContain('CHAIN VALID');
      expect(logsText).toContain('VERIFICATION_DECIDED');

      // View #14: Settings & Doctor (/api/v1/doctor live diagnostics + loopback + telemetry OFF)
      await page.locator('[data-testid="nav-settings"]').click();
      const settingsView = page.locator('[data-testid="view-settings"]');
      await settingsView.waitFor({ state: 'visible' });
      const settingsText = (await settingsView.textContent()) ?? '';
      expect(settingsText).toContain('LOOPBACK ONLY');
      expect(settingsText).toContain('OFF (Zero Phone-Home)');
      expect(settingsText).toContain('127.0.0.1');

      // Independent SQLite oracle verification across all launched runs
      const allRunIds = db.db
        .prepare(`SELECT id FROM workflow_runs ORDER BY started_at ASC`)
        .all() as Array<{ readonly id: string }>;
      expect(allRunIds.length).toBeGreaterThanOrEqual(3);
      const allPersistedTasks = allRunIds.flatMap((r) => repos.tasks.listTasksByRun(r.id));
      expect(
        allPersistedTasks.filter((t) => t.verificationLevel === 'INDEPENDENTLY_VERIFIED').length,
      ).toBeGreaterThanOrEqual(5);
      expect(
        allPersistedTasks.filter((t) => t.verificationLevel === 'HUMAN_APPROVED').length,
      ).toBeGreaterThanOrEqual(1);

      // Strict zero-tolerance browser & HTTP 5xx error gates
      expect(serverErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    },
    240_000,
  );
});
