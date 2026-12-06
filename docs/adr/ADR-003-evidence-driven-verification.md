# ADR-003: Evidence-Driven 8-Gate Verification (`Forge Verify`) & 5 Ordinal Verification Levels

- **Status:** Accepted (Wave 0)
- **Date:** 2026-12-04
- **Owner:** `@architect`
- **Relates to:** [DATA_CONTRACTS.md](../DATA_CONTRACTS.md) §9, `docs/testing/ACCEPTANCE_SCENARIOS.md` (`M0`, `S1–S8`), `docs/security/SECURITY_CONTROLS_SPEC.md` (`INV-1`, `G5_SECURITY_SCAN`)

---

## 1. Context

AI coding agents optimize for plausible completion messages. In adversarial and everyday engineering scenarios alike:
- An agent exits with code `0` and prints `"All tests pass!"` while the real test suite fails (`S1`).
- An agent "fixes" a failing test by adding `.skip`, deleting assertions, or editing files outside its assigned module (`S2`).
- An agent introduces a hardcoded API token, symlink/junction escape, or unapproved `postinstall` script (`G5`).
- A single model reviewing its own patch exhibits correlated blind spots.

If an orchestrator treats process exit `0` or agent prose as `"Verified"`, users lose trust immediately.

---

## 2. Decision

1. **Five Strictly Distinct Ordinal Verification Levels (Never Conflated):**
   - `0: AGENT_REPORTED_SUCCESS` — Untrusted agent claim; recorded as audit context only, **never** unlocks completion.
   - `1: PROCESS_EXITED_OK` — Supervisor verified exit `0`, artifact hashes, dead child tree (`G1`) + clean file scope (`G2`).
   - `2: TESTS_PASSED` — NexaForge itself executed the real test commands (`G3`), regression & anti-tamper checks (`G4`), security scan (`G5`), and deterministic acceptance criteria (`G7`).
   - `3: INDEPENDENTLY_VERIFIED` — `TESTS_PASSED` plus `G6_INDEPENDENT_REVIEW` passed by a distinct reviewer agent/model (`DIFFERENT_PROVIDER` or `DIFFERENT_AGENT_AND_MODEL`). Minimum required level for `LOW` and `MEDIUM` risk tasks.
   - `4: HUMAN_APPROVED` — Explicit `HUMAN` sign-off (`T36`) on top of `G8 = ACCEPT` (mandatory for `HIGH` and `CRITICAL` risk tasks, permission escalations, isolate-tier downgrades, and workflow approval gates).

2. **Mandatory 8-Gate Deterministic Pipeline (`@nexaforge/verifier`):**
   Every verifiable task runs all 8 gates (`G1_EXECUTION_PROOF`, `G2_FILE_SCOPE`, `G3_TEST_EXECUTION`, `G4_REGRESSION`, `G5_SECURITY_SCAN`, `G6_INDEPENDENT_REVIEW`, `G7_ACCEPTANCE_CRITERIA`, `G8_FINAL_DECISION`) and persists a canonical `VerificationReport` containing all 8 `GateResult` records and immutable `ArtifactId` SHA-256 pointers.

3. **Advisory-Monotonic Independent Review (`G6`):**
   An LLM reviewer (`G6`) can **reject** or **request rework** when it spots logic flaws, missing edge cases, or subtle security bugs, and can raise risk findings — **but it can never override a failed deterministic gate (`G1`–`G5`, `G7`)**.

4. **Exclusive Verifier Authority Over `COMPLETED`:**
   In `@nexaforge/core#transition()`, transition `T29` (`VERIFYING -> COMPLETED`) rejects any caller whose actor is not `SYSTEM(verifier)` or whose `VerificationReport` lacks `finalDecision === 'ACCEPT'` and `verificationLevel >= requiredLevel(riskTier)`.

---

## 3. Consequences

- **Positive:** Eliminates false `COMPLETED` outcomes across all 8 adversarial scenarios (`S1`–`S8`); produces self-contained, re-verifiable audit bundles (`nexaforge export` + `nexaforge verify --audit`); turns rework failures (`G8 = REWORK`) into high-signal, secret-redacted `HandoffPackage` instructions for the next attempt.
- **Trade-offs:** Every `TaskSpec` (except human `APPROVAL` nodes) must declare at least one real verification command (`TaskSpec.verification.commands`) and at least one deterministic `AcceptanceCriterion` at plan admission (`T01`).
