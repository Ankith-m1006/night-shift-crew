# Local resilience cases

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

Both cases for each route target Telegram, not the local Supabase reads preceding it. For scheduled notifications a linked client must have a reminder due; a healthy HTTP 200 with no call to Telegram does not exercise the case.

Run `node bin/bad-night.mjs cases --dir=cases/pronto` (or add `--only=confirm-appointment-http500`). The runner processes filenames in lexical order, comparing a healthy pass, a faulted pass from restored state, and recovery on that same state. A second clean trial checks stability. See `runs/<id>/cases/<caseId>.json` for the evidence behind the label. Each attempt’s `evidence` lists hosts, fake-service receipts and edge calls for every observed phase. An edge call without a matching receipt shows an attempt, not delivery; an absent phase means there was no observation.
