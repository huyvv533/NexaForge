// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  BUILTIN_POLICIES,
  StudioViewId,
  createNexaError,
  err,
  newId,
  nowIso,
  ok,
  type Actor,
  type AdapterId,
  type BenchmarkCategory,
  type DoctorCheckItem,
  type DoctorReport,
  type EventRecord,
  type IsolationTier,
  type MemoryCategory,
  type NexaError,
  type ProjectId,
  type Result,
  type RiskTier,
  type RoutingPolicyName,
  type TaskState,
} from '@nexaforge/contracts';
import {
  EventStore,
  createRepositories,
  type DatabaseRepositories,
  type NexaDatabase,
} from '@nexaforge/database';
import { createEventBus, type EventBus } from '@nexaforge/event-bus';
import { getIsolationMetadata } from '@nexaforge/sandbox';
import { AdapterRegistry } from '@nexaforge/sdk';
import {
  generateSessionToken,
  redactObject,
  resolveExecutable,
  resolveInside,
  validateStudioHeaders,
  verifyBearerToken,
} from '@nexaforge/security';
import { detectWorkspace } from '@nexaforge/workspace';
import type { DecompositionMode } from './decomposer.js';
import { createOrchestrator, type ForgeOrchestrator } from './orchestrator.js';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const SESSION_COOKIE_NAME = 'nexaforge_studio_session';
const DEFAULT_STUDIO_PORT = 7420;
const MAX_JSON_BODY_BYTES = 1_048_576; // 1 MiB

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export interface StudioServerOptions {
  readonly db: NexaDatabase;
  readonly repoRoot: string;
  readonly nexaforgeDir?: string;
  readonly host?: '127.0.0.1' | 'localhost' | '::1';
  readonly port?: number;
  readonly sessionToken?: string;
  readonly staticDistDir?: string | null;
  readonly orchestrator?: ForgeOrchestrator;
  readonly adapterRegistry?: AdapterRegistry;
  readonly eventBus?: EventBus;
  readonly allowMock?: boolean;
  readonly isDemoMode?: boolean;
  readonly heartbeatIntervalMs?: number;
}

export interface StudioServerInfo {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly authenticatedUrl: string;
  readonly tokenPath: string;
  readonly sessionToken: string;
  readonly startedAt: string;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

function applySecurityHeaders(res: ServerResponse, origin?: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Vary', 'Origin');
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  origin?: string,
): void {
  applySecurityHeaders(res, origin);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(`${JSON.stringify(body)}\n`);
}

export function errorCodeToHttpStatus(code: NexaError['code']): number {
  switch (code) {
    case 'E_AUTH_REQUIRED':
      return 401;
    case 'E_ORIGIN_REJECTED':
    case 'E_PERMISSION_DENIED':
    case 'E_SCOPE_VIOLATION':
    case 'E_PATH_ESCAPE':
      return 403;
    case 'E_NOT_FOUND':
      return 404;
    case 'E_VERSION_CONFLICT':
    case 'E_LEASE_CONFLICT':
    case 'E_MERGE_CONFLICT':
    case 'E_WORKSPACE_DIRTY':
      return 409;
    case 'E_BUDGET_EXCEEDED':
    case 'E_QUOTA_EXHAUSTED':
      return 429;
    case 'E_VALIDATION':
    case 'E_DAG_CYCLE':
    case 'E_ILLEGAL_TRANSITION':
      return 400;
    default:
      return 500;
  }
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<Result<Record<string, unknown>, NexaError>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        settled = true;
        req.resume();
        resolve(
          err(
            createNexaError(
              'E_VALIDATION',
              `Request body exceeds maximum ${String(MAX_JSON_BODY_BYTES)} bytes`,
            ),
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', (e: Error) => {
      if (settled) return;
      settled = true;
      resolve(err(createNexaError('E_VALIDATION', `Request stream error: ${e.message}`)));
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve(ok({}));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.length === 0) {
        resolve(ok({}));
        return;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          resolve(err(createNexaError('E_VALIDATION', 'JSON request body must be an object')));
          return;
        }
        resolve(ok(parsed as Record<string, unknown>));
      } catch (e: unknown) {
        resolve(
          err(
            createNexaError(
              'E_VALIDATION',
              `Invalid JSON payload: ${e instanceof Error ? e.message : String(e)}`,
            ),
          ),
        );
      }
    });
  });
}

export class StudioServer {
  private readonly db: NexaDatabase;
  private readonly repos: DatabaseRepositories;
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus;
  private readonly repoRoot: string;
  private readonly nexaforgeDir: string;
  private readonly requestedHost: string;
  private readonly requestedPort: number;
  private readonly sessionToken: string;
  private readonly staticDistDir: string | null;
  private readonly adapterRegistry: AdapterRegistry;
  private readonly orchestrator: ForgeOrchestrator;
  private readonly allowMock: boolean;
  private readonly isDemoMode: boolean;
  private readonly heartbeatIntervalMs: number;

  private server: http.Server | null = null;
  private info: StudioServerInfo | null = null;
  private readonly activeSseClients = new Set<{
    readonly res: ServerResponse;
    readonly unsubscribe: () => void;
    readonly timer: ReturnType<typeof setInterval>;
  }>();
  private readonly backgroundRunPromises = new Set<Promise<unknown>>();

  public constructor(options: StudioServerOptions) {
    this.db = options.db;
    this.repos = createRepositories(options.db);
    this.eventStore = new EventStore(options.db);
    this.repoRoot = path.resolve(options.repoRoot);
    this.nexaforgeDir = options.nexaforgeDir
      ? path.resolve(options.nexaforgeDir)
      : path.join(this.repoRoot, '.nexaforge');
    this.requestedHost = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? DEFAULT_STUDIO_PORT;
    this.sessionToken =
      options.sessionToken && options.sessionToken.length >= 16
        ? options.sessionToken
        : generateSessionToken();
    this.staticDistDir = options.staticDistDir ? path.resolve(options.staticDistDir) : null;
    this.allowMock = options.allowMock ?? false;
    this.isDemoMode = options.isDemoMode ?? false;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;

    this.adapterRegistry = options.adapterRegistry ?? new AdapterRegistry();
    if (options.orchestrator) {
      this.orchestrator = options.orchestrator;
      this.eventBus = options.eventBus ?? options.orchestrator.getEventBus();
    } else {
      const bus = options.eventBus ?? createEventBus();
      this.eventBus = bus;
      this.orchestrator = createOrchestrator({
        db: this.db,
        repoRoot: this.repoRoot,
        adapterRegistry: this.adapterRegistry,
        eventBus: bus,
        allowMock: this.allowMock,
        isDemoMode: this.isDemoMode,
      });
    }
  }

  public getInfo(): StudioServerInfo | null {
    return this.info;
  }

  public getSessionToken(): string {
    return this.sessionToken;
  }

  public getOrchestrator(): ForgeOrchestrator {
    return this.orchestrator;
  }

