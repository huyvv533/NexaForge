// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  WorkflowDefinition,
  canonicalJson,
  createNexaError,
  err,
  ok,
  sha256Hex,
  type BuiltinWorkflowTemplateId,
  type NexaError,
  type Result,
  type Sha256Hex,
} from '@nexaforge/contracts';
import { analyzeWorkflowDag } from './dag.js';
import {
  BUILTIN_WORKFLOW_IDS,
  WORKFLOW_TEMPLATE_ALIASES,
  type CanonicalWorkflowId,
  type WorkflowCatalogOptions,
  type WorkflowInspectionReport,
  type WorkflowValidationReport,
} from './types.js';

export const DEFAULT_BUDGET_USD_BY_WORKFLOW: Readonly<Record<CanonicalWorkflowId, number>> = {
  'software-development': 15.0,
  'game-studio': 25.0,
  'game-localization': 12.0,
  'web-development': 18.0,
  'mobile-development': 20.0,
  'ui-ux-design': 12.0,
  'code-review': 8.0,
  'security-audit': 16.0,
  'legacy-migration': 30.0,
  'repository-maintenance': 10.0,
} as const;

export function getDefaultWorkflowsDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, '..', '..', '..', 'workflows');
}

export function computeWorkflowDefinitionChecksum(
  defWithoutChecksum: Omit<WorkflowDefinition, 'checksum'>,
): Sha256Hex {
  return sha256Hex(canonicalJson(defWithoutChecksum));
}

export function validateWorkflowDefinitionObject(
  raw: unknown,
): Result<WorkflowValidationReport, NexaError> {
  const parsed = WorkflowDefinition.safeParse(raw);
  if (!parsed.success) {
    const hasCycleHint = parsed.error.issues.some((i) => i.message.toLowerCase().includes('cycle'));
    return err(
      createNexaError(
        hasCycleHint ? 'E_DAG_CYCLE' : 'E_VALIDATION',
        `Invalid WorkflowDefinition: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        { details: { issues: parsed.error.issues } },
      ),
    );
  }

  const def = parsed.data;
  const { checksum, ...withoutChecksum } = def;
  const expectedChecksum = computeWorkflowDefinitionChecksum(withoutChecksum);
  if (expectedChecksum !== checksum.toLowerCase()) {
    return err(
      createNexaError(
        'E_CHECKSUM_MISMATCH',
        `Workflow '${def.id}' checksum mismatch (expected ${expectedChecksum}, got ${checksum})`,
        {
          details: {
            workflowId: def.id,
            expectedChecksum,
            actualChecksum: checksum,
          },
        },
      ),
    );
  }

  // Parameter name uniqueness check
  const seenParams = new Set<string>();
  for (const param of def.parameters) {
    if (seenParams.has(param.name)) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Workflow '${def.id}' defines duplicate parameter '${param.name}'`,
          { details: { workflowId: def.id, parameter: param.name } },
        ),
      );
    }
    seenParams.add(param.name);
  }

  // Node consistency checks
  for (const node of def.nodes) {
    if (node.key !== node.taskTemplate.key) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Workflow '${def.id}' node key '${node.key}' must match taskTemplate.key '${node.taskTemplate.key}'`,
          { details: { workflowId: def.id, nodeKey: node.key, taskKey: node.taskTemplate.key } },
        ),
      );
    }
    if (node.mode === 'APPROVAL_GATE' && node.taskTemplate.kind !== 'APPROVAL') {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Workflow '${def.id}' APPROVAL_GATE node '${node.key}' must have taskTemplate.kind === 'APPROVAL'`,
          { details: { workflowId: def.id, nodeKey: node.key, kind: node.taskTemplate.kind } },
        ),
      );
    }
    if (node.mode === 'CONDITIONAL' && node.taskTemplate.dependsOn.length === 0) {
      return err(
        createNexaError(
          'E_DAG_INVALID',
          `Workflow '${def.id}' CONDITIONAL node '${node.key}' must declare at least one upstream dependency`,
          { details: { workflowId: def.id, nodeKey: node.key } },
        ),
      );
    }
  }

  const dagRes = analyzeWorkflowDag(
    def.nodes.map((n) => ({
      key: n.key,
      dependsOn: n.taskTemplate.dependsOn,
      writeGlobs: n.taskTemplate.ownership.write,
    })),
  );
  if (!dagRes.ok) {
    return dagRes;
  }

  let edgeCount = 0;
  let reviewGateCount = 0;
  let approvalGateCount = 0;
  let conditionalEdgeCount = 0;

  for (const node of def.nodes) {
    const depCount = new Set(node.taskTemplate.dependsOn).size;
    edgeCount += depCount;
    if (node.mode === 'CONDITIONAL' || node.when !== undefined) {
      conditionalEdgeCount += depCount;
    }
    if (node.taskTemplate.kind === 'REVIEW') {
      reviewGateCount += 1;
    }
    if (node.mode === 'APPROVAL_GATE' || node.taskTemplate.kind === 'APPROVAL') {
      approvalGateCount += 1;
    }
  }

  return ok({
    valid: true,
    definition: def,
    nodeCount: def.nodes.length,
    edgeCount,
    topologicalOrder: dagRes.value.topologicalOrder,
    parallelGroups: dagRes.value.parallelGroups,
    criticalPathByKey: dagRes.value.criticalPathByKey,
    parallelOverlapWarnings: dagRes.value.parallelOverlapWarnings,
    reviewGateCount,
    approvalGateCount,
    conditionalEdgeCount,
  });
}

