You are working in the night-shift-crew repository (Node.js ES modules, Node 20+, no new npm dependencies). Build a dependency-failure test runner for PREDEFINED flows. This is the narrower version you offered after brief 007. No model writes probes at run time. The flows are fixed files, written ahead of time or recorded from a person's normal session. The runner replays each one while one outside dependency misbehaves, and reports how the app copes.

Everything runs on this Mac against a local copy of the app, with fake outside services and dummy keys. The edge preload refuses any non-loopback connection. Use what exists:
- src/harness/*: env, a locked server with the preload, DB snapshot and restore, table snapshots;
- src/edge/*: plans, faults and fakes;
- src/judge/observe.mjs and evidence-rules.mjs;
- src/scout/static-map.mjs;
- targets/<name>/adapter.mjs.

1. Flow file format, documented in docs/flows.md. A flow is JSON: { "id", "description", "steps": [ { "method", "path", "headers", "json" | "form", "auth": "owner" | "none" } ] }. "auth": "owner" means the runner adds the made-up owner's session from the adapter (add adapter.authSession() if it is missing: sign in the made-up owner on the local backend and return the cookies or headers the app expects). Flows live in flows/<target>/*.json in this repo.

2. src/bad-night/recorder.mjs and `bin/bad-night.mjs record --out=flows/<target>/<name>.json`: a small recording proxy in front of the running app. A person uses the app normally in a browser through the proxy. It saves the API and form requests, not static assets, as a flow file. Strip cookie and authorization values (replace them with "auth": "owner") and any value equal to a dummy key.

3. Two starter flows for the current target, in flows/pronto/. Each one is something an ordinary user of the app does day to day, chosen by this general rule: take the two entry points from the static map that reach the most distinct outside hosts. On a tie, use the order of their file paths. Read the route code only to get the request shape right. Each flow must be what a real user or client would send, with no attempt to make anything fail. Record in docs/flows.md which entry points the rule picked and why.

4. src/bad-night/runner.mjs: the runner. Input: flow files, fault kinds (from limits.faultKinds), confirmRuns, flowTimeoutMs, and a seed. For each flow:
   a. Restore the DB, then do a healthy run. Skip a flow that fails while healthy (any 5xx or a network error), and log why.
   b. Find the outside hosts the healthy run actually called, from the edge call log and the fake services.
   c. Build the list of (host, fault kind) pairs and shuffle it with the seed. Log the seed and the order.
   d. For each pair: restore the DB, run the baseline; restore the DB, set a plan that faults only that host with that kind, run faulted; set the plan healthy again without restoring the DB, then run recovery. Evaluate with evidence-rules, passing fault.dummySecrets.
   e. If any rule fired, repeat d (confirmRuns - 1) more times, each on a clean DB. A finding is "confirmed" when the same ruleId fires every time, and "flaky" when it fires only some of the time. If nothing fired, record "handled well".
   f. Write runs/<id>/findings/<flowId>__<host>__<fault>.json with the verdict, ruleIds, evidence and paths to the raw observations. Append one line per pair to the run log through RunLog.
   - Check the run guard (stop file, time, spend) before every pair.
   - When all pairs are done and time remains, re-run the oldest confirmed or flaky pairs to re-check them, and log that. Never sleep to fill time.

5. `bin/bad-night.mjs test --flows=flows/pronto --faults=http500 [--seed=N] [--limits flags]`: starts the harness, runs the runner, stops the harness and prints a table: flow, host, fault, verdict, rules.

6. Tests with a stubbed harness, observe and evaluate (no real server): healthy-failure skip, the seeded order is stable, the confirm, flaky and handled-well logic, the guard stop, and recorder value stripping. Run `node --test test/`.

7. Run it once for real: `node bin/bad-night.mjs test --flows=flows/pronto --faults=http500 --seed=1`. Report what happened exactly, including "handled well" results or a flow that would not run healthy.

Do not touch README.md or the committed runs/2026* folders. Never print a key value. Finish with a short note: the flows chosen, the hosts called, each pair's verdict, and anything that did not work.
