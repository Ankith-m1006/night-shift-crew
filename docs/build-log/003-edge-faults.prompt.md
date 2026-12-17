You are working in the night-shift-crew repository (Node.js ES modules, Node 20+, no build step, no new npm dependencies). Build the network-edge fault layer that Bad Night will use. Bad Night never edits the target app's code. It runs the app normally and makes ONE outside call fail at the network edge, then checks whether the app told the truth, recovered and kept its data right.

Build these pieces in a new folder, src/edge/. Nothing in them may mention any particular target app.

1. src/edge/preload.mjs, loaded into the target's Node server with NODE_OPTIONS="--import <abs path>".
   - Wrap globalThis.fetch, and also http.request, http.get, https.request and https.get, so every outbound HTTP(S) call passes through one function.
   - Record every outbound call as one JSON line, appended to the file named by NIGHT_SHIFT_CALL_LOG: timestamp, method, protocol, host, port, path (no query values), the request body size, the response status (or the error code), duration in ms, whether a fault was applied, and the rule id. Never record header values or bodies; they may hold keys.
   - Read a fault plan from the JSON file named by NIGHT_SHIFT_FAULT_PLAN. Re-read it when its mtime changes, so a running server can be switched between healthy, faulted and healthy again.
     Plan shape: { "redirects": { "<host>": "http://127.0.0.1:<port>" }, "allowHosts": ["127.0.0.1", "localhost"], "rules": [ { "id": "...", "match": { "host": "...", "pathPrefix": "...", "method": "..." }, "fault": "timeout" | "slow" | "http500" | "refused" | "bad_json" | "empty_body" | "rate_limit" | "reset", "delayMs": 0, "afterCalls": 0, "maxFaults": null } ] }
   - What each fault does:
     - timeout: never answer until the caller aborts. Honour AbortSignal, then fail with an AbortError or ETIMEDOUT.
     - slow: answer normally after delayMs.
     - http500: a 500 with a small JSON error body.
     - refused: fail like ECONNREFUSED.
     - bad_json: a 200 with Content-Type application/json and a malformed body.
     - empty_body: a 200 with an empty body.
     - rate_limit: a 429 with a Retry-After header.
     - reset: fail like ECONNRESET.
     - afterCalls: skip that many matching calls before faulting.
     - maxFaults: stop faulting after that many.
   - Safety, with no exceptions: a call to a host that is neither in allowHosts nor in redirects is refused like ECONNREFUSED and logged as "blocked". Nothing real outside this machine is ever contacted. Redirected hosts go to the local fake service, keeping the original host in an x-night-shift-original-host header.
   - When neither NIGHT_SHIFT_FAULT_PLAN nor NIGHT_SHIFT_CALL_LOG is set, the preload does nothing.

2. src/edge/fake-services.mjs: one local HTTP server, started with startFakeServices({ port: 0, logFile }), that stands in for any redirected third-party API.
   - It answers 200 with a small, plausible JSON body ({ "id": "<random>", "ok": true }) to any method and path.
   - It records every received call as a JSON line: timestamp, original host, method, path and body size. With recordBodies: true it also records a SHA-256 of the body, so the Judge can detect duplicates.
   - It returns { url, port, calls(), close() }.

3. src/edge/plan.mjs: helpers to write a plan atomically (temp file and rename), to make one-rule plans, and to make a healthy plan with no rules.

4. tests in test/edge.test.mjs, using node:test. Start a tiny local HTTP server as the pretend upstream, and spawn a child node process with the preload that calls it with fetch and with http.request. Prove that:
   - a healthy call works and is logged;
   - each of the 8 faults behaves as described;
   - a call to an outside host (for example example.com) is blocked and never leaves the machine;
   - a redirected host reaches the fake service with the original host recorded;
   - switching the plan file while the child keeps running changes behaviour without a restart;
   - no header value or body text appears in the call log.
   Keep each test under 5 seconds. For "timeout", use a client AbortSignal of about 300 ms.

5. Run `node --test test/`. Everything must pass, including the tests already there.

Keep the code small, clear and commented where the reason is not obvious. Do not touch README.md or the runs/ folder. Finish with a short note listing the files and any fault you could not make behave exactly as described, and why.
