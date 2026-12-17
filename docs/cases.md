## 17 Dec 2026: email was never delivered in runs before commit 542eab9 (our harness's fault)

Until brief 021 (commit 542eab9, about 23:26), **our harness**, not the app, prevented every email from arriving. The app's mail client looks up the SMTP host in DNS before connecting, and our preload only redirected the connection. Each send failed with `getaddrinfo ENOTFOUND smtp.night-shift.test`, and the fake SMTP listener received nothing.

Affected: every run in `runs/` created before 542eab9. That covers the cases-*, fix-*, replay-* and rejudge-* runs from 17 Dec up to and including `rejudge-f2f0cf7e` and `fix-17876fe8`.

Published claims this touches:
- "the due reminder reached no fake channel in the faulted or recovery run" (scheduled-notifications-timeout, runs d0a207e3 and 1a6aca7c): email could not have arrived in any phase, so for email this was the harness. Telegram, Viber and WhatsApp were still not delivered, and that part stands.
- `fix-17876fe8` answering 503 in its healthy run: caused by the harness, not the fix (see `rejudge-04f90e95`).
- Confirm-route findings (R2, R3, R5) involve Telegram, Viber and WhatsApp, not email, so they are not affected. The original route ignored the email failure anyway.

The runs are kept as they were; this note is the correction.

# Local resilience cases

17 Dec 2026: In addition to a pending or failed database row, R6 accepts a 4xx or 5xx response that names the failed deliveries or gives a positive failed-delivery count. A bare error status, generic failure message, or any 2xx response does not acknowledge a partial failure. Recording successful deliveries is valid; recording an undelivered send as complete or claiming full success with a missing delivery is not. Judge part e compares healthy outside calls and receipts per recipient, including repeated calls to loopback services. It ignores timing and order. DNS lookups stay in the evidence but do not count. Only the backend host and port configured by the harness are excluded; differences there are reported in the proof and fix report without changing the verdict. Earlier verdicts are unchanged.

17 Dec 2026: Two optional delivery expectations supplement R1–R9. With `expect.otherDestinationsDuringFault: true`, every healthy destination outside the faulted dependency (host, method and path **per recipient**) must also have a faulted-phase receipt. With `expect.everyRecipientDuringFault: true`, every recipient reached when healthy, including those reached only through the faulted dependency, needs at least one faulted-phase receipt on a working channel. The channel may differ. Only accepted fake-service sends count, not attempted calls or later recovery. A failure is `not as expected` and quotes the healthy and faulted lists. Receipts identify the same fixture client across channels by a hash, never a raw phone number or chat ID. An unidentified receipt cannot prove a recipient match.

Set `"fixture": { "dueRecipients": 2 }` at case level to prepare due items for distinct made-up clients with identical channel setup. The current seed has three clients (supported count: 1–3); omitting the variant keeps the single due item. Healthy and faulted phases restore the same fixture; recovery continues from faulted state.

17 Dec 2026: R3, the delivery check in R6, and R9 now judge each healthy outside destination rather than requiring a single write. R7 carries forward completed deliveries. For the seeded flows, the fakes map a known provider-specific JSON recipient (up to 64 KiB) or single SMTP envelope recipient to a fixture ordinal; no address or payload is added to the receipt. If the healthy flow sent exactly one notification to that person, a surplus receipt for them counts once even when the fallback provider uses different message bytes. Another person's receipt or an ordinary baseline delivery cannot discharge that obligation. Without a shared fixture identity, cross-channel matching requires identical nonempty HTTP payload hashes. R2 now requires elapsed time above the flow budget: a quick reset is not a hang. Under the timeout fault, `http.request({ timeout })` emits the normal advisory `timeout` event; the application decides whether to abort.

17 Dec 2026: R4 and R7 changed to judge recovery against work still owed, after run eb79586f showed them flagging correct deduplication. That run is kept unedited.

A case is one JSON object at `cases/<target>/<name>.json`. Write the expectation before running it. Each case names exactly one known fake host and one fault; hosts, flows and faults are not discovered at runtime. For example:

```json
{
  "id": "confirm-appointment-http500",
  "flow": "flows/pronto/confirm-appointment.json",
  "dependency": "api.telegram.org",
  "fault": "http500",
  "expect": {
    "rules": "no findings from evidence-rules R1 to R9",
    "recovery": "the same flow succeeds once the dependency is healthy"
  },
  "notes": "Confirmation sends the owner a Telegram message first."
}
```

`id` identifies the report; `flow` is a repository-relative path, not relative to the case. `dependency` is the original hostname routed to the local fake, without scheme, path or credentials. `fault` is a supported edge fault kind. The two expectation strings above are literal. Include an optional integer `expect.maxStatus` only when the route promises an upper bound on the HTTP status under fault. `notes` explains why the flow calls this host.

Pronto case steps use `auth: "service:INTERNAL_API_SECRET"` for the confirmation POST and `auth: "service:CRON_SECRET"` for the scheduler GET. Both routes read an `Authorization: Bearer …` header. The runner takes its value from the harness dummy environment; do not save literal headers, values, or query-string credentials. `auth: "none"` needs no credentials. Recorded `owner` markers are not service credentials and cannot be replayed by this case runner.

`limits.slowFraction` in `crew.config.json` controls the `slow` delay as a fraction of `flowTimeoutMs` (0 to 1, default 0.5).

Both cases for each route target Telegram, not the local Supabase reads preceding it. For scheduled notifications a linked client must have a reminder due; a healthy HTTP 200 with no call to Telegram does not exercise the case.

Run `node bin/bad-night.mjs cases [run-id] --dir=cases/pronto` (omit the optional ID to generate one). Use `--only=confirm-appointment-http500` to select a case or `--max-minutes=60` to change a new run’s deadline. Reusing the same ID resumes the original deadline and skips completed cases in the current pass. After each complete pass the runner starts the next one immediately while time remains. The latest report stays at its usual path; superseded reports are retained under `cases/pass-<n>/`. Interrupting the runner stops its server and restores the pre-fixture database before exit. The runner processes filenames in lexical order, comparing a healthy pass, a faulted pass from restored state, and recovery on that same state. A second clean trial checks stability. See `runs/<id>/cases/<caseId>.json` for the evidence behind the label. Each attempt’s `evidence` lists hosts, fake-service receipts, edge calls, DB changes and a redacted server log excerpt for every observed phase. An edge call without a matching receipt shows an attempt, not delivery; an absent phase means there was no observation.
