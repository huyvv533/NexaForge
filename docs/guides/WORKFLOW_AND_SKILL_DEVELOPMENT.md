# Workflow & Skill Development Guide

NexaForge lets external developers author **SHA-256 checksum-pinned Skills** (`@nexaforge/skills`) and **multi-agent acyclic DAG Workflows** (`@nexaforge/workflows`) as standalone JSON or TypeScript artifacts—**without modifying `@nexaforge/core`**.

> **Complete Runnable References:**
> - External Skill + Adapter example: [`examples/custom-adapter-plugin`](../../examples/custom-adapter-plugin/src/index.ts)
> - External Multi-Agent Workflow example: [`examples/custom-workflow-plugin`](../../examples/custom-workflow-plugin/src/index.ts)
> - Built-in Skills & Workflows: [`skills/`](../../skills) and [`workflows/`](../../workflows)

---

## Part 1: Authoring Checksum-Pinned Skills (`@nexaforge/skills`)

### 1.1 How NexaForge Skills Prevent Tampering & Prompt Injection

Unlike unverified markdown prompt snippets, every NexaForge Skill bundle is cryptographically pinned and permission-scoped (`SC-SKILL`):

1. **11 Mandatory Metadata Fields:** `name`, `version`, `description`, `author`, `license`, `capabilities`, `supportedAgents`, `permissions`, `dependencies`, `entryPoint`, and `integrityChecksum`.
2. **Dual SHA-256 Integrity Pinning:**
   - Every payload file (`PROMPT.md`, rubrics, schemas) is hashed individually in `files[]`, rolled into `integrityChecksum` (bundle digest), and sealed with `manifestSha256` over canonical JSON. Modifying a single character in `PROMPT.md` without regenerating `skill.json` triggers `E_CHECKSUM_MISMATCH`.
3. **Static Security Guards:** `SkillValidator` scans `entryPoint` content and rejects OS-weakening instructions (`SC-OS`) and prompt-injection override patterns (`SC-PI`) with `E_PERMISSION_DENIED`.
4. **Trust Tiers & Default-Deny Permissions:**
   - `BUILTIN` & `LOCAL_VERIFIED`: Approved for execution within task-granted permissions.
   - `EXTERNAL_PINNED`: Requires explicit `--approve-external` / `approveSkill()` confirmation.
   - `UNVERIFIED`: Blocked from execution by default (`Scenario S8`).

### 1.2 Directory Layout of a Skill Package

```text
my-release-auditor-skill/
├── PROMPT.md          # Entrypoint instructions injected as [VERIFIED_SKILL_INSTRUCTIONS]
├── checklist.json     # Optional supporting rubric or structured checklist
└── skill.json         # Generated SHA-256 pinned SkillPackageDocument
```

### 1.3 Generating `skill.json` Programmatically

Use `buildSkillPackageDocument` from `@nexaforge/skills` to hash all payload files in your directory and generate a schema-valid `skill.json`:

```typescript
import fs from 'node:fs';
import path from 'node:path';
import { buildSkillPackageDocument } from '@nexaforge/skills';

const skillDir = path.resolve('./my-release-auditor-skill');
fs.mkdirSync(skillDir, { recursive: true });

fs.writeFileSync(
  path.join(skillDir, 'PROMPT.md'),
  [
    '# Release Auditor Skill',
    '',
    '1. Inspect modified public exports and changelog entries.',
    '2. Keep edits strictly inside the task ownership.write globs.',
    '3. Ensure all verification test commands pass with zero skipped tests.',
  ].join('\n'),
  'utf8',
);

const docResult = buildSkillPackageDocument({
  skillDir,
  name: 'release-auditor',
  version: '1.0.0',
  description: 'Audits public API surface and changelog consistency before release.',
  author: 'Acme Engineering',
  license: 'Apache-2.0',
  trustTier: 'LOCAL_VERIFIED',
  capabilities: ['release-audit', 'changelog-verification'],
  supportedAgents: ['codex', 'antigravity', 'claude-code', 'gemini', 'opencode', 'cursor', 'ollama'],
  permissions: ['fs:read', 'proc:exec'],
  dependencies: [],
  preferredCategories: ['CODE_REVIEW', 'DOCUMENTATION'],
  entryPoint: 'PROMPT.md',
});

if (!docResult.ok) {
  throw new Error(docResult.error.message);
}

fs.writeFileSync(
  path.join(skillDir, 'skill.json'),
  `${JSON.stringify(docResult.value, null, 2)}\n`,
  'utf8',
);
```

### 1.4 Installing, Inspecting & Verifying Skills via CLI

