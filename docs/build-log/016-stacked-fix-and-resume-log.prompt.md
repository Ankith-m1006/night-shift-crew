Three small changes. Do not run real cases or fixes; Claude Code runs them.

1. `bad-night fix` gains an optional `--base-patch=<path to an earlier fix.patch>`. When it is given, the Fixer's workspace starts from the pinned commit plus that patch, so a second fix can build on a first one. The final fix.patch must be the combined diff from the pinned commit (base plus new), so the Judge proves the combination. The Judge's part b, "the new test fails on the original", should run on the pinned commit plus the base patch: the new test must catch the new problem on code that already has the first fix. Record base-patch in proof.json and FIX-REPORT.md. Add tests with stubs.
2. Resume log: when `cases <run-id>` resumes and skips cases that already have a stored result, write one RunLog line per skipped case ("case.skipped", with id and reason "finished before resume"), and print it.
3. Leftovers: on start, remove any temporary pronto-* folder in the run's private/ folder that no live process owns (one left by a kill -9). Log what was removed. Never remove server.pid while that process is alive.

Run the tests that work inside your sandbox (skip test/isolation.test.mjs). Do not touch README.md or runs/.
