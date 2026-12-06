/**
 * Apache-2.0 — `nexaforge dashboard [--port <port>] [--host 127.0.0.1] [--static-dir <dir>] [--print-url] [--no-open] [--once|--healthcheck] [--json]`
 * (alias: `nexaforge studio`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type CliExitCode,
} from '@nexaforge/contracts';
import { createStudioServer, type StudioServerInfo } from '@nexaforge/core';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { writeCliError, writeJsonStdout, type CliIo } from '../format.js';

/**
 * Resolves the built Forge Studio SPA bundle (`apps/web/dist`) relative to `apps/cli/{src,dist}/commands`
 * when `index.html` exists on disk, without requiring a package dependency on `@nexaforge/web` (Tier 50).
 */
export function resolveDefaultStudioStaticDir(candidateWebDistDir?: string): string | null {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const distDir = candidateWebDistDir
    ? path.resolve(candidateWebDistDir)
    : path.resolve(thisDir, '..', '..', '..', 'web', 'dist');
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (fs.existsSync(indexHtmlPath) && fs.statSync(indexHtmlPath).isFile()) {
    return distDir;
  }
  return null;
}

export interface RunDashboardCommandOptions {
  readonly dir?: string;
  readonly host: string;
  readonly port: number;
  readonly staticDir?: string;
  readonly defaultWebDistDirOverride?: string;
  readonly printUrl: boolean;
  readonly noOpen: boolean;
  readonly onceOrHealthcheck: boolean;
  readonly allowMock: boolean;
  readonly json: boolean;
  readonly signal?: AbortSignal;
  readonly onReady?: (info: StudioServerInfo) => Promise<void> | void;
}

export async function runDashboardCommand(
  opts: RunDashboardCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  if (opts.host !== '127.0.0.1' && opts.host !== 'localhost' && opts.host !== '::1') {
    writeCliError(
      io,
      createNexaError(
        'E_PERMISSION_DENIED',
        `Studio dashboard binds strictly to loopback ('127.0.0.1', 'localhost', or '::1'); refused '${opts.host}'`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.POLICY_DENIED;
  }

  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    writeCliError(
      io,
      createNexaError('E_VALIDATION', '--port must be an integer between 0 and 65535'),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  }

  let resolvedStaticDistDir: string | null;
  if (opts.staticDir !== undefined) {
    const candidate = path.resolve(io.cwd, opts.staticDir);
    const indexCandidate = path.join(candidate, 'index.html');
    if (!fs.existsSync(indexCandidate) || !fs.statSync(indexCandidate).isFile()) {
      writeCliError(
        io,
        createNexaError(
          'E_NOT_FOUND',
          `Static SPA directory '${candidate}' does not contain 'index.html'`,
          { retriable: false, details: { staticDir: candidate } },
        ),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.CONFIG_ENV;
    }
    resolvedStaticDistDir = candidate;
  } else {
    resolvedStaticDistDir = resolveDefaultStudioStaticDir(opts.defaultWebDistDirOverride);
  }

  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    allowMock: opts.allowMock,
    autoInitializeDb: true,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  const orchestrator = ctx.createOrchestratorInstance();
  const server = createStudioServer({
    db: ctx.db,
    repoRoot: ctx.rootRealpath,
    nexaforgeDir: ctx.nexaforgeDir,
    host: opts.host,
    port: opts.port,
    staticDistDir: resolvedStaticDistDir,
    orchestrator,
    adapterRegistry: ctx.adapterRegistry,
    allowMock: ctx.allowMock,
  });

  const started = await server.start();
  if (!started.ok) {
    ctx.close();
    writeCliError(io, started.error, { json: opts.json });
    return mapErrorCodeToCliExit(started.error.code);
  }

  const info = started.value;

  // Self-verifying `--once` / `--healthcheck` mode for deterministic CLI & CI tests
  if (opts.onceOrHealthcheck) {
    try {
      const [overviewRes, indexRes] = await Promise.all([
        fetch(`${info.baseUrl}/api/v1/overview`, {
          headers: {
            Authorization: `Bearer ${info.sessionToken}`,
          },
        }),
        fetch(`${info.baseUrl}/`),
      ]);
      const indexContentType = indexRes.headers.get('content-type') ?? '';
      const healthy =
        overviewRes.ok && indexRes.ok && indexContentType.toLowerCase().includes('text/html');
      const payload = {
        ok: healthy,
        mode: 'HEALTHCHECK_ONCE' as const,
        host: info.host,
        port: info.port,
        baseUrl: info.baseUrl,
        authenticatedUrl: info.authenticatedUrl,
        tokenPath: info.tokenPath,
        staticDistDir: resolvedStaticDistDir,
        isolationTier: ctx.project.isolationTier,
        overviewHttpStatus: overviewRes.status,
        indexHttpStatus: indexRes.status,
        indexContentType,
        checkedAt: nowIso(),
      };
      if (opts.json) {
        writeJsonStdout(io, payload);
      } else if (opts.printUrl) {
        io.stdout(`${info.authenticatedUrl}\n`);
      } else {
        io.stdout(
          `Forge Studio loopback server verified at ${info.authenticatedUrl} (HTTP ${String(overviewRes.status)}, staticDistDir=${resolvedStaticDistDir ?? 'embedded-bootstrap'})\n`,
        );
      }
      return healthy ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
    } finally {
      await server.stop();
      ctx.close();
    }
  }

  if (opts.json) {
    writeJsonStdout(io, {
      ok: true,
      host: info.host,
      port: info.port,
      baseUrl: info.baseUrl,
      authenticatedUrl: info.authenticatedUrl,
      tokenPath: info.tokenPath,
      staticDistDir: resolvedStaticDistDir,
      isolationTier: ctx.project.isolationTier,
      startedAt: info.startedAt,
    });
  } else if (opts.printUrl) {
    io.stdout(`${info.authenticatedUrl}\n`);
  } else {
    io.stdout(
      [
        `Forge Studio running on loopback only (${ctx.project.isolationTier}):`,
        `  Authenticated URL : ${info.authenticatedUrl}`,
        `  API Base URL      : ${info.baseUrl}/api/v1`,
        `  Static SPA Dir    : ${resolvedStaticDistDir ?? '(built-in bootstrap)'}`,
        `  Token File (0600) : ${info.tokenPath}`,
        `Press Ctrl+C to stop cleanly.`,
        '',
      ].join('\n'),
    );
  }

  try {
    if (opts.onReady) {
      await opts.onReady(info);
    }

    // Wait for AbortSignal or SIGINT / SIGTERM and shut down cleanly
    const exitCode = await new Promise<CliExitCode>((resolve) => {
      if (opts.signal?.aborted) {
        resolve(CLI_EXIT_CODES.OK);
        return;
      }
      const cleanupListeners = (): void => {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        opts.signal?.removeEventListener('abort', onSignal);
      };
      const onSignal = (): void => {
        cleanupListeners();
        resolve(CLI_EXIT_CODES.OK);
      };
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      opts.signal?.addEventListener('abort', onSignal, { once: true });
    });

    return exitCode;
  } finally {
    await server.stop();
    ctx.close();
  }
}
