Test data only, no code changes. Write two JSON files in the existing formats (see docs/flows.md and docs/cases.md and the existing confirm-retry files):
1. flows/pronto/scheduled-notifications-retry.json: the same request as flows/pronto/scheduled-notifications.json, sent twice in a row, as a scheduler would on its next tick.
2. cases/pronto/scheduled-retry-after-timeout.json and cases/pronto/scheduled-retry-after-http500.json: dependency api.telegram.org, fault timeout or http500, the new flow. expect: no findings from R1 to R9, noRepeatDeliveries true (as in the confirm-retry cases), recovery: the same flow succeeds once the dependency is healthy. Notes: one line each.
Write nothing else. Do not run any cases. Do not touch README.md or runs/.
