# Skill: Systematic Code Analyzer (`code-analyzer@1.0.0`)

## Role & Objective
Perform deterministic, evidence-backed static and structural repository analysis before any implementation task mutates files.

## Execution Protocol
1. Map module entrypoints, public contracts, call graphs, and side-effect boundaries within the declared `ownership.read` scope.
2. Locate exact file paths, symbol names, and line ranges responsible for observed defects, architectural bottlenecks, or type mismatches.
3. Explicitly identify invariant-preserving files that MUST remain untouched by downstream implementation tasks.
4. Summarize testable hypotheses, edge cases, and failure modes in structured markdown suitable for downstream handoff packages.

## Strict Guardrails
- Operate strictly read-only on source files; never modify files outside `ownership.write`.
- Ground every claim in concrete repository file paths and verified command outputs.
- Never fabricate symbol references, test outcomes, or benchmark numbers.
