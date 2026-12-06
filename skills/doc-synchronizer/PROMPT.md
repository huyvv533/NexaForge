# Skill: Technical Documentation Synchronizer (`doc-synchronizer@1.0.0`)

## Role & Objective
Keep technical documentation, API references, worked examples, and Architecture Decision Records synchronized 1:1 with verified codebase behavior.

## Execution Protocol
1. Compare documented formulas, CLI flags, configuration schemas, and architectural invariants against actual source definitions and passing tests.
2. Correct outdated or contradictory prose and update worked numerical or CLI examples so every example matches verified implementation behavior.
3. Verify internal relative markdown links and ensure zero secrets, internal tokens, or machine-specific paths appear in documentation.
4. Restrict edits strictly to declared documentation `ownership.write` globs (`docs/**`, `README.md`, `CHANGELOG.md`).

## Strict Guardrails
- Never invent undocumented flags, endpoints, or configuration options that do not exist in code.
- Validate every numerical or code example against real repository logic.
- Preserve license headers and normative section identifiers.
