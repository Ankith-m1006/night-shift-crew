# Salon night

```
node bin/bad-night.mjs salon --scenario=scenarios/pronto/salon-night.json [--patch=fix.patch] [run-id]
```

Use the same dedicated local Pronto/Supabase stack and pinned target as `bad-night cases`. Reserve the database and target port for this run; do not run cases, fixes, or a second salon concurrently. The target runs under the harness lock with edge interception; all notification destinations are fake. No model runs are involved.

## Scenario file

| Field | Meaning |
| --- | --- |
| `id` | Name of the scenario. |
| `flow` | `flows/pronto/scheduled-notifications.json`; called once per executed tick. |
| `durationMinutes`, `tickMinutes` | Positive whole minutes. The supplied night lasts 390 minutes, with 26 slots beginning at minutes 0, 15, …, 375. There is no call at minute 390. |
| `fixture.dueRecipients` | Number of distinct seeded clients (1–3). |
| `fixture.dueMinutes` | One offset per client, in fixture order. A confirmed appointment enters the target's 23–25 hour reminder window at this offset, not at the time it is first polled. The supplied clients become owed reminders at 0:45, 2:00 and 4:00. |
| `outages` | Sorted, non-overlapping windows with unique `id`, fake `dependency` host, `fault`, `startMinute` (inclusive), and `endMinute` (exclusive). Unlisted time is healthy. |

The plan is chosen at the actual tick time and held for that call. For example, SMTP is reset at 4:00 and 4:15; it is healthy at 4:30. The scheduled window ends at 4:20, not 4:30. The report places deliveries in windows by **receipt time**, not by when the tick started.

`--tick-seconds=N` is for short tests only. A positive integer smaller than the normal interval scales the slot spacing, total duration, due offsets and outage offsets together. It does not accelerate the target's clock, server startup, or dependency timeouts. Choose enough seconds to let a tick finish. The override is saved in `state.json`; the console and Markdown report carry **SHORTENED TICKS: test, not a real night**.

## Stop, resume and read the evidence

Copy the run ID printed at startup. Resume with the same scenario and ID; the saved interval, flow, pinned target and patch are reused. A different interval, scenario or patch is rejected. SIGTERM, SIGHUP and Ctrl-C request a clean stop and report. A crew or run-local `STOP` file stops at a checkpoint (remove it before resuming). macOS uses the same `caffeinate` supervision as cases. SIGKILL or power loss cannot write a final report at the instant of failure: resume to reconcile receipts and regenerate it.

Slots stay anchored to the original start. Missed slots get individual `tick.missed` entries with the scheduled time and observed gap in milliseconds. A request in flight when the process died is **not retried**: its response may be unknown even if a fake accepted a delivery. Do not delete the run's private recovery files between invocations.

Under `runs/<id>/`, `ticks/<slot>.json` records the selected plan and redacted response, edge calls and fake receipts. `log.jsonl` records slot starts, summaries and gaps. `ledger.json` contains one row per owed fixture client, notification type and channel. `owedAt` is eligibility in the DB; `deliveredAt` is the first matching fake receipt (`null` means still owed), `deliveries` lists the receipt times, and `deliveryCount` includes duplicates. A DB deduplication record alone never proves a send. `SALON-REPORT.md` shows delay, duplicates, remaining obligations, and deliveries during and after each outage through the observation cutoff. The fixture tests 24-hour reminders, not every notification type the cron route supports.