  public async start(): Promise<Result<StudioServerInfo, NexaError>> {
    if (this.info !== null && this.server !== null) {
      return ok(this.info);
    }

    if (!ALLOWED_LOOPBACK_HOSTS.has(this.requestedHost)) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          `StudioServer refuses to bind non-loopback host '${this.requestedHost}'; only 127.0.0.1, localhost, or ::1 are permitted`,
          { retriable: false, details: { host: this.requestedHost } },
        ),
      );
    }

    if (
      !Number.isInteger(this.requestedPort) ||
      this.requestedPort < 0 ||
      this.requestedPort > 65_535
    ) {
      return err(
        createNexaError('E_VALIDATION', `Invalid TCP port: ${String(this.requestedPort)}`),
      );
    }

    const runtimeDir = path.join(this.nexaforgeDir, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(runtimeDir, 'session.token');
    fs.writeFileSync(tokenPath, this.sessionToken, { encoding: 'utf8', mode: 0o600 });

    const httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    const bindAddress = this.requestedHost === 'localhost' ? '127.0.0.1' : this.requestedHost;
    const listenRes = await new Promise<Result<number, NexaError>>((resolve) => {
      const onError = (e: Error): void => {
        httpServer.removeListener('error', onError);
        resolve(
          err(
            createNexaError('E_INTERNAL', `Failed to start StudioServer: ${e.message}`, {
              details: { host: this.requestedHost, port: this.requestedPort },
            }),
          ),
        );
      };
      httpServer.once('error', onError);
      httpServer.listen(this.requestedPort, bindAddress, () => {
        httpServer.removeListener('error', onError);
        const addr = httpServer.address() as AddressInfo | null;
        resolve(ok(addr ? addr.port : this.requestedPort));
      });
    });

    if (!listenRes.ok) {
      return listenRes;
    }

    const boundPort = listenRes.value;
    const urlHost = this.requestedHost === '::1' ? '[::1]' : this.requestedHost;
    const baseUrl = `http://${urlHost}:${String(boundPort)}`;
    const startedAt = nowIso();

    this.server = httpServer;
    this.info = {
      host: this.requestedHost,
      port: boundPort,
      baseUrl,
      authenticatedUrl: `${baseUrl}/?token=${encodeURIComponent(this.sessionToken)}`,
      tokenPath,
      sessionToken: this.sessionToken,
      startedAt,
    };

    return ok(this.info);
  }

  public async stop(): Promise<void> {
    for (const client of this.activeSseClients) {
      clearInterval(client.timer);
      client.unsubscribe();
      try {
        client.res.end();
      } catch {
        // ignore closed socket
      }
    }
    this.activeSseClients.clear();

    if (this.backgroundRunPromises.size > 0) {
      await Promise.allSettled(this.backgroundRunPromises);
    }

    const srv = this.server;
    this.server = null;
    this.info = null;
    if (!srv) {
      return;
    }

    await new Promise<void>((resolve) => {
      srv.close(() => {
        resolve();
      });
    });
  }

  private authenticateRequest(req: IncomingMessage): Result<void, NexaError> {
    const authHeader = req.headers.authorization;
    if (authHeader !== undefined) {
      return verifyBearerToken(authHeader, this.sessionToken);
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME];
    if (cookieToken !== undefined) {
      return verifyBearerToken(`Bearer ${cookieToken}`, this.sessionToken);
    }
    return err(
      createNexaError(
        'E_AUTH_REQUIRED',
        'Missing Studio Bearer token or authenticated session cookie',
        { retriable: false },
      ),
    );
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const boundPort = this.info?.port ?? DEFAULT_STUDIO_PORT;
    const originHeader = req.headers.origin;

    // 1. Strict DNS-rebinding Host allowlist + Origin CSRF defense on EVERY request
    const headerGuard = validateStudioHeaders(
      {
        host: req.headers.host,
        ...(originHeader !== undefined ? { origin: originHeader } : {}),
      },
      boundPort,
    );
    if (!headerGuard.ok) {
      sendJson(res, 403, { ok: false, error: headerGuard.error });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      applySecurityHeaders(res, originHeader);
      res.statusCode = 204;
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${String(boundPort)}`);
    const pathname = parsedUrl.pathname;

    // 2. Non-API browser bootstrap & static SPA routes
    if (!pathname.startsWith('/api/')) {
      this.handleStaticOrBootstrap(req, res, parsedUrl, originHeader);
      return;
    }

    // 3. Dedicated session-cookie exchange endpoint: POST /api/v1/auth/session
    if (method === 'POST' && pathname === '/api/v1/auth/session') {
      await this.handleAuthSessionExchange(req, res, originHeader);
      return;
    }

    // 4. All /api/v1/* endpoints require valid CSPRNG Bearer token or HttpOnly session cookie
    const authRes = this.authenticateRequest(req);
    if (!authRes.ok) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="NexaForge Studio"');
      sendJson(res, 401, { ok: false, error: authRes.error }, originHeader);
      return;
    }

    try {
      await this.routeApiV1(method, pathname, parsedUrl.searchParams, req, res, originHeader);
    } catch (e: unknown) {
      sendJson(
        res,
        500,
        {
          ok: false,
          error: createNexaError(
            'E_INTERNAL',
            e instanceof Error ? e.message : 'Unexpected Studio API error',
          ),
        },
        originHeader,
      );
    }
  }

  private async handleAuthSessionExchange(
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    let candidateHeader = req.headers.authorization;
    if (!candidateHeader) {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      if (typeof bodyRes.value['token'] === 'string') {
        candidateHeader = `Bearer ${bodyRes.value['token']}`;
      }
    }

    const verify = verifyBearerToken(candidateHeader, this.sessionToken);
    if (!verify.ok) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="NexaForge Studio"');
      sendJson(res, 401, { ok: false, error: verify.error }, origin);
      return;
    }

    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${this.sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
    );
    sendJson(res, 200, { ok: true, authenticated: true }, origin);
  }

  private handleStaticOrBootstrap(
    _req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL,
    origin?: string,
  ): void {
    const queryToken = parsedUrl.searchParams.get('token');
    if (queryToken !== null) {
      const check = verifyBearerToken(`Bearer ${queryToken}`, this.sessionToken);
      if (!check.ok) {
        sendJson(res, 401, { ok: false, error: check.error }, origin);
        return;
      }
      parsedUrl.searchParams.delete('token');
      const cleanRedirect =
        parsedUrl.pathname + (parsedUrl.search ? parsedUrl.search : '');
      applySecurityHeaders(res, origin);
      res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE_NAME}=${this.sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
      );
      res.statusCode = 302;
      res.setHeader('Location', cleanRedirect || '/');
      res.end();
      return;
    }

    if (this.staticDistDir !== null && fs.existsSync(this.staticDistDir)) {
      const relReq = parsedUrl.pathname.replace(/^\/+/, '') || 'index.html';
      const resolved = resolveInside(this.staticDistDir, relReq);
      if (!resolved.ok) {
        sendJson(res, 403, { ok: false, error: resolved.error }, origin);
        return;
      }

      let targetFile = resolved.value;
      if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        // SPA client-side route fallback to index.html
        const indexRes = resolveInside(this.staticDistDir, 'index.html');
        if (!indexRes.ok || !fs.existsSync(indexRes.value)) {
          sendJson(
            res,
            404,
            { ok: false, error: createNexaError('E_NOT_FOUND', 'Studio asset not found') },
            origin,
          );
          return;
        }
        targetFile = indexRes.value;
      }

      const ext = path.extname(targetFile).toLowerCase();
      const mime = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
      applySecurityHeaders(res, origin);
      res.setHeader('Content-Type', mime);
      res.statusCode = 200;
      res.end(fs.readFileSync(targetFile));
      return;
    }

    applySecurityHeaders(res, origin);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.statusCode = 200;
    res.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NexaForge Studio Control Plane</title></head>` +
        `<body><h1>NexaForge Studio API Online</h1><p>Loopback API active on ${this.info!.baseUrl}.</p></body></html>\n`,
    );
  }

  private async routeApiV1(
    method: string,
    pathname: string,
    query: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/v1/health') {
      const head = this.eventStore.getHead();
      sendJson(
        res,
        200,
        {
          ok: true,
          status: 'ok',
          host: this.info!.host,
          port: this.info!.port,
          startedAt: this.info!.startedAt,
          views: StudioViewId.options,
          eventChainHead: head,
        },
        origin,
      );
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/overview') {
      sendJson(res, 200, { ok: true, data: this.buildOverviewPayload() }, origin);
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/projects') {
      const projects = this.repos.projects.listProjects();
      sendJson(res, 200, { ok: true, data: projects }, origin);
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/agents') {
      const includeMock = this.allowMock || query.get('includeMock') === 'true';
      const profiles = this.orchestrator
        .getProfileRegistry()
        .listProfiles({ includeMock });
      sendJson(
        res,
        200,
        {
          ok: true,
          data: {
            profiles,
            builtinPolicies: BUILTIN_POLICIES,
          },
        },
        origin,
      );
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/agents') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const action = typeof bodyRes.value['action'] === 'string' ? bodyRes.value['action'] : null;
      if (action === 'seed') {
        const includeMock =
          typeof bodyRes.value['includeMock'] === 'boolean'
            ? bodyRes.value['includeMock']
            : this.allowMock;
        const seeded = this.orchestrator
          .getProfileRegistry()
          .seedDefaultProfiles({ includeMock });
        sendJson(res, 200, { ok: true, data: { profiles: seeded } }, origin);
        return;
      }
      const agentId = typeof bodyRes.value['agentId'] === 'string' ? bodyRes.value['agentId'] : '';
      if (agentId.length === 0 || typeof bodyRes.value['enabled'] !== 'boolean') {
        sendJson(
          res,
          400,
          {
            ok: false,
            error: createNexaError(
              'E_VALIDATION',
              'POST /api/v1/agents requires { agentId: string, enabled: boolean } or { action: "seed" }',
            ),
          },
          origin,
        );
        return;
      }
      const updated = this.orchestrator
        .getProfileRegistry()
        .setEnabled(agentId, bodyRes.value['enabled']);
      if (!updated.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(updated.error.code),
          { ok: false, error: updated.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: updated.value }, origin);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/agents/check') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const taskId = typeof bodyRes.value['taskId'] === 'string' ? bodyRes.value['taskId'] : null;
      if (taskId !== null) {
        const task = this.repos.tasks.getTaskById(taskId);
        if (!task) {
          sendJson(
            res,
            404,
            { ok: false, error: createNexaError('E_NOT_FOUND', `Task '${taskId}' not found`) },
            origin,
          );
          return;
        }
        const routeExplain = this.orchestrator.getRouter().routeTask({
          taskId: task.id,
          spec: task.spec,
          allowMock: this.allowMock,
          isDemoMode: this.isDemoMode,
          persist: false,
        });
        if (!routeExplain.ok) {
          sendJson(
            res,
            errorCodeToHttpStatus(routeExplain.error.code),
            { ok: false, error: routeExplain.error },
            origin,
          );
          return;
        }
        sendJson(res, 200, { ok: true, data: routeExplain.value.decision }, origin);
        return;
      }

      const probes: Array<{
        readonly adapterId: AdapterId;
        readonly discovery: unknown;
        readonly health: unknown;
      }> = [];
      for (const adapter of this.adapterRegistry.list({ includeMock: this.allowMock })) {
        const [disc, health] = await Promise.all([
          adapter.discover(),
          adapter.getHealthStatus(),
        ]);
        probes.push({
          adapterId: adapter.id,
          discovery: disc.ok ? disc.value : { installed: false, error: disc.error.message },
          health,
        });
      }
      sendJson(res, 200, { ok: true, data: { probes, checkedAt: nowIso() } }, origin);
      return;
    }

    // Runs collection & actions
    if (method === 'GET' && pathname === '/api/v1/runs') {
      const runs = this.listAllRunsPayload(query.get('projectId'));
      sendJson(res, 200, { ok: true, data: runs }, origin);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/runs') {
      await this.handleCreateOrStartRun(req, res, origin);
      return;
    }

    const runActionMatch = /^\/api\/v1\/runs\/([^/]+)(?:\/(cancel|resume|export))?$/.exec(pathname);
    if (runActionMatch) {
      const runId = decodeURIComponent(runActionMatch[1]!);
      const action = runActionMatch[2];
      await this.handleSingleRunRoute(method, runId, action, req, res, origin);
      return;
    }

    // Tasks collection & actions
    if (method === 'GET' && pathname === '/api/v1/tasks') {
      const tasks = this.listTasksPayload(
        query.get('runId'),
        query.get('state') as TaskState | null,
      );
      sendJson(res, 200, { ok: true, data: tasks }, origin);
      return;
    }

    const taskActionMatch =
      /^\/api\/v1\/tasks\/([^/]+)(?:\/(approve|cancel|requeue))?$/.exec(pathname);
    if (taskActionMatch) {
      const taskId = decodeURIComponent(taskActionMatch[1]!);
      const action = taskActionMatch[2];
      await this.handleSingleTaskRoute(method, taskId, action, req, res, origin);
      return;
    }

    // Swarm / DAG graph view
    if (method === 'GET' && pathname === '/api/v1/swarm') {
      sendJson(res, 200, { ok: true, data: this.buildSwarmPayload(query.get('runId')) }, origin);
      return;
    }

    // Workflows catalog & template inspection
    if (method === 'GET' && pathname === '/api/v1/workflows') {
      const catalog = this.orchestrator.getWorkflowCatalog();
      const templates = catalog.listWorkflows();
      sendJson(res, 200, { ok: true, data: templates }, origin);
      return;
    }

    const workflowMatch = /^\/api\/v1\/workflows\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && workflowMatch) {
      const templateId = decodeURIComponent(workflowMatch[1]!);
      const catalog = this.orchestrator.getWorkflowCatalog();
      const defRes = catalog.getWorkflow(templateId);
      if (!defRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(defRes.error.code),
          { ok: false, error: defRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: defRes.value }, origin);
      return;
    }

    // Benchmarks (strict MEASURED / INSUFFICIENT_DATA / UNRATED / DEMO provenance)
    if (method === 'GET' && pathname === '/api/v1/benchmarks') {
      const includeDemo = this.isDemoMode || query.get('includeDemo') === 'true';
      const categoryParam = query.get('category') as BenchmarkCategory | null;
      const agentIdParam = query.get('agentId');
      const bench = this.orchestrator.getBenchmarkEngine();
      const leaderboard = bench.getLeaderboard({
        includeDemo,
        ...(categoryParam ? { category: categoryParam } : {}),
      });
      const runs = bench.listRuns({
        includeDemo,
        ...(categoryParam ? { category: categoryParam } : {}),
        ...(agentIdParam ? { agentId: agentIdParam } : {}),
        limit: 100,
      });
      const casesRes = bench.listCases({ includeDemo });
      const cases = casesRes.ok ? casesRes.value : [];
      sendJson(
        res,
        200,
        { ok: true, data: { includeDemo, leaderboard, runs, cases } },
        origin,
      );
      return;
    }

    // Verifications
    if (method === 'GET' && pathname === '/api/v1/verifications') {
      const runId = query.get('runId');
      const taskId = query.get('taskId');
      sendJson(
        res,
        200,
        { ok: true, data: this.listVerificationsPayload(runId, taskId) },
        origin,
      );
      return;
    }

    const verTaskMatch = /^\/api\/v1\/verifications\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && verTaskMatch) {
      const taskId = decodeURIComponent(verTaskMatch[1]!);
      sendJson(
        res,
        200,
        { ok: true, data: this.listVerificationsPayload(null, taskId) },
        origin,
      );
      return;
    }

    // Workspaces
    if (method === 'GET' && pathname === '/api/v1/workspaces') {
      const wsRes = await detectWorkspace(this.repoRoot);
      const worktrees = this.db.db
        .prepare(`SELECT * FROM worktrees ORDER BY created_at DESC LIMIT 200`)
        .all();
      const locks = this.db.db
        .prepare(`SELECT * FROM ownership_locks ORDER BY acquired_at DESC`)
        .all();
      sendJson(
        res,
        200,
        {
          ok: true,
          data: {
            workspace: wsRes.ok ? wsRes.value : null,
            isolation: getIsolationMetadata('T1_RESTRICTED_ENV'),
            worktrees,
            ownershipLocks: locks,
          },
        },
        origin,
      );
      return;
    }

    // Memory & Handoff Packages
    if (method === 'GET' && pathname === '/api/v1/memory/handoffs') {
      const taskId = query.get('taskId');
      const runId = query.get('runId');
      const rows = taskId
        ? (this.db.db
            .prepare(`SELECT package_json FROM handoff_packages WHERE task_id = ? ORDER BY created_at DESC`)
            .all(taskId) as Array<{ package_json: string }>)
        : runId
          ? (this.db.db
              .prepare(`SELECT package_json FROM handoff_packages WHERE workflow_run_id = ? ORDER BY created_at DESC`)
              .all(runId) as Array<{ package_json: string }>)
          : (this.db.db
              .prepare(`SELECT package_json FROM handoff_packages ORDER BY created_at DESC LIMIT 100`)
              .all() as Array<{ package_json: string }>);
      const handoffs = rows.map(
        (r) => redactObject(JSON.parse(r.package_json) as Record<string, unknown>).value,
      );
      sendJson(res, 200, { ok: true, data: handoffs }, origin);
      return;
    }

    if (pathname === '/api/v1/memory' || pathname.startsWith('/api/v1/memory/')) {
      await this.handleMemoryRoutes(method, pathname, query, req, res, origin);
      return;
    }

    // Skills
    if (pathname === '/api/v1/skills' || pathname === '/api/v1/skills/verify') {
      await this.handleSkillsRoutes(method, pathname, req, res, origin);
      return;
    }

    // Budget
    if (pathname === '/api/v1/budget' || pathname.startsWith('/api/v1/budget/')) {
      await this.handleBudgetRoutes(method, pathname, query, req, res, origin);
      return;
    }

    // Approvals
    if (method === 'GET' && pathname === '/api/v1/approvals') {
      const statusFilter = query.get('status');
      const runIdFilter = query.get('runId');
      const rows = statusFilter
        ? this.db.db
            .prepare(`SELECT * FROM approvals WHERE status = ? ORDER BY requested_at DESC`)
            .all(statusFilter)
        : runIdFilter
          ? this.db.db
              .prepare(`SELECT * FROM approvals WHERE workflow_run_id = ? ORDER BY requested_at DESC`)
              .all(runIdFilter)
          : this.db.db
              .prepare(`SELECT * FROM approvals ORDER BY requested_at DESC LIMIT 200`)
              .all();
      sendJson(res, 200, { ok: true, data: rows }, origin);
      return;
    }

    // Events & SSE Stream
    if (method === 'GET' && pathname === '/api/v1/events/stream') {
      this.handleSseStream(query, req, res, origin);
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/events') {
      const runId = query.get('runId') ?? undefined;
      const taskId = query.get('taskId') ?? undefined;
      const afterSeqRaw = query.get('afterSeq');
      const limitRaw = query.get('limit');
      const afterSeq = afterSeqRaw !== null ? Number(afterSeqRaw) : undefined;
      const limit = limitRaw !== null ? Math.min(1000, Math.max(1, Number(limitRaw))) : 200;

      const events = this.eventStore.listEvents({
        ...(runId !== undefined ? { workflowRunId: runId } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { sinceSeq: afterSeq } : {}),
        limit,
      });
      const chainVerification = this.eventStore.verifyEventChain();
      sendJson(
        res,
        200,
        {
          ok: true,
          data: {
            events,
            head: this.eventStore.getHead(),
            chainValid: chainVerification.valid,
            brokenAtSeq: chainVerification.brokenAtSeq ?? null,
          },
        },
        origin,
      );
      return;
    }

    // Settings & Doctor
    if (method === 'GET' && pathname === '/api/v1/settings') {
      sendJson(
        res,
        200,
        {
          ok: true,
          data: {
            host: this.info!.host,
            port: this.info!.port,
            repoRoot: this.repoRoot,
            nexaforgeDir: this.nexaforgeDir,
            staticDistDir: this.staticDistDir,
            allowMock: this.allowMock,
            isDemoMode: this.isDemoMode,
            isolation: getIsolationMetadata('T1_RESTRICTED_ENV'),
            builtinPolicies: BUILTIN_POLICIES,
          },
        },
        origin,
      );
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/doctor') {
      const report = await this.buildDoctorReport();
      sendJson(res, 200, { ok: true, data: report }, origin);
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: createNexaError('E_NOT_FOUND', `Unknown API route: ${method} ${pathname}`) },
      origin,
    );
  }

  private buildOverviewPayload(): Record<string, unknown> {
    const projects = this.repos.projects.listProjects();
    const runs = this.listAllRunsPayload(null);
    const allTasks = this.listTasksPayload(null, null);

    const taskStateCounts: Record<TaskState, number> = {
      CREATED: 0,
      PLANNED: 0,
      QUEUED: 0,
      ASSIGNED: 0,
      RUNNING: 0,
      BLOCKED: 0,
      RETRYING: 0,
      REVIEWING: 0,
      VERIFYING: 0,
      AWAITING_APPROVAL: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    const verificationCounts: Record<string, number> = {
      NONE: 0,
      AGENT_REPORTED_SUCCESS: 0,
      PROCESS_EXITED_OK: 0,
      TESTS_PASSED: 0,
      INDEPENDENTLY_VERIFIED: 0,
      HUMAN_APPROVED: 0,
    };

    for (const t of allTasks) {
      taskStateCounts[t.state] += 1;
      const lvl = t.verificationLevel ?? 'NONE';
      verificationCounts[lvl] = (verificationCounts[lvl] ?? 0) + 1;
    }

    const activeLeasesCount = (
      this.db.db.prepare(`SELECT COUNT(*) AS cnt FROM leases`).get() as { cnt: number }
    ).cnt;
    const pendingApprovalsCount = (
      this.db.db
        .prepare(`SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'PENDING'`)
        .get() as { cnt: number }
    ).cnt;
    const memoryCount = (
      this.db.db
        .prepare(`SELECT COUNT(*) AS cnt FROM memory_entries WHERE deleted_at IS NULL`)
        .get() as { cnt: number }
    ).cnt;

    const agents = this.orchestrator
      .getProfileRegistry()
      .listProfiles({ includeMock: this.allowMock });
    const chain = this.eventStore.verifyEventChain();

    const defaultProj = projects[0];
    const budgetMgr = this.orchestrator.getBudgetManager();
    const budgetRes =
      defaultProj
        ? budgetMgr.getBudgetSummary({
            projectId: defaultProj.id as ProjectId,
            scope: 'PROJECT',
            targetId: defaultProj.id,
          })
        : null;
    const budgetSummary = budgetRes && budgetRes.ok ? budgetRes.value : null;

    return {
      projectCount: projects.length,
      runCount: runs.length,
      recentRuns: runs.slice(0, 10),
      taskCount: allTasks.length,
      taskStateCounts,
      verificationCounts,
      activeLeasesCount,
      pendingApprovalsCount,
      memoryEntryCount: memoryCount,
      agentCount: agents.length,
      healthyAgentCount: agents.filter((a) => a.healthy && a.installed && a.profile.enabled).length,
      budgetSummary,
      eventChain: {
        head: this.eventStore.getHead(),
        valid: chain.valid,
        brokenAtSeq: chain.brokenAtSeq ?? null,
      },
      views: StudioViewId.options,
    };
  }

  private listAllRunsPayload(projectIdFilter: string | null): Array<Record<string, unknown>> {
    const rawRuns = projectIdFilter
      ? (this.db.db
          .prepare(`SELECT * FROM workflow_runs WHERE project_id = ? ORDER BY started_at DESC`)
          .all(projectIdFilter) as Array<Record<string, unknown>>)
      : (this.db.db
          .prepare(`SELECT * FROM workflow_runs ORDER BY started_at DESC LIMIT 100`)
          .all() as Array<Record<string, unknown>>);

    return rawRuns.map((r) => {
      const id = String(r['id']);
      const tasks = this.repos.tasks.listTasksByRun(id);
      return {
        id,
        projectId: r['project_id'],
        workflowId: r['workflow_id'],
        goal: r['goal'],
        status: r['status'],
        isolationTier: r['isolation_tier'],
        baseBranch: r['base_branch'],
        baseCommitSha: r['base_commit_sha'],
        integrationBranch: r['integration_branch'],
        landedCommitSha: r['landed_commit_sha'],
        startedAt: new Date(Number(r['started_at'])).toISOString(),
        endedAt: r['ended_at'] !== null ? new Date(Number(r['ended_at'])).toISOString() : null,
        taskTotal: tasks.length,
        completedCount: tasks.filter((t) => t.state === 'COMPLETED').length,
      };
    });
  }

  private listTasksPayload(runId: string | null, state: TaskState | null) {
    if (runId !== null) {
      const list = this.repos.tasks.listTasksByRun(runId);
      return state !== null ? list.filter((t) => t.state === state) : list;
    }
    const ids = state
      ? (this.db.db
          .prepare(`SELECT id FROM tasks WHERE state = ? ORDER BY created_at DESC LIMIT 300`)
          .all(state) as Array<{ id: string }>)
      : (this.db.db
          .prepare(`SELECT id FROM tasks ORDER BY created_at DESC LIMIT 300`)
          .all() as Array<{ id: string }>);
    return ids
      .map((row) => this.repos.tasks.getTaskById(row.id))
      .filter((t): t is NonNullable<typeof t> => t !== null);
  }

  private async handleCreateOrStartRun(
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    const bodyRes = await readJsonBody(req);
    if (!bodyRes.ok) {
      sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
      return;
    }
    const body = bodyRes.value;
    const mode = body['mode'] === 'plan' ? 'plan' : 'run';
    const asyncDispatch = body['async'] === true;
    const templateId = typeof body['templateId'] === 'string' ? body['templateId'] : null;
    const allowDirtyRepo = body['allowDirtyRepo'] === true;

    if (templateId !== null) {
      const rawParams = body['params'];
      const params: Record<string, string> = {};
      if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
        for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
          if (typeof v === 'string') params[k] = v;
        }
      }
      const planned = await this.orchestrator.planWorkflowTemplate({
        templateId,
        params,
        allowDirtyRepo,
        ...(typeof body['goal'] === 'string' ? { goalOverride: body['goal'] } : {}),
      });
      if (!planned.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(planned.error.code),
          { ok: false, error: planned.error },
          origin,
        );
        return;
      }
      if (mode === 'plan') {
        sendJson(res, 201, { ok: true, data: planned.value }, origin);
        return;
      }
      if (asyncDispatch) {
        const bg = this.orchestrator
          .executeWorkflowRun(planned.value.workflowRunId)
          .finally(() => {
            this.backgroundRunPromises.delete(bg);
          });
        this.backgroundRunPromises.add(bg);
        sendJson(
          res,
          202,
          { ok: true, data: { workflowRunId: planned.value.workflowRunId, status: 'RUNNING' } },
          origin,
        );
        return;
      }
      const execRes = await this.orchestrator.executeWorkflowRun(planned.value.workflowRunId);
      if (!execRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(execRes.error.code),
          { ok: false, error: execRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: execRes.value }, origin);
      return;
    }

    const goal = typeof body['goal'] === 'string' ? body['goal'] : '';
    const decompMode = (
      typeof body['decompositionMode'] === 'string' ? body['decompositionMode'] : undefined
    ) as DecompositionMode | undefined;
    const riskTier = (
      typeof body['riskTier'] === 'string' ? body['riskTier'] : undefined
    ) as RiskTier | undefined;
    const routingPolicy = (
      typeof body['routingPolicy'] === 'string' ? body['routingPolicy'] : undefined
    ) as RoutingPolicyName | undefined;

    const planRes = await this.orchestrator.planWorkflow({
      goal,
      allowDirtyRepo,
      ...(decompMode ? { mode: decompMode } : {}),
      ...(riskTier ? { riskTier } : {}),
      ...(routingPolicy ? { routingPolicy } : {}),
    });
    if (!planRes.ok) {
      sendJson(
        res,
        errorCodeToHttpStatus(planRes.error.code),
        { ok: false, error: planRes.error },
        origin,
      );
      return;
    }

    if (mode === 'plan') {
      sendJson(res, 201, { ok: true, data: planRes.value }, origin);
      return;
    }

    if (asyncDispatch) {
      const bg = this.orchestrator
        .executeWorkflowRun(planRes.value.workflowRunId)
        .finally(() => {
          this.backgroundRunPromises.delete(bg);
        });
      this.backgroundRunPromises.add(bg);
      sendJson(
        res,
        202,
        { ok: true, data: { workflowRunId: planRes.value.workflowRunId, status: 'RUNNING' } },
        origin,
      );
      return;
    }

    const runRes = await this.orchestrator.executeWorkflowRun(planRes.value.workflowRunId);
    if (!runRes.ok) {
      sendJson(
        res,
        errorCodeToHttpStatus(runRes.error.code),
        { ok: false, error: runRes.error },
        origin,
      );
      return;
    }
    sendJson(res, 200, { ok: true, data: runRes.value }, origin);
  }

  private async handleSingleRunRoute(
    method: string,
    runId: string,
    action: string | undefined,
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    if (method === 'GET' && action === undefined) {
      const run = this.repos.runs.getRunById(runId);
      if (!run) {
        sendJson(
          res,
          404,
          { ok: false, error: createNexaError('E_NOT_FOUND', `Run '${runId}' not found`) },
          origin,
        );
        return;
      }
      const tasks = this.repos.tasks.listTasksByRun(runId);
      const edges = this.repos.dagEdges.listEdgesByRun(runId);
      const checkpoints = this.repos.checkpoints.listCheckpoints(runId);
      const budgetMgr = this.orchestrator.getBudgetManager();
      const budgetRes = budgetMgr.getBudgetSummary({
        projectId: run.projectId as ProjectId,
        scope: 'WORKFLOW_RUN',
        targetId: run.id,
      });
      const budget = budgetRes.ok ? budgetRes.value : null;
      sendJson(res, 200, { ok: true, data: { run, tasks, edges, checkpoints, budget } }, origin);
      return;
    }

    if (method === 'POST' && action === 'cancel') {
      const actor: Actor = { kind: 'HUMAN', userLabel: 'studio-operator', channel: 'studio' };
      const cancelRes = await this.orchestrator.cancelRun(runId, actor);
      if (!cancelRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(cancelRes.error.code),
          { ok: false, error: cancelRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: cancelRes.value }, origin);
      return;
    }

    if (method === 'POST' && action === 'resume') {
      const resumeRes = await this.orchestrator.resumeRun(runId);
      if (!resumeRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(resumeRes.error.code),
          { ok: false, error: resumeRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: resumeRes.value }, origin);
      return;
    }

    if (method === 'POST' && action === 'export') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const exportsRoot = path.join(this.nexaforgeDir, 'exports');
      fs.mkdirSync(exportsRoot, { recursive: true });
      const requestedSubdir =
        typeof bodyRes.value['bundleName'] === 'string' && bodyRes.value['bundleName'].length > 0
          ? bodyRes.value['bundleName']
          : `audit-${runId}`;
      const insideRes = resolveInside(exportsRoot, requestedSubdir);
      if (!insideRes.ok) {
        sendJson(res, 403, { ok: false, error: insideRes.error }, origin);
        return;
      }
      const expRes = this.orchestrator.exportAuditBundle(runId, insideRes.value);
      if (!expRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(expRes.error.code),
          { ok: false, error: expRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: expRes.value }, origin);
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: createNexaError('E_NOT_FOUND', 'Unsupported run endpoint') },
      origin,
    );
  }

  private async handleSingleTaskRoute(
    method: string,
    taskId: string,
    action: string | undefined,
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    if (method === 'GET' && action === undefined) {
      const task = this.repos.tasks.getTaskById(taskId);
      if (!task) {
        sendJson(
          res,
          404,
          { ok: false, error: createNexaError('E_NOT_FOUND', `Task '${taskId}' not found`) },
          origin,
        );
        return;
      }
      const attempts = this.repos.attempts.listAttemptsByTask(taskId);
      const routingRows = this.db.db
        .prepare(
          `SELECT decision_json FROM routing_decisions WHERE task_id = ? ORDER BY decided_at DESC`,
        )
        .all(taskId) as Array<{ decision_json: string }>;
      const routingDecisions = routingRows.map((r) => JSON.parse(r.decision_json) as unknown);
      const verifications = this.listVerificationsPayload(null, taskId);
      const worktrees = this.db.db
        .prepare(`SELECT * FROM worktrees WHERE task_id = ? ORDER BY created_at DESC`)
        .all(taskId);
      const approvals = this.db.db
        .prepare(`SELECT * FROM approvals WHERE task_id = ? ORDER BY requested_at DESC`)
        .all(taskId);
      const events = this.eventStore.listEvents({ taskId, limit: 200 });

      sendJson(
        res,
        200,
        {
          ok: true,
          data: {
            task,
            attempts,
            routingDecisions,
            verifications,
            worktrees,
            approvals,
            events,
          },
        },
        origin,
      );
      return;
    }

    if (method === 'POST' && action === 'approve') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const rawDecision =
        typeof bodyRes.value['decision'] === 'string'
          ? bodyRes.value['decision'].toUpperCase()
          : 'APPROVE';
      if (rawDecision !== 'APPROVE' && rawDecision !== 'REWORK' && rawDecision !== 'DENY') {
        sendJson(
          res,
          400,
          {
            ok: false,
            error: createNexaError(
              'E_VALIDATION',
              `Invalid decision '${rawDecision}'; expected APPROVE, REWORK, or DENY`,
            ),
          },
          origin,
        );
        return;
      }
      const userLabel =
        typeof bodyRes.value['userLabel'] === 'string' && bodyRes.value['userLabel'].length > 0
          ? bodyRes.value['userLabel']
          : 'studio-operator';
      const note = typeof bodyRes.value['note'] === 'string' ? bodyRes.value['note'] : undefined;
      const continueRun = bodyRes.value['continueRun'] !== false;

      const apprRes = await this.orchestrator.approveTask({
        taskId,
        actor: { kind: 'HUMAN', userLabel, channel: 'studio' },
        decision: rawDecision,
        ...(note !== undefined ? { note } : {}),
        continueRun,
      });
      if (!apprRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(apprRes.error.code),
          { ok: false, error: apprRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: apprRes.value }, origin);
      return;
    }

    if (method === 'POST' && action === 'cancel') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const cascade = bodyRes.value['cascade'] !== false;
      const cancelRes = await this.orchestrator.cancelTask(
        taskId,
        { kind: 'HUMAN', userLabel: 'studio-operator', channel: 'studio' },
        cascade,
      );
      if (!cancelRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(cancelRes.error.code),
          { ok: false, error: cancelRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: cancelRes.value }, origin);
      return;
    }

    if (method === 'POST' && action === 'requeue') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const continueRun = bodyRes.value['continueRun'] === true;
      const reqRes = await this.orchestrator.requeueTask({
        taskId,
        actor: { kind: 'HUMAN', userLabel: 'studio-operator', channel: 'studio' },
        continueRun,
      });
      if (!reqRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(reqRes.error.code),
          { ok: false, error: reqRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: reqRes.value }, origin);
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: createNexaError('E_NOT_FOUND', 'Unsupported task endpoint') },
      origin,
    );
  }

  private buildSwarmPayload(runIdParam: string | null): Record<string, unknown> {
    let targetRunId = runIdParam;
    if (targetRunId === null) {
      const latest = this.db.db
        .prepare(`SELECT id FROM workflow_runs ORDER BY started_at DESC LIMIT 1`)
        .get() as { id: string } | undefined;
      targetRunId = latest?.id ?? null;
    }
    if (targetRunId === null) {
      return {
        run: null,
        nodes: [],
        edges: [],
        activeLeases: [],
        ownershipLocks: [],
        routingDecisions: [],
      };
    }

    const run = this.repos.runs.getRunById(targetRunId);
    const nodes = this.repos.tasks.listTasksByRun(targetRunId);
    const edges = this.repos.dagEdges.listEdgesByRun(targetRunId);
    const activeLeases = this.db.db
      .prepare(
        `SELECT l.* FROM leases l JOIN tasks t ON t.id = l.task_id WHERE t.workflow_run_id = ?`,
      )
      .all(targetRunId);
    const ownershipLocks = this.repos.ownershipLocks.listActiveLocksByRun(targetRunId);
    const routingRows = this.db.db
      .prepare(
        `SELECT rd.decision_json FROM routing_decisions rd JOIN tasks t ON t.id = rd.task_id WHERE t.workflow_run_id = ? ORDER BY rd.decided_at DESC`,
      )
      .all(targetRunId) as Array<{ decision_json: string }>;

    return {
      run,
      nodes,
      edges,
      activeLeases,
      ownershipLocks,
      routingDecisions: routingRows.map((r) => JSON.parse(r.decision_json) as unknown),
    };
  }

  private listVerificationsPayload(
    runId: string | null,
    taskId: string | null,
  ): Array<Record<string, unknown>> {
    const rows = taskId
      ? (this.db.db
          .prepare(`SELECT * FROM verifications WHERE task_id = ? ORDER BY decided_at DESC`)
          .all(taskId) as Array<Record<string, unknown>>)
      : runId
        ? (this.db.db
            .prepare(
              `SELECT v.* FROM verifications v JOIN tasks t ON t.id = v.task_id WHERE t.workflow_run_id = ? ORDER BY v.decided_at DESC`,
            )
            .all(runId) as Array<Record<string, unknown>>)
        : (this.db.db
            .prepare(`SELECT * FROM verifications ORDER BY decided_at DESC LIMIT 200`)
            .all() as Array<Record<string, unknown>>);

    return rows.map((v) => ({
      id: v['id'],
      taskId: v['task_id'],
      attemptId: v['attempt_id'],
      gates: JSON.parse(String(v['gates_json'])) as unknown,
      finalDecision: v['final_decision'],
      verificationLevel: v['verification_level'],
      requiredLevel: v['required_level'],
      reworkInstructions: v['rework_instructions'],
      reportSha256: v['report_sha256'],
      decidedAt: new Date(Number(v['decided_at'])).toISOString(),
    }));
  }

  private async handleMemoryRoutes(
    method: string,
    pathname: string,
    query: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    const memMgr = this.orchestrator.getMemoryManager();
    const projects = this.repos.projects.listProjects();
    const defaultProjectId = query.get('projectId') ?? projects[0]?.id ?? null;

    if (method === 'GET' && pathname === '/api/v1/memory') {
      const searchQ = query.get('q');
      const category = query.get('category') as MemoryCategory | null;
      if (defaultProjectId) {
        if (searchQ && searchQ.trim().length > 0) {
          const hits = memMgr.searchMemory({
            projectId: defaultProjectId,
            query: searchQ,
            ...(category ? { categories: [category] } : {}),
            limit: 50,
          });
          if (!hits.ok) {
            sendJson(
              res,
              errorCodeToHttpStatus(hits.error.code),
              { ok: false, error: hits.error },
              origin,
            );
            return;
          }
          sendJson(res, 200, { ok: true, data: hits.value }, origin);
          return;
        }
        const entries = memMgr.queryMemory({
          projectId: defaultProjectId,
          ...(category ? { categories: [category] } : {}),
          limit: 100,
        });
        sendJson(res, 200, { ok: true, data: entries }, origin);
        return;
      }
      sendJson(res, 200, { ok: true, data: [] }, origin);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/memory') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      let projectId =
        typeof bodyRes.value['projectId'] === 'string'
          ? bodyRes.value['projectId']
          : defaultProjectId;
      if (!projectId) {
        const createdProj = this.repos.projects.upsertProject({
          id: newId('proj'),
          name: path.basename(this.repoRoot),
          rootRealpath: this.repoRoot,
          defaultBranch: 'main',
        });
        projectId = createdProj.id;
      }
      const key = typeof bodyRes.value['key'] === 'string' ? bodyRes.value['key'] : '';
      const title = typeof bodyRes.value['title'] === 'string' ? bodyRes.value['title'] : '';
      const bodyText = typeof bodyRes.value['body'] === 'string' ? bodyRes.value['body'] : '';
      const category = (
        typeof bodyRes.value['category'] === 'string'
          ? bodyRes.value['category']
          : 'WORKFLOW_NOTE'
      ) as MemoryCategory;
      const tags = Array.isArray(bodyRes.value['tags'])
        ? bodyRes.value['tags'].filter((x): x is string => typeof x === 'string')
        : [];

      const wrote = memMgr.upsertMemory({
        projectId: projectId as ReturnType<typeof newId<'proj'>>,
        category,
        scope: 'PROJECT',
        key,
        title,
        body: bodyText,
        tags,
        createdBy: { kind: 'HUMAN', userLabel: 'studio-operator', channel: 'studio' },
        trust: 'CONTROL_PLANE',
      });
      if (!wrote.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(wrote.error.code),
          { ok: false, error: wrote.error },
          origin,
        );
        return;
      }
      sendJson(res, 201, { ok: true, data: wrote.value.entry }, origin);
      return;
    }

    const delMatch = /^\/api\/v1\/memory\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && delMatch) {
      const memId = decodeURIComponent(delMatch[1]!);
      const delRes = memMgr.deleteMemory(memId, {
        actor: { kind: 'HUMAN', userLabel: 'studio-operator', channel: 'studio' },
      });
      if (!delRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(delRes.error.code),
          { ok: false, error: delRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: delRes.value }, origin);
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: createNexaError('E_NOT_FOUND', 'Unsupported memory route') },
      origin,
    );
  }

  private async handleSkillsRoutes(
    method: string,
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    const skillReg = this.orchestrator.getSkillRegistry();
    if (method === 'GET' && pathname === '/api/v1/skills') {
      const skills = skillReg.listSkills();
      sendJson(res, 200, { ok: true, data: skills }, origin);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/skills') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const action = typeof bodyRes.value['action'] === 'string' ? bodyRes.value['action'] : null;
      if (action === 'seed') {
        const seedRes = skillReg.seedBuiltinSkills();
        if (!seedRes.ok) {
          sendJson(
            res,
            errorCodeToHttpStatus(seedRes.error.code),
            { ok: false, error: seedRes.error },
            origin,
          );
          return;
        }
        sendJson(res, 200, { ok: true, data: seedRes.value }, origin);
        return;
      }
      const skillId = typeof bodyRes.value['skillId'] === 'string' ? bodyRes.value['skillId'] : '';
      if (skillId.length === 0) {
        sendJson(
          res,
          400,
          { ok: false, error: createNexaError('E_VALIDATION', 'skillId is required') },
          origin,
        );
        return;
      }
      if (action === 'verify') {
        const verRes = skillReg.verifySkill(skillId);
        if (!verRes.ok) {
          sendJson(
            res,
            errorCodeToHttpStatus(verRes.error.code),
            { ok: false, error: verRes.error },
            origin,
          );
          return;
        }
        sendJson(res, 200, { ok: true, data: verRes.value }, origin);
        return;
      }
      if (action === 'approve') {
        const apprRes = skillReg.approveSkill(skillId);
        if (!apprRes.ok) {
          sendJson(
            res,
            errorCodeToHttpStatus(apprRes.error.code),
            { ok: false, error: apprRes.error },
            origin,
          );
          return;
        }
        sendJson(res, 200, { ok: true, data: apprRes.value }, origin);
        return;
      }
      const nextEnabled =
        typeof bodyRes.value['enabled'] === 'boolean'
          ? bodyRes.value['enabled']
          : action === 'enable';
      const toggleRes = skillReg.setSkillEnabled(skillId, nextEnabled);
      if (!toggleRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(toggleRes.error.code),
          { ok: false, error: toggleRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: toggleRes.value }, origin);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/skills/verify') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      const skillId = typeof bodyRes.value['skillId'] === 'string' ? bodyRes.value['skillId'] : '';
      if (skillId.length === 0) {
        sendJson(
          res,
          400,
          { ok: false, error: createNexaError('E_VALIDATION', 'skillId is required') },
          origin,
        );
        return;
      }
      const verRes = skillReg.verifySkill(skillId);
      if (!verRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(verRes.error.code),
          { ok: false, error: verRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: verRes.value }, origin);
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: createNexaError('E_NOT_FOUND', 'Unsupported skills route') },
      origin,
    );
  }

  private async handleBudgetRoutes(
    method: string,
    pathname: string,
    query: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): Promise<void> {
    const budgetMgr = this.orchestrator.getBudgetManager();
    const projects = this.repos.projects.listProjects();
    let projectId = query.get('projectId') ?? projects[0]?.id ?? null;

    if (method === 'GET' && pathname === '/api/v1/budget') {
      if (!projectId) {
        sendJson(
          res,
          200,
          {
            ok: true,
            data: {
              summary: null,
              note: 'No project configured yet',
            },
          },
          origin,
        );
        return;
      }
      const scope = (query.get('scope') ?? 'PROJECT') as
        | 'PROJECT'
        | 'WORKFLOW_RUN'
        | 'TASK'
        | 'AGENT';
      const targetId = query.get('targetId') ?? projectId;
      const summaryRes = budgetMgr.getBudgetSummary({
        projectId: projectId as ProjectId,
        scope,
        targetId,
      });
      if (!summaryRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(summaryRes.error.code),
          { ok: false, error: summaryRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: { summary: summaryRes.value } }, origin);
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/budget/ledger') {
      const runId = query.get('runId') ?? undefined;
      const entries = budgetMgr.listLedgerEntries({
        ...(projectId ? { projectId } : {}),
        ...(runId ? { workflowRunId: runId } : {}),
      });
      sendJson(res, 200, { ok: true, data: entries }, origin);
      return;
    }

    if (
      method === 'POST' &&
      (pathname === '/api/v1/budget' || pathname === '/api/v1/budget/policy')
    ) {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, 400, { ok: false, error: bodyRes.error }, origin);
        return;
      }
      if (typeof bodyRes.value['projectId'] === 'string') {
        projectId = bodyRes.value['projectId'];
      }
      if (!projectId) {
        const createdProj = this.repos.projects.upsertProject({
          id: newId('proj'),
          name: path.basename(this.repoRoot),
          rootRealpath: this.repoRoot,
          defaultBranch: 'main',
        });
        projectId = createdProj.id;
      }
      const scope = (
        typeof bodyRes.value['scope'] === 'string' ? bodyRes.value['scope'] : 'PROJECT'
      ) as 'PROJECT' | 'WORKFLOW_RUN' | 'TASK' | 'AGENT';
      const targetId =
        typeof bodyRes.value['targetId'] === 'string' ? bodyRes.value['targetId'] : projectId;
      const hardCapUsd =
        typeof bodyRes.value['hardCapUsd'] === 'number'
          ? bodyRes.value['hardCapUsd']
          : typeof bodyRes.value['maxBudgetUsd'] === 'number'
            ? bodyRes.value['maxBudgetUsd']
            : null;
      const hardCapTokens =
        typeof bodyRes.value['hardCapTokens'] === 'number' ? bodyRes.value['hardCapTokens'] : null;
      const softWarnRatio =
        typeof bodyRes.value['softWarnRatio'] === 'number'
          ? bodyRes.value['softWarnRatio']
          : typeof bodyRes.value['warningThresholdRatio'] === 'number'
            ? bodyRes.value['warningThresholdRatio']
            : 0.8;

      const policyRes = budgetMgr.configurePolicy({
        projectId: projectId as ProjectId,
        scope,
        targetId,
        hardCapUsd,
        hardCapTokens,
        softWarnRatio,
      });
      if (!policyRes.ok) {
        sendJson(
          res,
          errorCodeToHttpStatus(policyRes.error.code),
          { ok: false, error: policyRes.error },
          origin,
        );
        return;
      }
      sendJson(res, 200, { ok: true, data: policyRes.value }, origin);
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: createNexaError('E_NOT_FOUND', 'Unsupported budget route') },
      origin,
    );
  }

  private handleSseStream(
    query: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
    origin?: string,
  ): void {
    applySecurityHeaders(res, origin);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const runIdFilter = query.get('runId');
    const afterSeqParam = query.get('afterSeq');
    res.write(`: connected at ${nowIso()}\n\n`);

    if (afterSeqParam !== null) {
      const afterSeq = Number(afterSeqParam);
      if (Number.isFinite(afterSeq) && afterSeq >= 0) {
        const replay = this.eventStore.listEvents({
          sinceSeq: afterSeq,
          ...(runIdFilter ? { workflowRunId: runIdFilter } : {}),
          limit: 200,
        });
        for (const evt of replay) {
          res.write(`id: ${String(evt.seq)}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
        }
      }
    }

    const writeLiveEvent = (evt: EventRecord): void => {
      if (runIdFilter && evt.workflowRunId !== runIdFilter) {
        return;
      }
      res.write(`id: ${String(evt.seq)}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    };

    const unsubscribe = this.eventBus.subscribeAll(writeLiveEvent);
    const timer = setInterval(() => {
      res.write(`: heartbeat ${String(Date.now())}\n\n`);
    }, this.heartbeatIntervalMs);
    timer.unref();

    const entry = { res, unsubscribe, timer };
    this.activeSseClients.add(entry);

    req.on('close', () => {
      clearInterval(timer);
      unsubscribe();
      this.activeSseClients.delete(entry);
    });
  }

  private async buildDoctorReport(): Promise<DoctorReport> {
    const checks: DoctorCheckItem[] = [];
    checks.push({
      id: 'node-runtime',
      label: 'Node.js >= 24 + native node:sqlite',
      status: 'PASS',
      detail: `Running ${process.version} on ${process.platform}`,
    });

    const chainCheck = this.eventStore.verifyEventChain();
    checks.push({
      id: 'sqlite-event-chain',
      label: 'SQLite WAL + SHA-256 Event Chain Integrity',
      status: chainCheck.valid ? 'PASS' : 'FAIL',
      detail: chainCheck.valid
        ? `Chain verified through seq=${String(this.eventStore.getHead().seq)}`
        : `Hash chain broken at seq=${String(chainCheck.brokenAtSeq)}`,
    });

    const ws = await detectWorkspace(this.repoRoot);
    checks.push({
      id: 'git-workspace',
      label: 'Git Repository & Worktree Capability',
      status: ws.ok && ws.value.isGitRepo ? 'PASS' : 'WARN',
      detail:
        ws.ok && ws.value.isGitRepo
          ? `Git repo on branch ${ws.value.currentBranch ?? 'detached'}`
          : 'Workspace is not an initialized Git repository',
    });

    const cargoCheck = resolveExecutable('cargo');
    checks.push({
      id: 'tauri-rust-toolchain',
      label: 'Optional Rust/Cargo Toolchain (Tauri 2 Desktop Build)',
      status: cargoCheck.ok ? 'PASS' : 'OPTIONAL_MISSING',
      detail: cargoCheck.ok
        ? `Found cargo at ${cargoCheck.value.executablePath}`
        : 'cargo not installed on host (Studio Web + Loopback Server work natively per ADR-004)',
    });

    const discoveredAgents: DoctorReport['discoveredAgents'] = [];
    for (const adapter of this.adapterRegistry.list({ includeMock: this.allowMock })) {
      const disc = await adapter.discover();
      discoveredAgents.push({
        adapterId: adapter.id,
        installed: disc.ok ? disc.value.installed : false,
        executablePath: disc.ok ? disc.value.executablePath : null,
        version: disc.ok ? disc.value.toolVersion : null,
        isDemoOrTestOnly: adapter.id === 'mock',
      });
    }

    return {
      ok: checks.every((c) => c.status !== 'FAIL'),
      platform: process.platform,
      nodeVersion: process.version,
      isolationTier: 'T1_RESTRICTED_ENV',
      checks,
      discoveredAgents,
      checkedAt: nowIso(),
    };
  }
}

export function createStudioServer(options: StudioServerOptions): StudioServer {
  return new StudioServer(options);
}
