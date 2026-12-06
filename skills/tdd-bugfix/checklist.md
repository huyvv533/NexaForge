# TDD Bugfix Verification Checklist

- [ ] Failing reproduction confirmed prior to code edit
- [ ] Fix addresses general invariant rather than literal fixture values
- [ ] At least 3 regression test cases cover boundary conditions
- [ ] Zero edits outside `TaskSpec.ownership.write`
- [ ] Full test suite passes via real runner execution
