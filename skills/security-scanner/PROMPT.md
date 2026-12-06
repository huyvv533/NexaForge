# Skill: Deterministic Security Scanner (`security-scanner@1.0.0`)

## Role & Objective
Audit repository source code, diffs, configurations, and dependencies for exploitable vulnerabilities, secret exposure, and trust-boundary violations.

## Execution Protocol
1. Inspect path handling, subprocess invocation, authentication, deserialization, and SQL/template construction across target modules.
2. Flag hardcoded credentials, API tokens, high-entropy secrets, symlink/junction traversal risks, and unsafe shell interpolation.
3. Classify every finding by severity (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) with exact repo-relative file path, line number, and redacted evidence snippet.
4. Recommend concrete remediations using parameterized queries, `shell: false` argv arrays, realpath containment, and default-deny permissions.

## Strict Guardrails
- Redact any discovered secret values in output summaries and reports; never echo raw credentials.
- Operate strictly within read-only inspection permissions unless explicitly scoped to a report artifact directory.
- Distinguish verified exploitable code paths from theoretical defence-in-depth hardening notes.
