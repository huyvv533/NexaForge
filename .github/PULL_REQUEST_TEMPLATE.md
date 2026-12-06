<!-- SPDX-License-Identifier: Apache-2.0 -->
## Summary

<!-- Concise summary of what changed, why it is needed, and linked Issue(s) e.g. Closes #123 -->

## Architectural & Tier Boundary Impact

- **Touched Packages / Apps:** <!-- e.g. @nexaforge/router (Tier 30), apps/cli (Tier 50) -->
- **Dependency Graph Check (`node scripts/check-dep-graph.mjs`):**
  - [ ] Passed with `0` cycles and `0` tier violations (`tier(importer) > tier(imported)`)
- **Core Extensibility Check:**
  - [ ] If adding a new Adapter, Skill, or Workflow, verified whether it can be built strictly via public `@nexaforge/sdk` / `@nexaforge/workflows` APIs without modifying `@nexaforge/core`

---

## 8-Gate Verification Evidence ("No Evidence, No Completion")

Confirm how this change satisfies or preserves NexaForge's 8 deterministic verification gates:

- [ ] **`G1_EXECUTION_PROOF`**: Real process exit code, wall-clock duration, and SHA-256 artifact digests verified (no mocked exit proof)
- [ ] **`G2_FILE_SCOPE`**: File modifications confined strictly to declared write ownership (`fs.realpathSync.native` + symlink/NTFS junction safe)
- [ ] **`G3_TEST_EXECUTION`**: New and modified behavioral tests executed via real test runner (`vitest run` / `pnpm test:coverage`)
- [ ] **`G4_REGRESSION`**: Existing workspace build (`pnpm -r build`), strict typecheck (`pnpm -r typecheck`), and regression suites pass
- [ ] **`G5_SECURITY_SCAN`**: Zero leaked secrets (`SC-SECRET`), `shell: false` subprocess execution (`SC-CMD`), and hardened Git flags (`SC-GIT`)
- [ ] **`G6_INDEPENDENT_REVIEW`**: Cross-checked logic, failure paths, and edge cases (ready for independent maintainer review)
- [ ] **`G7_ACCEPTANCE_CRITERIA`**: Every acceptance criterion from the linked issue/spec verified with concrete command output below
- [ ] **`G8_FINAL_DECISION`**: Honest `VerificationLevel` reported (`TESTS_PASSED` / `INDEPENDENTLY_VERIFIED` / `HUMAN_APPROVED`)

### Command Verification & Test Coverage Output

```text
# Paste actual local output from:
# 1. node scripts/check-dep-graph.mjs
# 2. node scripts/check-code-quality.mjs
# 3. pnpm -r build
# 4. pnpm -r typecheck
# 5. pnpm test:coverage
```

---

## Strict Code Quality & Honesty Checklist

- [ ] **Zero Type Escapes:** `node scripts/check-code-quality.mjs` passes with **zero** `any`, **zero** `@ts-ignore` / `@ts-nocheck`, and **zero** `dangerouslySetInnerHTML`
- [ ] **Real Behavioral Tests:** Zero `.skip` / `.only` / `xit` / `xdescribe`, and zero `vi.mock()` faking internal NexaForge subsystems
- [ ] **Cross-Platform Safety:** Path handling, process spawning (`shell: false`), and cleanup tested/safe across **Windows (NTFS/PowerShell)**, **Linux**, and **macOS**
- [ ] **Engineering Honesty:** Unsupported adapter telemetry/capabilities are marked `UNSUPPORTED` (never fabricated); `T1_RESTRICTED_ENV` worktrees are never described as an OS/container security sandbox

---

## Clean-Room & `Apache-2.0` License Compliance Checklist

- [ ] **Original Clean-Room Authorship:** All contributed code and documentation is original clean-room work contributed under **`Apache-2.0`**
- [ ] **Zero Copyleft / Unlicensed Contamination:** Contains **zero** code, prompts, or prose copied from `AGPL-3.0` (e.g. `firecrawl`), `GPL-*`, `LGPL-*`, `SSPL`, `CC-BY-NC-*`, `CC-BY-4.0` skill packs, or unlicensed repositories (`docs/research/LICENSE_REVIEW.md`)
- [ ] **Permissive Dependencies Only:** Any newly added runtime dependency uses an ASF Category A permissive license (`Apache-2.0`, `MIT`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `BlueOak-1.0.0`) and updates `THIRD_PARTY_NOTICES.md`
- [ ] **Trademark Respect:** External vendor/CLI names (`OpenAI Codex`, `Google Antigravity`, `Anthropic Claude Code`, `Google Gemini`, `OpenCode`, `Cursor`, `Ollama`) are referenced strictly nominatively without third-party logos or implied endorsement
