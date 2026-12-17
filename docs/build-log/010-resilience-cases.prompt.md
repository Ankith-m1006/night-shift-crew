You are working in the night-shift-crew repository (Node.js ES modules, Node 20+, no new npm dependencies). After brief 009 you offered to help with "a hand-authored flow, one explicitly named fake dependency, and a specific expected response or recovery condition". This brief asks for exactly that and nothing more. There is no automatic discovery of hosts or faults: every case is written by hand in a file before anything runs.

Context: everything runs on this Mac against a local copy of an MIT-licensed app (Pronto), using fake outside services and dummy keys. The edge preload refuses every non-loopback connection. The existing pieces are:
- src/harness/*: a locked server with the preload, DB restore and table snapshots;
- src/edge/*: plans, faults, fakes;
- src/judge/observe.mjs and evidence-rules.mjs;
- flows/pronto/*.json;
- targets/pronto/adapter.mjs.

1. Case file format, in docs/cases.md. File: cases/<target>/<name>.json, with { "id", "flow": "<flow file>", "dependency": "<the one fake outside host>", "fault": "<one of the edge fault kinds>", "expect": { "rules": "no findings from evidence-rules R1 to R9", "maxStatus": optional, "recovery": "the same flow succeeds once the dependency is healthy" }, "notes" }. Whatever "expect" says has to be correct, ordinary behaviour, written before the case is ever run.

2. Make the two starter flows in flows/pronto/ runnable. Both need service credentials (CRON_SECRET or INTERNAL_API_SECRET). The harness sets these to dummy values, so let a flow step say "auth": "service:<ENV_NAME>", and have the runner send the dummy value the way the route expects (read the route code for the header name). Then hand-write a small set of cases in cases/pronto/, at most 6. For each starter flow, take the outside dependency its route code calls first and give it two cases: fault http500, and fault timeout. Write a 1-line note per case saying why that dependency is in the flow.

3. src/bad-night/cases.mjs and `bin/bad-night.mjs cases --dir=cases/pronto [--only=<id>]`. For each case in the file, in file order:
   - restore the DB and run the flow healthy (if that fails, report the case as "could not run healthy" and move on);
   - restore the DB, apply that case's single fault to that case's dependency, run the flow;
   - set the plan healthy, run the flow again for recovery;
   - compare against "expect" using evidence-rules;
   - run the case a second time on a clean DB, to tell a stable result from a flaky one.
   Report per case: "as expected", "not as expected" (with the rule ids and quoted evidence), "flaky", or "could not run healthy". Write runs/<id>/cases/<caseId>.json and one RunLog line per case. Check the run guard (stop file, time, spend) before each case.

4. Tests with a stubbed harness: the result labels, the second-run stability check and the guard stop. Run `node --test test/`.

5. Run it once for real: `node bin/bad-night.mjs cases --dir=cases/pronto`. Report each case's result exactly as it came out.

Do not touch README.md or the committed runs/2026* folders. Never print a key value. Finish with a short note listing the cases and their results.
