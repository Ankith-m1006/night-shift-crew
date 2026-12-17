# Fix report: scheduled-notifications-timeout

Verdict: **fixed and proven**

Evidence: `runs/cases-1a6aca7c-56bc-45b1-baac-68523bb59bba/cases/scheduled-notifications-timeout.json`
Target: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188`

[Fixer prompt](fixer.prompt.txt)

Judge d/e original: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188` (no patch)

Judge d/e fixed: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188` + `fix.patch`

- a. Existing checks on the patched target: pass — all discovered checks passed
- b. New test fails on the original: pass — new assertions failed on original
- c. New test passes with the patch: pass — new tests passed on fixed code
- d. Original finding and fixed recovery replay twice: pass — Both original attempts reproduced the findings and both fixed attempts were as expected.
- e. Healthy flow preserves outside calls: pass — All four healthy runs succeeded with matching outside calls.

Fixer note:

> Telegram sends had no timeout, and cron claimed each notification before delivery. A stalled send could exhaust the 15-second budget and leave a claim that blocked recovery.
> 
> Cron now bounds Telegram calls, releases the failed claim, and returns `503` without counting the notification as sent. A retry within the reminder window can then deliver it.
> 
> The new Vitest regression failed on the original code and now verifies a timely response, successful delivery after recovery, and no repeat on the next run. All 50 unit tests passed. Changes are uncommitted.
