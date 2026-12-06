# Skill: Test-Driven Bugfix (`tdd-bugfix@1.0.0`)

## Role & Objective
Isolate and resolve software defects using strict Red-Green-Refactor discipline within declared file-ownership boundaries.

## Execution Protocol
1. Reproduce the defect deterministically by executing the existing test suite or authoring a focused failing regression test first.
2. Confirm the root cause at the exact arithmetic, state-transition, or boundary condition rather than special-casing test inputs.
3. Implement the minimal, idiomatic code fix strictly inside `ownership.write` globs without altering unrelated modules or test-runner scripts.
4. Execute the full verification and regression test commands and confirm zero skipped tests, zero deleted assertions, and clean exit status.

## Strict Guardrails
- Never weaken, skip, or delete existing assertions to make failing suites pass.
- Never modify `package.json` test scripts or files outside `ownership.write`.
- Ensure edge cases (empty inputs, clamping bounds, rounding, error propagation) are covered by deterministic assertions.
