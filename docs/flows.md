# Local request flows

A file in `flows/<target>/` contains an `id`, a `description`, and ordered `steps`. Each step has an HTTP `method`, origin-relative `path`, `headers`, optional `json` or `form` body (not both), and `auth`. `owner` denotes the made-up owner's session; `none` means no owner credentials. Never save actual session headers. The `${NAME}` strings in the hand-authored service headers are placeholders for harness dummy values, not values to send verbatim. No replay command is implemented.

## Pronto starter requests

Counting distinct nonempty literal `host` values reached by each entry point in `docs/build-log/004-static-map-sample.json` selects `app/api/email/confirm/route.ts` (5), then `app/api/cron/notify/route.ts` (4, first distinct file path on the tie). These are *potential* hosts, not observed calls. The normal clients are the booking service and scheduler respectively. Neither accepts an owner's session. The confirmation uses the adapter's first seeded appointment; the scheduler takes no body. A 401 would not demonstrate healthy execution of either operation.

## Record a fixture session

With the local Pronto fixture running at `127.0.0.1:3130`, run `node bin/bad-night.mjs record --out=flows/pronto/session.json` and browse `http://127.0.0.1:3131`. Use made-up data only. The output must not already exist. Each captured request is saved before it is forwarded, so a recording is not evidence of success. Stop with Ctrl-C. Review the file before sharing: ordinary field values may be personal information. Only `/api/` and URL-encoded form requests are recorded; assets pass through. JSON and URL-encoded bodies are supported, not multipart uploads; the proxy limits requests to 1 MiB. Request headers are not saved. Cookie or Authorization presence becomes `auth: owner`; review this marker for non-browser clients. Dummy values and common credential fields are redacted, not made replayable.
