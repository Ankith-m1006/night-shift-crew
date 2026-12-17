Do NOT commit; Claude Code commits. Do not run a scenario. Keep it small.
1. SonarQube issue: src/bad-night/salon-ledger.mjs line 30, `return result.sort();` in mergeTimes: "Provide a compare function". Use the shared deterministic compare in src/util/order.mjs. Check src/ for any other bare sort.
2. Richer scenario, test data, fixed now before any run:
   - Allow dueRecipients up to 16 (validateScenario and the seed), keeping the seed neutral: every made-up client gets the same channel setup.
   - Rewrite scenarios/pronto/salon-night.json: 14 clients with reminders falling due across the 6.5 h night, at least 2 due inside every outage window and at least 5 in healthy hours, at different ticks. Keep the five outage windows and kinds as they are (Telegram http500 0:45-1:30, WhatsApp timeout 2:00-2:30, Viber refused 3:00-3:15, SMTP reset 4:00-4:20, Telegram slow 5:00-5:30). Choose due times on the 15-minute ticks so each falls clearly inside or outside a window.
   - Add scenarios/pronto/salon-rehearsal.json, labelled "rehearsal" in its name and description: 45 minutes, 15-minute ticks, 4 clients due inside the 45 minutes, one outage (Telegram http500) covering at least 2 due times, and 2 due in healthy time.
   - Each scenario file lists its due times and windows so a reader can check the coverage. Add a test that fails if any outage window covers fewer than 2 due items, or if fewer than 5 are due in healthy time (salon-night.json only).
Run the tests that work inside your sandbox (skip test/isolation.test.mjs). Do not touch README.md or runs/.