function extractEmbeddedJsonFromTsOrJs(sourceText: string): Result<unknown, NexaError> {
  // Supports declarative TS/JS workflow files such as `export default { ... } as const;`
  const exportMatch =
    /export\s+default\s+(\{[\s\S]*\})\s*(?:satisfies\s+[A-Za-z0-9_<>]+|as\s+const)?\s*;?\s*$/.exec(
      sourceText.trim(),
    );
  const jsonCandidate = exportMatch?.[1];
  if (!jsonCandidate) {
    return err(
      createNexaError(
        'E_VALIDATION',
        'TypeScript/JavaScript workflow spec must export a declarative default JSON-compatible object literal (or use loadWorkflowModule for dynamic ESM evaluation)',
      ),
    );
  }
  try {
    return ok(JSON.parse(jsonCandidate) as unknown);
  } catch (parseErr: unknown) {
    return err(
      createNexaError('E_VALIDATION', 'Failed to parse declarative TS/JS workflow object literal', {
        details: { parseError: parseErr instanceof Error ? parseErr.message : String(parseErr) },
      }),
    );
  }
}

export class WorkflowCatalog {
  private readonly workflowsDir: string;

  public constructor(options?: WorkflowCatalogOptions) {
    this.workflowsDir = options?.workflowsDir ?? getDefaultWorkflowsDir();
  }

  public getWorkflowsDirectory(): string {
    return this.workflowsDir;
  }

  public loadWorkflowFile(filePath: string): Result<WorkflowDefinition, NexaError> {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return err(
        createNexaError('E_NOT_FOUND', `Workflow file not found: ${filePath}`, {
          details: { filePath },
        }),
      );
    }

    const rawText = fs.readFileSync(filePath, 'utf8');
    const ext = path.extname(filePath).toLowerCase();
    let parsedRaw: unknown;

    if (ext === '.json') {
      try {
        parsedRaw = JSON.parse(rawText) as unknown;
      } catch (parseErr: unknown) {
        return err(
          createNexaError('E_VALIDATION', `Malformed JSON in workflow file '${filePath}'`, {
            details: {
              filePath,
              parseError: parseErr instanceof Error ? parseErr.message : String(parseErr),
            },
          }),
        );
      }
    } else if (ext === '.ts' || ext === '.mts' || ext === '.js' || ext === '.mjs') {
      const extracted = extractEmbeddedJsonFromTsOrJs(rawText);
      if (!extracted.ok) {
        return extracted;
      }
      parsedRaw = extracted.value;
    } else {
      return err(
        createNexaError('E_VALIDATION', `Unsupported workflow file extension '${ext}'`, {
          details: { filePath, extension: ext },
        }),
      );
    }

