Small changes. Do NOT commit; Claude Code commits. Do not run real cases.
1. Keep each phase's response (status and body, truncated to 4 KB, with any dummy key value redacted) in the case evidence. Today the saved evidence has no response field.
2. Run rejudge-bc7b516b-50cb-49b0-a8fc-b82c3ed3f19c shows, under fault "slow", an ECONNREFUSED to a loopback address during the recovery phase. Find out from the code whether the harness closes or restarts the fake SMTP listener (or another fake) between phases, or before slow sends from the faulted phase have finished. If the harness is at fault, make the fakes stay up until every phase's in-flight sends have settled, and add a test. If it is not the harness, say what it is in your final note.
3. Test data: cases/pronto/scheduled-two-recipients-slow.json, the same as scheduled-two-recipients-telegram-down.json but with fault "slow".
Run the tests that work inside your sandbox (skip test/isolation.test.mjs). Do not touch README.md or runs/.
