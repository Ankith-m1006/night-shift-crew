You are working in the night-shift-crew repository (Node.js ES modules, Node 20+, no new npm dependencies). Build Bad Night's discovery loop: a flow writer and Breaker v2. Use what already exists:
- src/scout/static-map.mjs: entry points and which outside calls they reach;
- src/harness/*: env, locked server with the edge preload, DB snapshot and restore, table snapshots;
- targets/<name>/adapter.mjs: server command, migrations, neutral seed;
- src/edge/*: faults, fake services, plan files;
- src/judge/observe.mjs and src/judge/evidence-rules.mjs: observations and rules R1 to R9.
Nothing you write may contain hints about where the target is weak. Bad Night finds that out itself.

1. Fix spend accounting first. Tirion's result JSON has usage.turn (the last turn only) and usage.session (the whole run). Everywhere the crew records model spend (src/crew.mjs fixer, and anything new), use usage.session.estimated_usd_micros, falling back to usage.turn only when session is missing. Add a test with a sample result object.

2. Make the limits configurable. crew.config.json "limits" gains maxMinutes, maxUsd, maxModelRuns, faultKinds (default ["timeout","http500","refused","bad_json","rate_limit","slow"]), confirmRuns (default 2) and flowTimeoutMs (default 15000). Each can be overridden per run with command-line flags such as --max-minutes=450. Keep the current values as the defaults; do not raise them.

3. src/bad-night/flows.mjs, the flow writer. For one entry point that reaches at least one outside call (from the static map), Tirion writes a flow at run time: a JSON list of HTTP requests against the running app (method, path, headers, JSON or form body) that exercises that entry point with the seeded made-up data. Use the adapter's fixture summary, which lists ids, emails and so on with no values that matter to security, and the adapter's way to get an authenticated session if the route needs one. Add authSession() to the adapter if needed: sign in the made-up owner with the local backend and return the cookies or headers the app expects.
   - Run Tirion headless (bin from crew.config.json) under the same Fixer-style lock, on a read-only copy of the target source plus a writable output folder. Use --prompt-permission-mode fail-on-ask, a timeout from the remaining time, and --format result-json. Record a model.run entry in the run log with session spend.
   - The prompt gives Tirion: the entry point, its file, the outside calls it can reach, the fixture summary, how to authenticate, and the base URL. It asks for a flow that a real user or client would send, with no attempt to make anything fail.
   - Accept a flow only if a healthy run of it, with the DB restored first, gets no 5xx, reaches the entry point (seen in the server log, or by a 2xx or 3xx response), and makes at least one outside call (seen in the edge call log or the fake services). Allow one retry with the failure fed back. Save accepted flows to runs/<id>/flows/<n>.json, and give each one a stable id.

4. src/bad-night/breaker.mjs, Breaker v2. For each accepted flow, and for each outside host the healthy run actually called, and for each fault kind:
   a. Restore the DB. Healthy observation (the baseline).
   b. Restore the DB. Set a plan that faults only that host with that fault kind. Faulted observation.
   c. Set the plan healthy again, without restoring the DB. Recovery observation of the same flow.
   d. Evaluate with evidence-rules (pass fault.dummySecrets from the harness env).
   e. If anything fired, repeat a to d (confirmRuns - 1) more times, each on a clean DB. A finding is "confirmed" if the same ruleId fires in every repeat, and "flaky" if it fires in only some. If nothing fires, record the pair as "handled well".
   - Save each result to runs/<id>/findings/<flowId>__<host>__<fault>.json: the verdict, the ruleIds, the evidence, and the paths to the raw observations. Log one line per pair to the run log.
   - The faults are never applied by editing app code. Only the plan file changes.
   - Before each pair, check the guard (stop file, time, spend).
   - When every pair has been tried and time is left, keep going: write a new flow for another entry point, or repeat the oldest confirmed findings to re-confirm them. Log which. Never sleep to fill time.

5. bin/bad-night.mjs with subcommands:
   - probe --flows=1 --faults=http500 [--host=<host>]: runs Scout v2, starts the harness, writes N flows and runs the Breaker for the chosen faults, then prints a short table of pairs and verdicts.
   - stop: writes the stop file.
   Log everything to runs/<id>/log.jsonl through RunLog.

6. Tests: the spend fix; limits and flag parsing; the Breaker's confirm, flaky and handled-well logic, tested with a stubbed observe and evaluate (no real server). Run `node --test test/`.

7. Run it once for real: `node bin/bad-night.mjs probe --flows=1 --faults=http500`. It makes 1 or 2 Tirion calls for the flow. Report what happened, whatever the verdict. If it finds nothing, that is a fine result.

Do not touch README.md or the committed runs/2026* folders. Never print a key value. Finish with a short note: the flow chosen, its outside hosts, each pair's verdict, the spend, and anything that did not work.
