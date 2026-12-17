# Fix report: confirm-retry-after-http500

Verdict: **not proven**

Evidence: `runs/cases-26bd513f-06ac-4f0c-8cf9-c76b3de7b76c/cases/confirm-retry-after-http500.json`
Target: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188`

Base patch (part b baseline): `runs/fix-46c2b01d-d192-4c70-991e-432aac2c0bb8/fix.patch`

- a. Existing checks on the patched target: pass — all discovered checks passed
- b. New test fails on the original: pass — new assertions failed on original
- c. New test passes with the patch: pass — new tests passed on fixed code
- d. Original finding and fixed recovery replay twice: not proven — Original did not reproduce the confirmed findings twice with the specified fault.
- e. Healthy flow preserves outside calls: pass — All four healthy runs succeeded with matching outside calls.

Fixer note:

> The Telegram sender checked the response body before the HTTP status. It could wait unnecessarily or report success after an HTTP 500. It now stops reading immediately on HTTP errors, so the confirmation route returns 502 and identifies the failed notification. The existing three-second timeout still covers stalled sends.
> 
> A new Vitest regression reproduced the original false 200 and verifies that a later confirmation can succeed. All 51 unit tests pass. Changes are uncommitted.
