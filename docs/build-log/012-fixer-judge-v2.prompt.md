You are working in the night-shift-crew repository. Build Bad Night's fix-and-prove step for ONE confirmed resilience case, and run it once. It works only on local copies of the target. Nothing is sent to the target's project.

Command: `node bin/bad-night.mjs fix --case=<caseId> --from=<runs/cases-…/cases/<caseId>.json>`

1. Fixer: make a fresh workspace of the target at the pinned commit (src/target.mjs makeWorkspace), snapshot it as a git repo with no history, and run Tirion headless inside the Fixer sandbox (src/target.mjs fixerSandbox, with the run's private folder denied). Use --prompt-permission-mode fail-on-ask, a timeout taken from the remaining time, and --format result-json. Log a model.run entry with the session spend.
   The Fixer's prompt gives it only the evidence: the case's flow (requests), which outside dependency failed and how (for example "api.telegram.org did not answer"), what the app did (status, elapsed time, quoted response), and the general expectation ("the app should not hang; it should finish within its time budget and say honestly if a notification could not be sent"). Ask it to fix the cause in the app code and add a regression test, in the app's own test framework, that fails on the original code and passes with the fix. It must not weaken or remove existing tests.
   Save the diff as runs/<id>/fix.patch, and save Tirion's result file.
2. Judge v2, all from fresh workspaces at the pinned commit:
   a. original + fix: all of the target's existing checks pass (src/target.mjs runChecks on the checks Scout found).
   b. original + only the new test files: the new test FAILS (proving it catches the problem).
   c. original + fix: the new test passes.
   d. Replay the same case with the harness on the ORIGINAL code: the finding appears again. Then on the FIXED code (start the server from a workspace with fix.patch applied): the case comes out "as expected". Run each twice on a clean DB.
   e. The healthy run of the same flow on the fixed code still succeeds, with the same outside calls as on the original.
   Verdict: "fixed and proven" only if a to e all hold. Otherwise "not proven", with the reason for each failed part. Write runs/<id>/FIX-REPORT.md from the records only, with the Fixer's own note quoted.
3. Tests with stubs for the verdict logic. Run `node --test test/`.
4. Run it once for real on the case id given to you in the task message, and report the verdict exactly.

Do not touch README.md or the committed runs folders. Never print a key value.
