# Bad Night (night-shift-crew)

**Apps don't only break when their code is wrong. They break when Telegram, WhatsApp or the mail server has a bad night.** Bad Night is an overnight crew that tests exactly that, without touching the app's code.

While the app runs normally on this machine (a local copy, made-up data, fake services), the crew makes one outside service fail, hang or return bad data, on a written schedule. It checks three things: did the app tell the truth, did it recover, and was every message that was owed actually delivered? Tirion fixes what is found in a throwaway copy, and the Judge replays the same failure to prove the fix. Nothing is called fixed until the replay agrees, and the crew's own code, written by Tirion, must pass SonarQube's quality gate. In the morning a person reads a short report.

Built for the WeMakeDevs **Night Shift** hackathon (17 to 23 Dec 2026) with **Tirion** (Sonar) and **Omega** (Future AGI). Target app: [Pronto](https://github.com/SGrappelli/pronto), an open-source salon booking app that sends reminders by Telegram, WhatsApp, Viber and email.

## The crew at night

1. **Scout** maps the app's outside calls (128 call sites, 12 hosts, 33 entry points).
2. **Breaker** fails one service at a time at the network edge: timeout, HTTP 500, connection refused or reset, bad JSON, empty body, rate limit, slow replies. The app's code is never edited.
3. **Evidence rules R1 to R9** (written before any run) decide what counts as wrong: a hang past 15 s, `{"sent": true}` when a send failed, a lost or doubled message, no recovery.
4. **Fixer** = Tirion, headless, in Omega's kernel-locked sandbox. It gets the evidence, not the answer.
5. **Judge** trusts nothing the Fixer says. It replays every fault kind on the original and the fixed app and compares deliveries (checks a to e). SonarQube's quality gate guards the crew's own code: every change Tirion makes to this repo must pass it on `main`.
6. **Morning report**: `node bin/bad-night.mjs morning <run-id>` writes `MORNING-REPORT.md`. Example: `runs/salon-351afa70-ab5b-417e-b84a-30e40c922c1b/MORNING-REPORT.md`.

**Proof it ran on its own:** the salon night of 19 to 20 Dec ran 6.5 hours, 21:18 to 03:48 IST, 26 real 15-minute ticks, untouched, with a hash-chained log (`runs/salon-351afa70-.../log.jsonl`). The original app delivered 50 of 60 reminders; the patched app 58 of 60. Details below.

**Pull the plug:** the salon night runs as an Omega workflow (`src/bad-night/salon-workflow.mjs`): one step per tick, then `close`, with an Omega checkpoint after every step (`runs/<id>/checkpoint.json`). Kill the process mid-run, start the same command with the run id, and Omega resumes from its last checkpoint; finished ticks are not run again, and a tick whose time passed while the crew was down is logged as a gap. Recorded on 21 Dec 2026 in `runs/salon-af889b85-18a4-4e1e-a400-5042b3a3414e` (SHORTENED TICKS, rehearsal scenario, real Pronto on this Mac): `kill -9` after ticks 0 and 1, 25 s down, restarted with the same id; the log shows `workflow.resumed` from superstep 2, ticks 0 and 1 ran once each, tick 2 is `tick.missed` (gap 20 s), and `verify-log` reports the log intact (22 entries). The run's time limit is fixed at creation, so a restart cannot extend the night. (The 6.5-hour night of 19 to 20 Dec ran before this change and resumed from its own state file; an earlier plug test, `runs/salon-3c3897e1-...`, also predates it.)

## How Tirion, SonarQube and Omega work together

| Job | Tool | Where in the code |
|---|---|---|
| Builds the crew from written briefs (29 so far, each brief and result kept) | Tirion, headless | `docs/build-log/` |
| Fixes what the crew finds, inside the night, from evidence only | Tirion, run as an Omega `CommandSubagentRunner` | `src/bad-night/case-fixer.mjs` |
| Locks every shell the Fixer and the checks use: writes outside the workspace refused by the kernel | Omega `LocalSandbox`, `confineShell: "required"` | `src/target.mjs` |
| Runs the target app's server under the same shell lock | Omega `applySandboxShellConfinement` | `src/harness/server.mjs` |
| Runs the salon night: one workflow step per tick, a checkpoint after each, resume after a crash | Omega `defineWorkflow`, `AgentWorkflowRunner`, `OmegaRuntime` | `src/bad-night/salon-workflow.mjs` |
| Runs the step pipeline with a checkpoint after every step | Omega `defineWorkflow`, `AgentWorkflowRunner`, `OmegaRuntime` | `src/workflow.mjs`, `src/crew.mjs` |
| Proves a fix: replays every fault kind on the original and the fixed copy (checks a to e) | the Judge (our code) | `src/bad-night/fix-replay.mjs`, `src/bad-night/fix-checks.mjs` |
| Reads the quality gate before a prototype fix may pass | SonarQube API | `src/crew.mjs` (`sonarGate`) |
| Gates every change Tirion makes to the crew (gate passed on `main`) | SonarQube Cloud | [dashboard](https://sonarcloud.io/dashboard?id=Ankith-m1006_night-shift-crew&branch=main) |

The loop in one line: Tirion builds the crew and SonarQube gates that code; at night the Breaker finds a failure, Omega locks a throwaway copy, Tirion fixes it there, and the Judge replays the same failure before the morning report may say "proven".

## History: the first prototype (mutation testing)

The first prototype changed small operators in the app's code and asked Tirion to repair them. We dropped that approach on 17 Dec, because mutation-testing tools already exist and real outages come from outside services. The table below describes that prototype, which is now kept only as a self-test of the pipeline.

| Step | Who | What it does |
|---|---|---|
| 1. Scout | code | Maps the target: source files, test files, which source the tests reach, and which of the repo's own checks pass on the untouched code. |
| 2. Breaker (prototype self-test) | code | Scans the source for small generic faults (operator swaps such as `===` to `!==`), shuffles them with a seed from the run id, and keeps the first one the target's own tests catch. It knows nothing about the target app. |
| 3. Fixer | Tirion (headless) | Gets a copy of the broken app with no git history and only the failing check output. It fixes the cause and adds a regression test. |
| 4. Judge | code + SonarQube | Trusts nothing the Fixer said. It rebuilds from the pinned commit and checks that the fix makes every check pass, that the new test passes on the original code, and that replaying the same fault is caught again. It also checks that no lines were removed from existing tests, then asks SonarQube for its quality gate. |
| 5. Reporter | code | Writes `REPORT.md` from the step results and the run log only. |

## Code quality

SonarQube Cloud analyses our code and tests (`src`, `bin`, `targets`, `test`); recorded runs and documents are not analysed (`.sonarcloud.properties`). Analysis was failing from about 17:51 on 17 Dec 2026, because recorded run files put the project over the plan's line limit.

## Safety

- **Shell lock.** Every command, the Fixer included, runs in Omega's `LocalSandbox` with `confineShell: "required"` (macOS seatbelt). Writes outside the workspace are refused by the kernel. Tirion also gets its own data folders, and nothing else. Reads are not confined, apart from the credential stores Omega protects; that limit holds on macOS today.
- **No in-place edits.** The target is fetched once at a pinned commit and never edited. Every step works on a fresh copy. Dependencies are installed once, with install scripts off, and linked read-only into each copy.
- **Stop and limits.** A `STOP` file in this folder or in a run's folder stops the run before its next step (`node bin/night-shift.mjs stop`). Each run also has a time limit, fixed when it is created so a restart cannot extend it, and a spend limit (model runs and estimated USD) in `crew.config.json`.
- **Safe to repeat.** The salon night and the step runner (`night-shift run`) are Omega workflows: Omega saves a checkpoint after every step (every tick, for the salon night). A finished step's result is kept in `steps/<name>.json` and reused on a restart. A step that did not finish runs again from a clean working folder.
- **Honest log.** `runs/<id>/log.jsonl` is append-only, with real timestamps. Each line carries a SHA-256 hash chained to the line before it, so `node bin/night-shift.mjs verify-log <id>` detects any edited, deleted or reordered line.

## Run

```sh
npm install
npm test                                   # 126 tests, no network; Tirion's path must exist but it is never run (CI uses a stand-in)

# Bad Night
node bin/bad-night.mjs cases --dir=cases/pronto                # every resilience case, once
node bin/bad-night.mjs cases --dir=cases/pronto --only=confirm-appointment-timeout
node bin/bad-night.mjs fix --case=<id> --from=runs/<cases-run>/cases/<case-id>.json   # Tirion fixes, Judge proves
node bin/bad-night.mjs rejudge --fix-run=runs/<fix-id>         # prove an existing fix again
node bin/bad-night.mjs salon --scenario=scenarios/pronto/salon-night.json --pair --patch=runs/<fix-id>/fix.patch --patch-status="<proof status>"
node bin/bad-night.mjs salon ... <run-id>                      # resume after a crash or kill -9
node bin/bad-night.mjs morning <run-id>                        # one-screen MORNING-REPORT.md
node bin/bad-night.mjs stop                                    # ask a running night to stop cleanly
node bin/night-shift.mjs verify-log <run-id>                   # check the hash-chained log
```

Needs Node 20+, git, macOS (for Omega's kernel shell lock), and Tirion signed in (`~/.local/bin/tirion`) for `fix`. To skip the network, set `NIGHT_SHIFT_TARGET_MIRROR` to a local clone of the target; the commit hash is still checked. The SonarQube check runs when `sonar.projectKey` is set in `crew.config.json` and `SONAR_TOKEN` is in the environment; otherwise the report says it was skipped. Spend and time limits for every run are in `crew.config.json` (`limits`).

### Use it on your own app

1. Point `crew.config.json` at your repo and a pinned commit.
2. Add `targets/<your-app>/adapter.mjs`: how to install, seed made-up data and start the server (copy `targets/pronto/adapter.mjs`).
3. Record a flow with `bad-night record --out=flows/<your-app>/<name>.json`, then write one case per dependency and fault in `cases/<your-app>/` (see `cases/pronto/*.json`). Expectations are written before the first run.
4. Write a night in `scenarios/<your-app>/` with its outage schedule, run `cases`, then `salon`, and read the morning report.

The app's code is never edited by the crew; all fixes are patches in `runs/`, for a person to review and merge.

## Runs kept in this repo

- `runs/20261217-090618`: **FAIL**, kept unedited. Patches were silently not applied inside the workspaces, so Tirion saw passing checks and changed unrelated code. The Judge's replay caught it. Fixed in the next commit.
- `runs/20261217-090854`: **PASS**. The fault was `===` flipped to `!==` in a webhook route. Tirion reverted it in 41 s and added a regression test, and the replay is caught by the new test suite.

### Correction, 17 Dec 2026 (spend figures)

The two committed run reports, `runs/20261217-090618/REPORT.md` ($0.35) and `runs/20261217-090854/REPORT.md` ($0.18), show Tirion's estimate for its **last turn only** (`usage.turn`), not the whole session (`usage.session`). The whole-session cost of those Fixer runs was not recorded, so the real figure is unknown and higher. The reports and logs are left as they were. Since commit `11a895a`, the crew records `usage.session`.

## Results so far (17 Dec 2026, all on a local copy with fake services)

- **Confirmation hang** (Telegram does not answer): no response within 15 s, confirmed. Re-run on 21 Dec 2026 on the original app: 15 of 15 passes not as expected (R2 deadline: healthy 0.8 s, Telegram hanging: no answer within 15 s; recovers when Telegram is back), `runs/cases-bae84485-d096-4444-a0f3-b30e8dce86c7`, stopped with `bad-night stop`. Tirion's fix `runs/fix-46c2b01d` is **fixed and proven** (a to e) against fresh evidence (`runs/replay-7e4b7ef8`).
- **Duplicate messages on retry** (in the original code): a repeated confirmation request resends Viber and WhatsApp. Stacked fix `runs/fix-2912694c` removes the duplicates but is **not proven**: R6 and part e fire. The proposed rule changes are held so they are not made after seeing the result.
- **Lost reminder** (the scheduled job claims before it sends): fix `runs/fix-63bb15d9` passed a to e and the retry cases, but is **not finished**; the stricter Judge says not proven (`runs/rejudge-f2f0cf7e`). A second fix, `runs/fix-17876fe8`, is also **not proven** (`runs/rejudge-bc7b516b`). It is "as expected" under 2 of 8 fault kinds (timeout and refused), and no worse than the original under 4 more (reset, bad_json, empty_body and rate_limit; there the original is not as expected either). Under http500 its failure response does not say what was delivered (R6). Under slow it sends one by one and runs past the 15 s budget for two recipients. Part of the slow result was a harness bug, fixed in brief 024. During a Telegram http500 it holds back the same client's Viber and WhatsApp until Telegram recovers, where the original sent them (`runs/cases-e2d66ba7`). Our rules missed this because they do not compare delivery with the original's.
- **False success**: the original confirmation answers `{"sent": true}` while its Telegram send failed (R3).

- **Unexplained, seen on both versions:** an occasional delay of about 5 s before the first email send. A 15 s stall seen once (`runs/rejudge-04f90e95`) was **not reproduced** in 18 passes on each version (`runs/cases-0bce3231`, `runs/cases-bf2a869a`); it is not fixed, just not seen again.
- **Message text:** the fixes do not change message arguments. Hashes of message bodies differ between versions, likely because each run seeds its due time relative to its own start; bodies are not stored, so this is not confirmed.

## Salon night (19–20 Dec 2026, real 15-minute ticks)

`runs/salon-351afa70-ab5b-417e-b84a-30e40c922c1b`: 6.5 hours, 21:18 to 03:48 IST. All 26 ticks ran on schedule with no missed ticks, and the run log is intact (82 hash-chained entries). The original Pronto and a patched copy ran side by side, each against its own local database, with the same five outages of fake services (`scenarios/pronto/salon-night.json`). 15 clients were each owed one 24-hour reminder on 4 channels, 60 deliveries per version. The model spend was $0.

| | Original | Patched (`fix-f88990b0`, **not proven**) |
| --- | --- | --- |
| Delivered by the end of the night | 50 of 60 | 58 of 60 |
| Lost in the Telegram http500 outage | client-2, client-3 Telegram | none (delivered when Telegram recovered) |
| Lost in the WhatsApp timeout outage | client-5, client-6 WhatsApp **and** email | client-5, client-6 WhatsApp (email delivered on the next tick) |
| Lost in the Viber refused outage | client-7, client-8 Viber | none |
| Lost in the SMTP reset outage | client-10, client-11 email | none |
| Telegram slow outage | no loss | no loss |
| Reply to the reminder job during an outage | 200 (says nothing failed) | 503, except during the WhatsApp timeout |
| Duplicates | none (every receipt count is 1) | none |

During the WhatsApp timeout, neither version's reminder job returned an HTTP status (recorded as `null`). Both versions lost the WhatsApp reminders owed in that window. The patch is still **not proven** (`runs/rejudge-36f687dc`: under http500 its reply does not name or count what failed, R6); this night does not change that verdict. At the end of the night each instance used about 130 to 230 MB of memory and 87 to 111 MB of disk. The full per-delivery table is `runs/salon-351afa70-ab5b-417e-b84a-30e40c922c1b/SALON-REPORT.md`.

## How the first resilience cases were chosen (17 Dec 2026)

- **Flows**: brief 009 (written by Claude Code) gave a general rule: pick the two entry points from Scout's static map that reach the most distinct outside hosts. Tirion applied it and picked `app/api/email/confirm` and `app/api/cron/notify` (`docs/flows.md`).
- **Dependency**: brief 010 (Claude Code) said to use, for each flow, the outside dependency its route code calls first. Tirion read the routes and chose `api.telegram.org` for both. The faults, http500 and timeout, were fixed in the brief.
- **Expectations**: written before any run, and general: no findings from rules R1 to R9, and recovery once the service is back. The rules come from brief 005 (Claude Code), coded by Tirion and committed before first use.
- **Prior knowledge, disclosed**: the coordinating session (Claude, on Ankith's Windows laptop) read Pronto's code at about 14:15, before any run, and noted that its Telegram, WhatsApp and Viber calls have no time limit. Claude Code, writing the briefs on this Mac, did not know about that note when the rule above picked Telegram. Even so, the hang found later is **a confirmed suspicion, not something the crew discovered on its own.**

## Known limits

- Resilience cases are hand-written (`cases/`), one dependency and one fault each; Tirion declined to build automatic discovery of host and fault pairs (briefs 007 and 009).
- The prototype mutation Breaker is kept only as a self-test of the pipeline, not as Bad Night's method.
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
| 011 Recovery judged against work still owed (from fake-service receipts); hung faults recorded; evidence per phase | `docs/build-log/011-recovery-rules.prompt.md` | Tirion |
| 012 Fix-and-prove step (Fixer + Judge v2). Tirion's session ended on a permission request before its own real run; Claude Code ran the tests and the real fix command | `docs/build-log/012-fixer-judge-v2.prompt.md` | Tirion |
| 012b Seed conflict between sessions fixed; replay-only command | `docs/build-log/012b-replay-only.prompt.md` | Tirion |
| 013 Hardening: per-case reseed, resume, signals and port cleanup, DB timeouts, keep-awake, multi-pass; fallback-aware rules; neutral fake replies | `docs/build-log/013-hardening.prompt.md` | Tirion |
| 028 Judge compares findings by rule identity (rule id plus kind), not by quoted text | `docs/build-log/028-judge-stable-findings.prompt.md` | Tirion |
| 029 Morning report: `bad-night morning <run-id>` writes a one-screen `MORNING-REPORT.md` from the run's own files (scores, outage losses, proof status copied exactly, log check). Run on gpt-6-luna: on 21 Dec the ChatGPT account refused gpt-6.2-astra (attempt 1 kept in the build log) | `docs/build-log/029-morning-report.prompt.md` | Tirion |
| 030 Salon night as an Omega workflow: one step per tick, checkpoint after each, resume from the checkpoint. Attempt 1 declined as too large (kept); attempt 2 built it but left one test failing. Claude Code then fixed it by hand: Omega returns a failed run instead of throwing, so the step's own error (stop, limit, abort) is now kept and re-thrown, `salon.open` is logged once per process, and the CLI test links `node_modules` into its temp copy | `docs/build-log/030-salon-on-omega.prompt.md`, `030-salon-on-omega.attempt1-declined.*` | Tirion, Claude Code |
| 030b Tests for the salon workflow: checkpoints per tick, resume without repeating ticks, original error kept, `untilSlot` | `docs/build-log/030b-salon-workflow-tests.prompt.md` | Tirion |
| 027 Second isolated instance: the same night on the original and a patched app side by side, two ledgers, one combined report naming the patch and its proof status; resource use logged per tick | `docs/build-log/027-second-instance.prompt.md` | Tirion |
| 026 SonarQube sort fix; salon night with 15 clients (2+ due in every outage, 5 in healthy hours); a labelled 45-minute rehearsal scenario | `docs/build-log/026-sonar-and-richer-scenario.prompt.md` | Tirion |
| 025 Salon night: real 15-minute ticks, predefined outage schedule, owed/delivered ledger, resumable with missed ticks logged | `docs/build-log/025-salon-night.prompt.md` | Tirion |
| 024 Responses kept in evidence; fake SMTP routing kept across plan reloads (a harness bug behind an ECONNREFUSED); slow case | `docs/build-log/024-response-body-and-smtp.prompt.md` | Tirion |
| 023 SonarQube fixes: deterministic sorts, linear-time redaction scan, fresh default object, tsconfig cursor | `docs/build-log/023-sonar-fixes-3.prompt.md` | Tirion |
| 022, 022b R6 accepts a response that names or counts failed deliveries; part e compares outside calls and recipients, excludes only the app's own backend (reported as information); per-send start times; refused case | `docs/build-log/022-r6-and-part-e.prompt.md`, `022b-narrow-part-e.prompt.md` | Tirion |
| 021 DNS answers for redirected hosts, so the fake SMTP is reachable (no email was delivered in any earlier run) | `docs/build-log/021-dns-redirect.prompt.md` | Tirion |
| 020 Delivery expectations during a fault (other destinations, every recipient), two-recipient fixture, two case files | `docs/build-log/020-delivery-expectations.prompt.md` | Tirion |
| 019 Judge replays every fault kind and compares fault-time deliveries with the original; `rejudge` | `docs/build-log/019-judge-all-faults.prompt.md` | Tirion |
| 018 Reminder retry case files (test data) | `docs/build-log/018-reminder-retry-cases.prompt.md` | Tirion |
| 017 Fixer expectation built from the findings (no fixed sentence), prompt saved per run, stacked replay baseline | `docs/build-log/017-fixer-prompt-from-findings.prompt.md` | Tirion |
| 016 Stacked fixes (`fix --base-patch`), skipped cases logged on resume, leftover cleanup | `docs/build-log/016-stacked-fix-and-resume-log.prompt.md` | Tirion |
| 015 Retry flow and cases (does a retry after the new 502 send twice?), `cases --patch` | `docs/build-log/015-retry-duplicates.prompt.md` | Tirion |
| 014, 014b `replay --from` for newer evidence; macOS realpath test fix | `docs/build-log/014-replay-from.prompt.md`, `014b-test-realpath.prompt.md` | Tirion |