```bash
# Install a local or external skill directory into the project's SQLite registry
node apps/cli/dist/bin.js skills install ./my-release-auditor-skill --approve-external --dir /path/to/repo

# List installed skills and permission scopes
node apps/cli/dist/bin.js skills list --dir /path/to/repo

# Inspect manifest hashes and prompt preview
node apps/cli/dist/bin.js skills inspect release-auditor@1.0.0 --dir /path/to/repo

# Re-verify on-disk SHA-256 file and manifest integrity at any time
node apps/cli/dist/bin.js skills verify release-auditor@1.0.0 --dir /path/to/repo
```

---

## Part 2: Authoring Multi-Agent DAG Workflows (`@nexaforge/workflows`)

### 2.1 Anatomy of a `WorkflowDefinition`

A NexaForge workflow is a deterministic, checksum-sealed directed acyclic graph (`WorkflowDefinition`) composed of `nodes[]`:

- **`parameters[]`:** Typed template variables (`{{goal}}`, `{{releaseTag}}`, etc.) interpolated deterministically at compile time.
- **`nodes[]` (`WorkflowNodeSpec`):**
  - `key`: Unique node slug (`^[a-z0-9][a-z0-9-_]{0,63}$`), matching `taskTemplate.key`.
  - `mode`: `'SEQUENTIAL' | 'PARALLEL_BRANCH' | 'CONDITIONAL' | 'APPROVAL_GATE'`.
  - `taskTemplate` (`TaskSpec`):
    - `kind`: `'ANALYSIS' | 'CODE_CHANGE' | 'TEST_AUTHORING' | 'DOCUMENTATION' | 'REVIEW' | 'APPROVAL'`
    - `dependsOn`: Upstream node keys forming the DAG edges.
    - `ownership`: Explicit `{ read: [...], write: [...] }` globs. **Parallel branches must declare disjoint `write` globs** so concurrent worktrees never collide (`parallelOverlapWarnings` flags overlaps during validation!).
    - `acceptanceCriteria`: Deterministic checks evaluated at Gate 7 (`COMMAND`, `FILE_EXISTS`, `FILE_CONTAINS`, `REVIEWER_CHECK`, `NO_NEW_WARNINGS`).
    - `verification`: Real test and regression `CommandSpec` arrays (`{ bin, args, cwd, env, timeoutMs }`, executed with `shell: false` at Gate 3 and Gate 4) plus `allowSameModelReview`.
    - `permissions`: Explicit capability grant (`'fs:read'`, `'fs:write'`, `'proc:exec'`, `'git:write'`, `'net:outbound'`, `'env:read'`).
    - `skillId` *(optional)*: Pinned skill ID (e.g. `'code-analyzer@1.0.0'` or `'release-auditor@1.0.0'`).
- **`checksum`:** Canonical SHA-256 digest computed via `computeWorkflowDefinitionChecksum(withoutChecksum)`.

### 2.2 Building & Signing a Custom Multi-Agent Workflow

Below is a 3-stage fan-out/fan-in workflow (`Analyze -> [Write Docs || Write Tests] -> Independent Review`) using `@nexaforge/contracts` and `@nexaforge/workflows`:

