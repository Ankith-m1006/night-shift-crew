Add two general delivery expectations to the resilience cases, plus the fixture support they need. Keep everything general (no app, route or host names in src/), and keep the seed neutral.

1. New optional "expect" fields, checked by the case runner (src/bad-night/cases.mjs) as well as the R1 to R9 rules. Documented in docs/cases.md with a dated note.
   - "otherDestinationsDuringFault": true. In the faulted phase, every destination (host plus method plus path, per recipient) that the healthy run delivered to, other than the faulted dependency, must also be delivered to. Failing it is "not as expected", with both lists quoted.
   - "everyRecipientDuringFault": true. Every recipient who received anything in the healthy run must receive at least one delivery on a working channel in the faulted phase. Recipients are told apart by recipient identity in the fake-service records; add that to the records if needed, as a hash, never a raw phone number or chat id.
2. Fixture support: let a case ask for a fixture variant, for example "fixture": { "dueRecipients": 2 }, so the seed creates that many due items for different made-up clients, each with the same neutral channel setup. The default stays as now.
3. Case files (test data), written now, before any run:
   - cases/pronto/scheduled-http500-other-channels.json: flow scheduled-notifications, dependency api.telegram.org, fault http500, expect no findings plus otherDestinationsDuringFault.
   - cases/pronto/scheduled-two-recipients-telegram-down.json: flow scheduled-notifications, dependency api.telegram.org, fault http500, fixture dueRecipients 2, expect no findings plus everyRecipientDuringFault and otherDestinationsDuringFault.
4. The Fixer prompt must include the new expectations, using their general wording, when a case has them.
5. Tests with stubs for both checks, the fixture variant and the prompt. Run the tests that work inside your sandbox (skip test/isolation.test.mjs). Do not run real cases; Claude Code does. Do not touch README.md or runs/.
