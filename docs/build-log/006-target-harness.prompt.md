You are working in the night-shift-crew repository (Node.js ES modules, Node 20+, no new npm dependencies). Build the harness that runs the target app for Bad Night. The app runs normally and untouched, every outside service is fake, and each run starts from a clean database. Keep the generic parts generic. Anything that only fits the current target goes in a target adapter folder, targets/<name>/, and the adapter must not contain any hint about where the target might be weak.

The current target is a Next.js app ("pronto" in crew.config.json) that uses a local Supabase stack, already running on this Mac: API http://127.0.0.1:54321, Postgres on 127.0.0.1:54322, started with the Supabase CLI and Docker via Colima. Its source is at .cache/target/<commit> (src/target.mjs has ensureSource, ensureDeps and makeWorkspace). Its .env.example lists the variables it reads.

1. src/harness/env.mjs, generic. Build the env for the app's server from the target's .env.example variable names and the static map (src/scout/static-map.mjs, its hosts.env list):
   - Variables for the local backend (Supabase URL, anon and service keys, database URL) come from an adapter function. For Supabase, run `supabase status -o env` in the folder holding the supabase config (ask the adapter for it) by absolute path, with a fixed PATH. Never print or log their values.
   - Every other key, token or secret variable gets a made-up dummy value: "nsdummy-<VARNAME>-<8 random hex>". Return the list of dummy values, so the evidence rules can detect them leaking (fault.dummySecrets).
   - Variables for a mail server host point at a made-up host such as smtp.night-shift.test, with the port from .env.example or 587. The preload's socket redirects send that host to the fake SMTP listener.
   - URL variables for the app itself point at the harness's own base URL.
   - Telemetry off: NEXT_TELEMETRY_DISABLED=1.
2. src/harness/server.mjs, generic. Start the target's dev server (the adapter gives the command, such as `next dev -p <port>`) from a workspace:
   - NODE_OPTIONS="--import <abs src/edge/preload.mjs>", with NIGHT_SHIFT_FAULT_PLAN and NIGHT_SHIFT_CALL_LOG set.
   - Run it inside the same shell lock as the rest of the crew: Omega LocalSandbox with confineShell "required". Read node_modules/@future-agi/omega-core/dist/sandbox.d.ts for a way to start a long-running process under the lock. If Omega has none, use macOS sandbox-exec with an equivalent profile: write only in the workspace and its temp folder, and deny the crew's private run folders. Explain the choice in a comment.
   - Wait for a health URL from the adapter. Capture stdout and stderr to files. Expose stop(), alive(), and logLines since a mark.
   - The plan starts healthy. Its redirects send every external host from the static map to the fake HTTP service, and the SMTP host to the fake SMTP listener. allowHosts holds loopback only. Any other outbound call is blocked and logged.
3. src/harness/db.mjs, generic for Postgres in Docker. Snapshot and restore the whole database so every run starts clean:
   - After migrations and seeding, dump the database once with pg_dump inside the database container: docker exec, docker found by absolute path, the container name from the adapter. Restore it before every observation (pg_restore --clean --if-exists, or drop and recreate schemas, whichever is reliable).
   - Add a generic table snapshot for the evidence rules: row counts per table in the app's schemas, plus, per row, an id and a content hash. Table names are discovered from information_schema, never hard-coded.
4. targets/pronto/adapter.mjs: the only target-specific code. It exports:
   - the dev server command, the port and the health URL;
   - where the Supabase config folder is (the env var NIGHT_SHIFT_SUPABASE_DIR, defaulting to ~/night-shift-smoke/pronto);
   - the database container name (find it with `docker ps` by its supabase_db_ prefix);
   - how to apply migrations (the target's own scripts/migrate.js with DATABASE_URL);
   - a seed(). It creates made-up data only, the same neutral way for every channel the schema supports: a business owner user, a business with made-up contact details and dummy settings for every notification channel the schema has columns for, staff, services, a few clients each with made-up email, phone and chat IDs for every channel, and a few appointments. Use @supabase/supabase-js from the target's installed dependencies and the local keys. Do not pick or favour any channel or feature.
5. A script, bin/harness-check.mjs, that does this once and prints a short summary:
   - make a workspace, start fakes and the server, check health;
   - make one plain healthy request to the health URL and one to the app's home page;
   - snapshot the DB, restore it, snapshot again and show the two are equal;
   - stop everything;
   - show the call log, including a count of blocked outside calls, which should be 0 or explained.
   Run it and make it pass.
6. Tests in test/harness.test.mjs for the generic parts that do not need the real target: env building from a sample .env.example, dummy values, and plan redirects from a sample static map.

Run `node --test test/` and bin/harness-check.mjs. Do not touch README.md or the runs/ folder. Never print a key value. Finish with a short note: how the server is locked, how long a DB restore takes, and anything you could not do.
