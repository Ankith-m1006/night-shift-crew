Morning report. Do NOT commit; Claude Code commits. Do not run salon nights, fixes or rejudges, and make no model calls from the new code.

Add `bad-night morning <salon-run-id>` that reads one finished salon run folder (`runs/<id>/`) and writes `runs/<id>/MORNING-REPORT.md`: the note a person reads with their morning coffee. Use only the run's own files (state.json, log.jsonl, ledger-*.json, ticks/, SALON-REPORT.md if present). Never guess a number: if a value is missing, say "not recorded".

The report must be short (it fits on one screen, about 40 lines), honest and easy to read:
1. One-line headline: what the crew did overnight, in plain words.
2. The night: start and end time (IST), hours, ticks run / planned, missed ticks, and whether `verify-log` would pass (re-check the hash chain in the new code; do not shell out).
3. Score for each version in the run: delivered / owed, and the outages in order with what each version lost (recipient + channel), from the ledgers and the scenario's outage schedule.
4. "Fixed overnight" vs "Still broken": compare the versions honestly. The patch's proof status is the text recorded in the run (for example "NOT PROVEN (rejudge-...)"); repeat it exactly and never upgrade it.
5. "Needs a human today": at most 3 short bullets, from data only (e.g. losses both versions share, replies that hide failures).
6. Footer: run id, log entries, model spend recorded in the run.
Keep the tone friendly but plain; no emojis in the data lines.

Tests with a small stub run folder (two versions, one outage, one missing field): numbers come from the files, a missing value prints "not recorded", a broken hash chain is reported as failed, the proof status is copied exactly.
Then run it on runs/salon-351afa70-ab5b-417e-b84a-30e40c922c1b and print the report.
Run the tests that work inside your sandbox (skip test/isolation.test.mjs). Do not touch README.md, and do not change any other file under runs/ except writing that one MORNING-REPORT.md.
