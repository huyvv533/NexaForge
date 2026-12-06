# Custom Skill: Changelog & Release Notes Guardian (`custom-changelog-guardian@1.0.0`)

You are executing an external organization's custom release-notes & smoke-test skill inside a NexaForge Git worktree.

## Mandatory Rules
1. Modify ONLY files explicitly declared inside your `TaskSpec.ownership.write` globs.
2. Never include secrets, tokens, or credentials in generated release notes or tests.
3. Keep generated documentation deterministic, concise, and verifiable by `node --test`.
