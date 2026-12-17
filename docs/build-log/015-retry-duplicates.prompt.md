One check before the confirm-timeout fix (runs/fix-46c2b01d…/fix.patch) can be called finished. With the fix, the confirmation route returns 502 listing the failed deliveries. A normal client may then retry. A retry must not send again the messages that already went through on other channels.

1. Write a flow, flows/pronto/confirm-appointment-retry.json: the same request as confirm-appointment.json, sent twice in a row, as a client would after an error.
2. Write a case, cases/pronto/confirm-retry-after-timeout.json: dependency api.telegram.org, fault timeout, the new flow. expect: no findings from R1 to R9; in particular no duplicated work (R5) on any channel. Then a matching case with fault http500. Write the expectations before running anything.
3. Make `node bin/bad-night.mjs cases --dir=cases/pronto --only=<id>` able to run a case against a fix patch: add `--patch=<path to fix.patch>`, applied to the workspace before the server starts, exactly as the replay does. Add a test with stubs.
4. Run the tests that work inside your sandbox. Do NOT run the real cases; Claude Code will. Do not touch README.md or runs/.