```typescript
import fs from 'node:fs';
import { TaskSpec, WorkflowDefinition } from '@nexaforge/contracts';
import { computeWorkflowDefinitionChecksum } from '@nexaforge/workflows';

const testCmd = {
  bin: 'node',
  args: ['--test'],
  cwd: '.',
  env: {},
  timeoutMs: 60_000,
};

const withoutChecksum: Omit<WorkflowDefinition, 'checksum'> = {
  id: 'custom-feature-verified',
  version: '1.0.0',
  title: 'Parallel Docs + Tests + Cross-Agent Review',
  description: 'Analyzes scope, runs parallel doc and test authoring in isolated worktrees, and gates on independent review.',
  parameters: [
    {
      name: 'goal',
      description: 'Feature or module target',
      required: false,
      defaultValue: 'Document and test the public module API',
    },
  ],
  nodes: [
    {
      key: 'analyze-scope',
      mode: 'SEQUENTIAL',
      taskTemplate: TaskSpec.parse({
        key: 'analyze-scope',
        title: 'Analyze module boundaries',
        goal: 'Analyze public exports and invariants for: {{goal}}',
        kind: 'ANALYSIS',
        priority: 90,
        riskTier: 'LOW',
        category: 'CODE_ANALYSIS',
        dependsOn: [],
        ownership: { write: [], read: ['**'] },
        acceptanceCriteria: [
          { id: 'AC-1', type: 'FILE_EXISTS', description: 'package.json exists', path: 'package.json' },
        ],
        verification: { commands: [testCmd], regressionCommands: [], allowSameModelReview: false },
        permissions: ['fs:read', 'proc:exec'],
        skillId: 'code-analyzer@1.0.0',
      }),
    },
    {
      key: 'update-docs',
      mode: 'PARALLEL_BRANCH',
      taskTemplate: TaskSpec.parse({
        key: 'update-docs',
        title: 'Update module documentation',
        goal: 'Write docs/MODULE_API.md covering: {{goal}}',
        kind: 'DOCUMENTATION',
        priority: 80,
        riskTier: 'LOW',
        category: 'DOCUMENTATION',
        dependsOn: ['analyze-scope'],
        ownership: { write: ['docs/**'], read: ['**'] },
        acceptanceCriteria: [
          { id: 'AC-1', type: 'FILE_EXISTS', description: 'API doc created', path: 'docs/MODULE_API.md' },
        ],
        verification: { commands: [testCmd], regressionCommands: [], allowSameModelReview: false },
        permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
      }),
    },
    {
      key: 'author-tests',
      mode: 'PARALLEL_BRANCH',
      taskTemplate: TaskSpec.parse({
        key: 'author-tests',
        title: 'Author regression tests',
        goal: 'Add test/module-api.test.js covering: {{goal}}',
        kind: 'TEST_AUTHORING',
        priority: 80,
        riskTier: 'LOW',
        category: 'TEST_GENERATION',
        dependsOn: ['analyze-scope'],
        ownership: { write: ['test/**'], read: ['**'] },
        acceptanceCriteria: [
          { id: 'AC-1', type: 'COMMAND', description: 'Node tests pass', command: testCmd, expectExitCode: 0 },
        ],
        verification: { commands: [testCmd], regressionCommands: [], allowSameModelReview: false },
        permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
      }),
    },
    {
      key: 'independent-review',
      mode: 'SEQUENTIAL',
      taskTemplate: TaskSpec.parse({
        key: 'independent-review',
        title: 'Independent cross-agent review',
        goal: 'Audit docs and tests for: {{goal}}',
        kind: 'REVIEW',
        priority: 75,
        riskTier: 'LOW',
        category: 'CODE_REVIEW',
        dependsOn: ['update-docs', 'author-tests'],
        ownership: { write: [], read: ['**'] },
        acceptanceCriteria: [
          { id: 'AC-1', type: 'REVIEWER_CHECK', description: 'Independent reviewer approves artifacts' },
        ],
        verification: { commands: [testCmd], regressionCommands: [], allowSameModelReview: false },
        permissions: ['fs:read', 'proc:exec'],
      }),
    },
  ],
};

const signedWorkflow = WorkflowDefinition.parse({
  ...withoutChecksum,
  checksum: computeWorkflowDefinitionChecksum(withoutChecksum),
});

fs.writeFileSync('./custom-feature-verified.json', `${JSON.stringify(signedWorkflow, null, 2)}\n`, 'utf8');
```

### 2.3 Validating & Inspecting Workflows via CLI

Validate your workflow JSON file directly with the NexaForge CLI:

```bash
# Validate schema, SHA-256 checksum, Kahn DAG acyclicity, and parallel write-glob disjointness
node apps/cli/dist/bin.js workflows validate ./custom-feature-verified.json

# Validate all 10 built-in workflows
node apps/cli/dist/bin.js workflows validate

# Inspect any built-in workflow (or alias such as bugfix-verified -> software-development)
node apps/cli/dist/bin.js workflows inspect software-development
```

### 2.4 Executing Custom Workflows Programmatically

Point `WorkflowCatalog` / `ForgeOrchestrator` at the directory containing your `.json` workflow templates (`workflowsDir`), and run it by ID without modifying `@nexaforge/core`:

```typescript
import { createWorkflowCatalog, createWorkflowCompiler } from '@nexaforge/workflows';

const catalog = createWorkflowCatalog({ workflowsDir: './my-workflows' });
const compiler = createWorkflowCompiler({ catalog });

const compiled = compiler.compileById('custom-feature-verified', {
  parameters: { goal: 'Add cart discount validation' },
});
if (!compiled.ok) {
  throw new Error(compiled.error.message);
}

// Pass `workflowsDir: './my-workflows'` to `createOrchestrator({ ... })`
// and execute `await orchestrator.runWorkflowTemplate({ templateId: 'custom-feature-verified', params: { goal: '...' } })`!
```
