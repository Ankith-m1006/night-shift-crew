# night-shift-crew

An overnight crew for a web app. It breaks one thing, has a coding agent fix it, and proves the fix with evidence a person can check in the morning.

| Step | Who | What it does |
|---|---|---|
| 1. Scout | code | Maps the target: source files, test files, which source the tests reach, and which of the repo's own checks pass on the untouched code. |
| 2. Breaker | code | Scans the source for small generic faults (operator swaps such as `===` to `!==`), shuffles them with a seed from the run id, and keeps the first one the target's own tests catch. It knows nothing about the target app. |
| 3. Fixer | Tirion (headless) | Gets a copy of the broken app with no git history and only the failing check output. It fixes the cause and adds a regression test. |
| 4. Judge | code + SonarQube | Trusts nothing the Fixer said. It rebuilds from the pinned commit and checks that the fix makes every check pass, that the new test passes on the original code, and that replaying the same fault is caught again. It also checks that no lines were removed from existing tests, then asks SonarQube for its quality gate. |
| 5. Reporter | code | Writes `REPORT.md` from the step results and the run log only. |

## Safety

- **Shell lock.** Every command, the Fixer included, runs in Omega's `LocalSandbox` with `confineShell: "required"` (macOS seatbelt). Writes outside the workspace are refused by the kernel. Tirion also gets its own data folders, and nothing else. Reads are not confined, apart from the credential stores Omega protects; that limit holds on macOS today.
- **No in-place edits.** The target is fetched once at a pinned commit and never edited. Every step works on a fresh copy. Dependencies are installed once, with install scripts off, and linked read-only into each copy.
- **Stop and limits.** A `STOP` file in this folder or in a run's folder stops the run before its next step (`node bin/night-shift.mjs stop`). Each run also has a time limit, fixed when it is created so a restart cannot extend it, and a spend limit (model runs and estimated USD) in `crew.config.json`.
- **Safe to repeat.** Omega saves a checkpoint after every step. A finished step's result is kept in `steps/<name>.json` and reused on a restart. A step that did not finish runs again from a clean working folder.
- **Honest log.** `runs/<id>/log.jsonl` is append-only, with real timestamps. Each line carries a SHA-256 hash chained to the line before it, so `node bin/night-shift.mjs verify-log <id>` detects any edited, deleted or reordered line.

## Run

```sh
npm install
node bin/night-shift.mjs run            # new run; pass a run id to resume one
node bin/night-shift.mjs verify-log <id>
node bin/night-shift.mjs stop [<id>]
```

Needs Node 20+, git, and Tirion signed in (`~/.local/bin/tirion`). To skip the network, set `NIGHT_SHIFT_TARGET_MIRROR` to a local clone of the target; the commit hash is still checked. The SonarQube check runs when `sonar.projectKey` is set in `crew.config.json` and `SONAR_TOKEN` is in the environment; otherwise the report says it was skipped.

## Runs kept in this repo

- `runs/20261217-090618`: **FAIL**, kept unedited. Patches were silently not applied inside the workspaces, so Tirion saw passing checks and changed unrelated code. The Judge's replay caught it. Fixed in the next commit.
- `runs/20261217-090854`: **PASS**. The fault was `===` flipped to `!==` in a webhook route. Tirion reverted it in 41 s and added a regression test, and the replay is caught by the new test suite.

### Correction, 17 Dec 2026 (spend figures)

The two committed run reports, `runs/20261217-090618/REPORT.md` ($0.35) and `runs/20261217-090854/REPORT.md` ($0.18), show Tirion's estimate for its **last turn only** (`usage.turn`), not the whole session (`usage.session`). The whole-session cost of those Fixer runs was not recorded, so the real figure is unknown and higher. The reports and logs are left as they were. Since commit `11a895a`, the crew records `usage.session`.

## Known limits

- One fault per run so far.
- The Breaker only keeps faults the existing tests already catch.
- Omega warns that tool calls re-run on resume (there is no durable tool journal). That is safe here because every step is idempotent, but a step cut off mid-way does run again.
- The Breaker's record of the fault is kept in `runs/<id>/private/`, and the macOS kernel denies the Fixer any read of it (`test/isolation.test.mjs`). Other reads are not confined. With the current self-test Breaker, which edits app code, the Fixer could still compare its copy against the untouched target source, which is public.

## AI tools used

This section says who wrote what, and it is updated as the project grows. `docs/build-log/` keeps every brief given to Tirion and Tirion's own result file, so each claim can be checked.

- **Claude Code (Opus 5.5)** wrote the first prototype: every file in commits `e8fcf3b` to `f83c4b0` (`src/*.mjs`, `bin/night-shift.mjs`, `test/runlog.test.mjs`, this README, `crew.config.json`, `.gitignore`). Since then it plans the work, writes the briefs for Tirion, reviews Tirion's changes, runs the tests and the crew, and makes the commits. Any code Claude Code changes by hand after that is listed below.
- **Tirion (Sonar, gpt-6.2-astra via ChatGPT)** writes the code from `docs/build-log/001` on. It also runs inside the crew as the Fixer. The `runs/*/fixer.patch` files are Tirion's changes to a throwaway copy of the target app, not code in this repo.
- **Omega (Future AGI)** is a library this project uses (`@future-agi/omega-core`) for the workflow, checkpoints and the sandbox. It is not an AI author.

| Build step | Brief | Written by |
|---|---|---|
| Prototype crew (Scout, Breaker, Fixer, Judge, Reporter, log, limits) | none | Claude Code |
| 001 SonarQube fixes: regexes, absolute tool paths, fixed PATH | `docs/build-log/001-sonar-fixes.prompt.md` | Tirion |
| 002 Fixer isolation: private Breaker records, kernel-denied to the Fixer, canary test | `docs/build-log/002-fixer-isolation.prompt.md` | Tirion |
| `.gitignore` lines for local self-check runs | none | Claude Code |
| 003 Network-edge fault layer: preload, 8 faults, default-deny, fake services | `docs/build-log/003-edge-faults.prompt.md` | Tirion |
| 004 Raw-socket guard, fake SMTP, Scout v2 static map of outside calls | `docs/build-log/004-scout-v2.prompt.md` | Tirion |
| 005 brief: evidence rules R1 to R9, committed before first use | `docs/build-log/005-evidence-rules.prompt.md` | Claude Code |
| 005 Evidence rules, observe helper, sample-app tests | `docs/build-log/005-evidence-rules.prompt.md` | Tirion |
| 006 Target harness: dummy-key env, locked server with preload, DB snapshot/restore, neutral seed adapter | `docs/build-log/006-target-harness.prompt.md` | Tirion |
| 007 (partial) session-level spend accounting, configurable limits, `bad-night stop`. Tirion declined the flow writer and Breaker v2; see the result file | `docs/build-log/007-breaker-v2.prompt.md` | Tirion |
| 008 SonarQube fixes: deterministic sort compare, linear-time text scans, parseInt | `docs/build-log/008-sonar-fixes-2.prompt.md` | Tirion |
| 009 (partial) flow format, recorder, two starter flows. Tirion declined the pair runner; see the result file | `docs/build-log/009-dependency-failure-runner.prompt.md` | Tirion |
| 010 Hand-written resilience cases and their runner, plus seed fix 010b (cause found by Claude Code) | `docs/build-log/010-resilience-cases.prompt.md`, `010b-seed-fix.prompt.md` | Tirion |
