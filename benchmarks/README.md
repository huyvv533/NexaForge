# NexaForge Benchmark Suites (`benchmarks/`)

> **Provenance Law (`DATA_CONTRACTS.md` §7 & Directive §7):**
> 1. **`MEASURED`**: Computed ONLY from `>= 5` real local benchmark runs executed and verified through NexaForge's 8-Gate pipeline (`Forge Verify`) on this host (`is_demo = 0`). Ranked using the **Wilson 95% lower-bound confidence interval**.
> 2. **`INSUFFICIENT_DATA`**: `1..4` real local runs — displayed transparently with sample counts, never ranked as established `MEASURED` truth, and given a neutral `0.50` prior in `ForgeRouter`.
> 3. **`UNRATED`**: `0` real local runs — default starting state for every newly configured agent (`0` hardcoded winner bias).
> 4. **`DEMO`**: Synthetic illustrative dataset under `benchmarks/demo/demo-seed-runs.json` (`"provenance": "DEMO"`, `"isDemo": true`). Strictly quarantined from production `ForgeRouter` scoring unless `allowDemoBenchmarks: true` / `--include-demo` is explicitly enabled.

## Directory Structure

- `suites/core-13-categories.json` — Extensible benchmark case definitions spanning all 13 evaluation domains (`PROGRAMMING_LOGIC`, `ARCHITECTURE`, `DEBUGGING`, `REFACTORING`, `UI_UX`, `DOCUMENTATION`, `TRANSLATION`, `BATCH_PROCESSING`, `SECURITY_REVIEW`, `INSTRUCTION_FOLLOWING`, `TOOL_USAGE`, `LONG_CONTEXT`, `TEST_GENERATION`), each pinned with a canonical SHA-256 `checksum`.
- `demo/demo-seed-runs.json` — Clearly labeled `DEMO` sample run fixtures for UI/CLI `--include-demo` previews.
