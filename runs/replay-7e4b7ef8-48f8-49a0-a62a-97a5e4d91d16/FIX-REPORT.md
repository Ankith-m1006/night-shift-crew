# Fix report: confirm-appointment-timeout

Verdict: **fixed and proven**

Evidence: `runs/cases-1a6aca7c-56bc-45b1-baac-68523bb59bba/cases/confirm-appointment-timeout.json`
Target: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188`

Parts a–c and Fixer note reused from: `runs/fix-46c2b01d-d192-4c70-991e-432aac2c0bb8`. Only d–e were rerun.

- a. Existing checks on the patched target: pass — all discovered checks passed
- b. New test fails on the original: pass — new assertions failed on original
- c. New test passes with the patch: pass — new tests passed on fixed code
- d. Original finding and fixed recovery replay twice: pass — Both original attempts reproduced the findings and both fixed attempts were as expected.
- e. Healthy flow preserves outside calls: pass — All four healthy runs succeeded with matching outside calls.

Fixer note:

> Telegram sends had no timeout, and `/api/email/confirm` ignored their failure results. Each Telegram send now aborts after three seconds. The route continues attempting other notifications and returns HTTP 502 with the failed deliveries instead of claiming success.
> 
> A new Vitest regression stalls both owner and client Telegram sends and verifies that both are aborted and reported before the 15-second deadline. It failed on the original code; all 50 unit tests pass with the fix. Changes are uncommitted.
