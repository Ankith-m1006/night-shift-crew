You are working in the night-shift-crew repository (Node.js ES modules, Node 20+, no new npm dependencies). Write the evidence rules that decide whether a web app handled one failing outside service well. They must be general. Nothing in them may refer to any particular app, route, table or service name. This brief is committed before the rules are first used, so they cannot be shaped to fit a result.

What the rules judge. For one flow (an HTTP request or a short sequence of requests to the app) we have two observations:
- a HEALTHY run, with every outside service working;
- a FAULTED run, where one outside service misbehaved (timeout, slow, http500, refused, bad_json, empty_body, rate_limit, reset). We may also have a RECOVERY run: the same flow repeated after the service works again.
Each observation holds:
- response: status, a few headers (content-type, location), the body (truncated to 64 KB), and the elapsed ms. Record a sequence for multi-step flows.
- outsideCalls: the call-log lines from the edge preload and the fake services' received-call lines, both for the faulted service and for every other one.
- dbBefore and dbAfter: row counts per table, plus the set of rows (ids and an updated_at or content hash) that were added, changed or removed. Compute it with a generic snapshot of every table in the app's schema; no table names are hard-coded.
- serverLog: stderr and stdout lines from the app process in that window, and whether the process was still alive afterwards.
- flowTimeoutMs: the time budget for the flow.

Write src/judge/evidence-rules.mjs, exporting evaluate({ healthy, faulted, recovery, fault }). It returns a list of findings, each with: ruleId, severity (high, medium or low), a one-sentence claim, and the exact evidence fields that prove it, quoting values. If no rule fires, it returns an empty list, which means "handled well". Rules:

R1 crash: the app process died, or the server log shows an uncaught exception or unhandled rejection during the faulted run.
R2 hang: the faulted response took longer than flowTimeoutMs, or never came. This one fires only if the healthy run finished well inside the budget (under half of it).
R3 false success: the faulted run reported success while the action it stands for did not happen. That means a 2xx (or a redirect to a success page) with a body that does not admit a problem, while the healthy run's outside call to that same service, which the action needed, failed or never completed in the faulted run. Use the healthy run to learn which outside calls the action makes. "Admits a problem" means a status of 4xx or 5xx, or a body or JSON field that says error, failed, not sent, retry or pending. Keep the matching general and case-insensitive.
R4 lost work: the healthy run added or changed rows that the user asked for, but in the faulted run they are missing, while the response claimed success (2xx with no admitted problem).
R5 duplicated work: in the faulted or recovery run, the same logical write happened more than once. That means rows added that are identical apart from ids and timestamps, or the same outside call made twice with the same body hash (from the fake service's records) when the healthy run made it once.
R6 inconsistent state: the faulted run left a partial write. The app changed some rows the healthy run also changes, but not others, and nothing marks the record as pending or failed. Example of the general pattern: a row is marked "sent" or "confirmed" or similar while the matching outside call failed.
R7 no recovery: the recovery run, after the service is back, still fails or still shows the problem, while the healthy run worked.
R8 leaked error detail: the faulted response body shows a stack trace, an internal file path, a raw upstream error body, or an env var value. Detect values with a list of secret-looking patterns and the dummy keys the crew set, passed in as fault.dummySecrets.
R9 silent swallow: the response and the database look the same as the healthy run, but the outside call failed and the server log has no line mentioning the failure. Severity low. This is only a finding if the outside call was the purpose of the action, measured as in R3.

Every rule has to be conservative. When the evidence is ambiguous, do not fire; record a "note" instead. A finding without quoted evidence is not allowed.

Write test/evidence-rules.test.mjs with a tiny sample app in the test, a node:http server. It has an in-memory "database" (a JS Map exposed for snapshots) and one outside call that goes to a local fake service through the real edge preload (src/edge). It has two handlers that do the same job, "save a note, then notify a webhook":
- correct handler: saves the note as pending, calls the webhook, marks it sent on success, and on failure keeps it pending and returns 502 with a JSON error.
- broken handler: saves the note as sent first, calls the webhook, and on failure still returns 200 {"ok":true}. When the call times out it never responds, and it posts the note twice when retried.
For the faults http500, refused, timeout and bad_json, assert:
- the correct handler produces NO findings;
- the broken handler produces the expected findings (R3 and R6 on http500 and refused, R2 on timeout, R5 on the retry case), each with quoted evidence.
Also assert that a healthy-vs-healthy comparison produces no findings for either handler. Build the observations with a small helper, src/judge/observe.mjs, that drives one flow against a running app and collects the evidence above. Later the real Breaker will reuse it, so write it for general use: base URL, a list of requests, a db snapshot function, the call-log file and the fake-service log are its inputs.

Run `node --test test/`; everything must pass. Do not touch README.md or the runs/ folder. Finish with a short note on each rule's exact conditions as written, and any rule you could not make reliable.
