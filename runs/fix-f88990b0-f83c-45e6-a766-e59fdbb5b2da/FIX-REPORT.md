# Fix report: scheduled-two-recipients-telegram-down

Verdict: **not proven**

Evidence: `runs/cases-471cd5de-9132-46f0-87c9-6a620bc8ee6a/cases/scheduled-two-recipients-telegram-down.json`
Target: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188`

[Fixer prompt](fixer.prompt.txt)

Judge d/e original: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188` + `private/base.patch`

Judge d/e fixed: `78ae2ba4a673e2f4ff965ca4d65b78d6a5489188` + `fix.patch`

Base patch (original baseline): `runs/fix-f7830274-b4b4-4b83-b826-43fe80873d30/fix.patch`

- a. Existing checks on the patched target: pass — all discovered checks passed
- b. New test fails on the original: pass — new assertions failed on original
- c. New test passes with the patch: pass — new tests passed on fixed code
- d. Confirmed repair and fault-time deliveries and findings across all faults: not proven — Input does not confirm the same application findings twice.
  - http500: not proven — No comparison recorded; original: []; fixed: []
  - timeout: not proven — No comparison recorded; original: []; fixed: []
  - reset: not proven — No comparison recorded; original: []; fixed: []
  - refused: not proven — No comparison recorded; original: []; fixed: []
  - slow: not proven — No comparison recorded; original: []; fixed: []
  - bad_json: not proven — No comparison recorded; original: []; fixed: []
  - empty_body: not proven — No comparison recorded; original: []; fixed: []
  - rate_limit: not proven — No comparison recorded; original: []; fixed: []
- e. Healthy flow preserves outside calls: not proven — Input does not confirm the same application findings twice.

Fixer note:

> A Telegram 500 could leave the owner unnotified even when their WhatsApp number was configured. The cron now uses owner WhatsApp when Telegram fails and Viber cannot deliver. Client deliveries continue, and the failed Telegram delivery remains retryable.
> 
> The new regression test failed before the fix and now confirms that both recipients receive WhatsApp messages during the outage and only Telegram is retried after recovery. All 53 unit tests and the TypeScript check passed. Changes are uncommitted.
