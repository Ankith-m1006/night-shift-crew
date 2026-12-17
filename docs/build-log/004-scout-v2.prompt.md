You are working in the night-shift-crew repository (Node.js ES modules, Node 20+, no new npm dependencies). Two parts.

PART A: close the raw-socket gap in src/edge/.
The preload wraps fetch and http(s), but a library can open TCP or TLS directly (for example an SMTP mail client, or a Postgres driver). Wrap net.connect, net.createConnection, tls.connect and net.Socket.prototype.connect too:
- A socket to a loopback address (127.0.0.0/8, ::1, localhost) is allowed, subject to the fault plan.
- Any other destination is refused like ECONNREFUSED and logged as "blocked", exactly like the HTTP path. Never resolve a DNS name to decide; a name that is not localhost is blocked.
- Apply the same plan rules to sockets, matched by host and port: timeout (hold the socket open and send nothing), refused, reset (destroy with ECONNRESET), and slow (delay the connect). HTTP-only faults do not apply to raw sockets.
- Add a "redirects" entry form "host:port" -> "127.0.0.1:port" for raw sockets. With it, a mail client aimed at a made-up SMTP host reaches a local fake SMTP listener instead.
- Add a minimal fake SMTP listener to src/edge/fake-services.mjs (startFakeSmtp({ port: 0, logFile })). It speaks enough SMTP to accept one message: 220, EHLO/HELO 250, MAIL/RCPT 250, DATA 354, then "." 250, QUIT 221. It records the time, the envelope recipient count, the size and a SHA-256 of the message body, and never the body itself.
- Tests in test/edge.test.mjs: an outside socket is blocked, a loopback socket works, a redirected SMTP send through the fake works, and each socket fault behaves as described.

PART B: Scout v2, a static map of a target app's outside calls. Put it in src/scout/static-map.mjs, generic for any Node/TypeScript web app, with no knowledge of any particular app.
Input: a folder holding the target's source tree. Output: a JSON-able object with:
- outsideCalls: every place in the source that can reach a service outside the process. That means fetch( or axios calls; http/https.request; SDK clients constructed with new X( or createX( from known packages such as @supabase/supabase-js, @supabase/ssr, nodemailer, resend, stripe, twilio, openai, @aws-sdk/*, pg, redis and ioredis; and string literals of absolute http(s) URLs. For each: file, line, kind, the package or URL host when known, and any process.env.NAME the call site or its module reads.
- hosts: the distinct external hosts found in URL literals (not localhost), and the env var names that look like service URLs, keys or tokens (from code and from a .env.example if present). These become the fake-service redirects and dummy keys; no values are read.
- entryPoints: the ways in. For Next.js that means app/**/route.(ts|js) files with their exported HTTP methods, files with "use server" (server actions) and their exported functions, and pages/api/** files. For Express-style apps, app.get/post/put/patch/delete(...) and router.*(...) calls, with paths. Add cron or job entry points if a vercel.json, a cron config, or a route under a "cron" path exists.
- reach: for each entry point, the outside calls it can reach through its imports, transitively and up to depth 4. Resolve relative imports and tsconfig path aliases. Read tsconfig.json with the comment-stripping scanner that already exists in src/crew.mjs; move it into a small shared module if that helps.
Use plain text scanning and the existing import resolution style. No TypeScript compiler, no new dependencies. Comments and strings must not cause false import matches where that is easy to avoid.

Tests in test/scout-static.test.mjs: build a tiny sample app in a temp folder. Give it 2 route files, one server action, one module calling fetch to https://api.example-service.test/v1/send, one using nodemailer, and one with no outside calls. Assert the outsideCalls, hosts, entryPoints and reach exactly.

Also run the static map once against the real target source at .cache/target/<commit> (from crew.config.json), and save it as docs/build-log/004-static-map-sample.json so it can be reviewed. Then run `node --test test/`; everything must pass.

Do not touch README.md or the runs/ folder. Finish with a short note: the counts found in the real target (outside calls, hosts, entry points), and anything the scanner cannot see.
