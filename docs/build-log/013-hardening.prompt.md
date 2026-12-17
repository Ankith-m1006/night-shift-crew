You are working in the night-shift-crew repository. Harden the resilience case runner before any long unattended run. These come from a read-only review of commit 8a18869. Fix each one in code, with a test where it can be tested without the real target. Do not rerun the real cases in this brief.

Must fix before a long run:
1. Fixture time window: the seed creates its due item once, about +24 h from seeding, but scheduled flows only pick up items due 23 to 25 h ahead, so an hour later scheduled cases "could not run healthy". Seed the time-dependent fixture rows per case, relative to that case's start, not once per run. Keep the seed neutral.
2. Unattended safety:
   - Let a cases run take a run id and resume it: skip cases that already have a stored result.
   - Make the time limit configurable through the existing limit flags.
   - Handle SIGINT, SIGTERM and SIGHUP: stop the server, restore the DB, write a "run.interrupted" log line, then exit.
   - Never leave the server holding its port after a kill: track its PID in the run folder and clean it up on the next start.
   - Give every docker or DB command a timeout.
   - Keep the Mac awake during a run with `caffeinate -i -w <pid>` (by absolute path) and record that in the log.
   - When all cases are done and time remains, repeat the cases in file order to re-confirm them, never sleep, and log each pass number.
3. Never let a database dump stay in a committed folder: put dumps under .cache/ or the run's private folder (already git-ignored) and delete them at the end of a run.
4. Fake services: a Viber-style API reports success with "status": 0 in its JSON reply, so a fake reply without it reads as a failure to the app. Make the fake service's reply body configurable per original host in the plan, keep a neutral default, and give the Viber host a reply with "status": 0. Do the same check for every host in the static map whose client code checks a success field, and give each the minimal success shape its client code expects. Read the client code only to learn the reply shape.

Rules and runner:
5. R3, R9 and part of R6 only work when the healthy run made exactly one outside write. Generalise them to flows that write to several channels: judge per destination, and treat delivery through a fallback channel as a delivery of that logical message. R7 must not fire when the same logical message reached the user through another channel. Add sample-app tests for a multi-channel handler with a working fallback (no finding) and one without a fallback (finding).
6. An infrastructure error during a phase (Docker, DB restore, harness) must become "could not run" with the error kept and redacted, never "not as expected".
7. Pass the fake service's upstream error body to R8 (upstreamBody). Keep edge calls, fake-service calls, DB changes and the server log excerpt in each case report, not only the findings.
8. Faults on node http: honour http.request({ timeout }) under the timeout fault (emit "timeout" as Node does), so an app that sets a timeout is not reported as hung. A fast connection reset must not count as a hang: R2 should need the elapsed time to exceed the budget, not just an incomplete response.
9. The "slow" fault should delay by a configurable fraction of the flow budget (default 50%), not the whole budget.

Write a dated note at the top of docs/cases.md describing the rule changes in 5 and 8. Run `node --test test/`. Do not touch README.md or the runs/ folders.
