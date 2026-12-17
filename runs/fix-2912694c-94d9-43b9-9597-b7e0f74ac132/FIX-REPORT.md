# Fix report: confirm-retry-after-http500

Verdict: **not proven**

Evidence: `runs/cases-26bd513f-06ac-4f0c-8cf9-c76b3de7b76c/cases/confirm-retry-after-http500.json`
Target: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188`

[Fixer prompt](fixer.prompt.txt)

Judge d/e original: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188` + `private/base.patch`

Judge d/e fixed: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188` + `fix.patch`

Base patch (original baseline): `runs/fix-46c2b01d-d192-4c70-991e-432aac2c0bb8/fix.patch`

- a. Existing checks on the patched target: pass — all discovered checks passed
- b. New test fails on the original: pass — new assertions failed on original
- c. New test passes with the patch: pass — new tests passed on fixed code
- d. Original finding and fixed recovery replay twice: not proven — Fixed code did not yield “as expected” twice.
- e. Healthy flow preserves outside calls: not proven — Healthy flow did not succeed twice on both versions with matching recorded outside calls.

Fixer note:

> Only email confirmations were recorded, so retrying after a Telegram failure could notify the owner twice. The confirmation route now records successful deliveries by appointment, channel, and recipient role. A later request skips those deliveries and retries only what failed.
> 
> The new regression test reproduces the duplicate on the original code. With the fix, only the failed client delivery is retried after Telegram recovers, and a third request sends nothing. All 51 unit tests pass. Changes are uncommitted.