    const validated = validateWorkflowDefinitionObject(parsedRaw);
    if (!validated.ok) {
      return validated;
    }
    return ok(validated.value.definition);
  }

  public async loadWorkflowModule(filePath: string): Promise<Result<WorkflowDefinition, NexaError>> {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return err(
        createNexaError('E_NOT_FOUND', `Workflow module not found: ${filePath}`, {
          details: { filePath },
        }),
      );
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.json') {
      return this.loadWorkflowFile(filePath);
    }
    try {
      const mod = (await import(pathToFileURL(path.resolve(filePath)).href)) as {
        default?: unknown;
        workflow?: unknown;
      };
      const candidate = mod.default ?? mod.workflow;
      const validated = validateWorkflowDefinitionObject(candidate);
      if (!validated.ok) {
        return validated;
      }
      return ok(validated.value.definition);
    } catch (importErr: unknown) {
      return err(
        createNexaError('E_VALIDATION', `Failed importing workflow module '${filePath}'`, {
          details: {
            filePath,
            error: importErr instanceof Error ? importErr.message : String(importErr),
          },
        }),
      );
    }
  }

  public listWorkflows(): readonly WorkflowDefinition[] {
    if (!fs.existsSync(this.workflowsDir) || !fs.statSync(this.workflowsDir).isDirectory()) {
      return [];
    }

    const definitions: WorkflowDefinition[] = [];
    const seen = new Set<string>();

    // Preserve deterministic canonical order for the 10 mandatory built-in workflows first
    for (const builtinId of BUILTIN_WORKFLOW_IDS) {
      const candidatePath = path.join(this.workflowsDir, `${builtinId}.json`);
      if (fs.existsSync(candidatePath)) {
        const res = this.loadWorkflowFile(candidatePath);
        if (res.ok) {
          definitions.push(res.value);
          seen.add(res.value.id);
        }
      }
    }

    // Append any user-authored workflow definitions in workflowsDir deterministically
    const extraFiles = fs
      .readdirSync(this.workflowsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort();

    for (const fileName of extraFiles) {
      const idGuess = fileName.slice(0, -5);
      if (seen.has(idGuess)) {
        continue;
      }
      const res = this.loadWorkflowFile(path.join(this.workflowsDir, fileName));
      if (res.ok && !seen.has(res.value.id)) {
        definitions.push(res.value);
        seen.add(res.value.id);
      }
    }

    return definitions;
  }

  public getWorkflow(
    idOrAlias: string,
    opts?: { readonly allowAliases?: boolean },
  ): Result<WorkflowDefinition, NexaError> {
    const allowAliases = opts?.allowAliases ?? true;
    const directPath = path.join(this.workflowsDir, `${idOrAlias}.json`);
    if (fs.existsSync(directPath)) {
      return this.loadWorkflowFile(directPath);
    }

    if (allowAliases && Object.prototype.hasOwnProperty.call(WORKFLOW_TEMPLATE_ALIASES, idOrAlias)) {
      const mappedId = WORKFLOW_TEMPLATE_ALIASES[idOrAlias as BuiltinWorkflowTemplateId];
      const aliasPath = path.join(this.workflowsDir, `${mappedId}.json`);
      if (fs.existsSync(aliasPath)) {
        return this.loadWorkflowFile(aliasPath);
      }
    }

    return err(
      createNexaError('E_NOT_FOUND', `Workflow template '${idOrAlias}' not found`, {
        details: { workflowId: idOrAlias },
      }),
    );
  }

  public inspectWorkflow(idOrAlias: string): Result<WorkflowInspectionReport, NexaError> {
    const directExists = fs.existsSync(path.join(this.workflowsDir, `${idOrAlias}.json`));
    const resolvedFromAlias =
      !directExists && Object.prototype.hasOwnProperty.call(WORKFLOW_TEMPLATE_ALIASES, idOrAlias)
        ? idOrAlias
        : null;

    const defRes = this.getWorkflow(idOrAlias, { allowAliases: true });
    if (!defRes.ok) {
      return defRes;
    }

    const valRes = validateWorkflowDefinitionObject(defRes.value);
    if (!valRes.ok) {
      return valRes;
    }

    const defaultBudgetUsd =
      (DEFAULT_BUDGET_USD_BY_WORKFLOW as Readonly<Record<string, number>>)[defRes.value.id] ?? 15.0;

    return ok({
      definition: defRes.value,
      resolvedFromAlias,
      validation: valRes.value,
      defaultBudgetUsd,
    });
  }

  public validateAllBuiltinWorkflows(): Result<readonly WorkflowValidationReport[], NexaError> {
    const reports: WorkflowValidationReport[] = [];
    for (const id of BUILTIN_WORKFLOW_IDS) {
      const filePath = path.join(this.workflowsDir, `${id}.json`);
      const loaded = this.loadWorkflowFile(filePath);
      if (!loaded.ok) {
        return loaded;
      }
      const validated = validateWorkflowDefinitionObject(loaded.value);
      if (!validated.ok) {
        return validated;
      }
      reports.push(validated.value);
    }
    return ok(reports);
  }
}

export function createWorkflowCatalog(options?: WorkflowCatalogOptions): WorkflowCatalog {
  return new WorkflowCatalog(options);
}
