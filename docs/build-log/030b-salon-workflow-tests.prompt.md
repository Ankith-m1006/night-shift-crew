Tests for the salon workflow. Do NOT commit; Claude Code commits. Do not change any file under src/ (if a test shows a real bug, stop and describe it instead), do not run real salon nights, do not touch README.md or runs/.

src/bad-night/salon-workflow.mjs (runSalonWorkflow) now runs the salon night as an Omega workflow: one tool step per tick slot plus `close`, a checkpoint file `runs/<id>/checkpoint.json` and a `workflow.checkpoint` log entry after every step, and `workflow.resumed` when a checkpoint exists. runSalon (src/bad-night/salon.mjs) gained `untilSlot` and `harnessCache`. runSalonWorkflow accepts `now` and `sleep` for tests. A failed step re-throws the step's original error.

Add test/salon-workflow.test.mjs, reusing the stub-run and stub-harness style of test/salon.test.mjs (fake clock and sleep, short ticks, no network, no child processes):
1. A short night (4 slots) runs to the end through runSalonWorkflow: one `workflow.checkpoint` per tick step and for close, `salon.finished` logged once, the harness opened once and closed once, 4 `tick.finished`.
2. Interrupt: abort the signal while slot 2 is running (or throw from the stub harness on slot 2), then run runSalonWorkflow again on the same run with a new harness and a clock moved past slot 2: `workflow.resumed` is logged, ticks 0 and 1 are not run again (the stub records each run), the slot that passed is `tick.missed`, the night finishes.
3. A step that throws StopRequested makes runSalonWorkflow reject with that same StopRequested instance.
4. runSalon with `untilSlot:1` returns {done:false} and does not close the harness.
Run `node --test test/` except test/isolation.test.mjs and print the results.
