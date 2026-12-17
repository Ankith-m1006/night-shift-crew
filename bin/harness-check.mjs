#!/usr/bin/env node
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CREW_ROOT, loadConfig } from '../src/run.mjs';
import { ensureSource, ensureDeps, makeWorkspace } from '../src/target.mjs';
import { startFakeServices, startFakeSmtp } from '../src/edge/fake-services.mjs';
import { staticMap } from '../src/scout/static-map.mjs';

import { buildEnv } from '../src/harness/env.mjs';
import { buildPlan, startServer } from '../src/harness/server.mjs';
import { dumpDatabase, restoreDatabase, snapshotTables } from '../src/harness/db.mjs';
import { writePlan } from '../src/edge/plan.mjs';

// Don't print URLs, response bodies, command output or environment values. Paths as well
// as query strings can contain tokens. Count equivalent log events instead.
function reportCalls(file, expectedBlocked = new Map()) {
  const events = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const groups = new Map();
  for (const { host, protocol, fault } of events) {
    const key = JSON.stringify([host, protocol, fault]);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  console.log(`Edge call log: ${events.length} entries`);
  for (const [key, count] of groups) console.log(`  ${key}: ${count}`);
  const blocked = events.filter(event => event.fault === 'blocked');
  console.log(`Blocked outside calls: ${blocked.length}`);
  for (const host of new Set(blocked.map(event => event.host))) {
    if (!expectedBlocked.has(host)) throw Error('Unexplained blocked host in call log');
    console.log(`  ${host}: ${expectedBlocked.get(host)}`);
  }
}

async function get(url, allowRedirect = false) {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(90000) });
  await res.body?.cancel();
  if (!(res.ok || (allowRedirect && res.status >= 300 && res.status < 400 && res.headers.has('location')))) {
    throw Error(`Expected healthy HTTP response; received ${res.status}`);
  }
  return res.status;
}

async function main() {
  const { target } = loadConfig();
  if (!/^[a-z0-9-]+$/.test(target.name)) throw Error('Invalid adapter name');
  const adapter = await import(`../targets/${target.name}/adapter.mjs`);
  const source = ensureSource(target), deps = ensureDeps(target, source);
  const root = mkdtempSync(join(CREW_ROOT, '.cache/harness-'));
  const shutdown = [];
  try {
    const workspace = makeWorkspace(source, target.commit, join(root, 'app'), deps);
    const map = staticMap(source);
    const { env, smtpHost, smtpPort } = await buildEnv({ workspace, staticMap: map, baseUrl: adapter.baseUrl, backendEnv: adapter.backendEnv });
    const db = { container: adapter.containerName(), schemas: adapter.schemas, user: adapter.databaseRole, dumpPath: join(root, 'baseline.dump') };
    await adapter.migrate({ workspace, env });
    await adapter.seed({ workspace, env });
    await dumpDatabase(db);
    const before = await snapshotTables(db);
    const { elapsedMs } = await restoreDatabase(db);
    await adapter.afterRestore?.(db);
    const after = await snapshotTables(db);
    if (!isDeepStrictEqual(before, after)) throw Error('Table snapshots differ after restore');
    console.log(`Restore: ${elapsedMs} ms; ${Object.keys(after).length} table snapshots equal`);

    const http = await startFakeServices();
    shutdown.push(http.close);
    const smtp = await startFakeSmtp();
    shutdown.push(smtp.close);
    const planPath = join(root, 'plan.json'), callLog = join(workspace, '.night-shift-calls.jsonl');
    writePlan(planPath, buildPlan({ staticMap: map, httpUrl: http.url, fakeSmtpPort: smtp.port, smtpHost, smtpPort }));
    writeFileSync(callLog, '', { mode: 0o600 });
    const { command, args } = adapter.devCommand(workspace);
    const server = await startServer({ workspace, command: [command, ...args], env, healthUrl: adapter.healthUrl, planPath, callLog });
    shutdown.push(server.stop);
    let health, home;
    try {
      health = await get(adapter.healthUrl);
      home = await get(adapter.baseUrl, true);
    } catch (error) {
      await server.stop();
      const diagnostics = mkdtempSync(join(CREW_ROOT, '.cache/harness-logs-'));
      for (const [stream, path] of Object.entries(server.logs)) copyFileSync(path, join(diagnostics, stream));
      throw Error(`${health ? 'Home' : 'Health'} request: ${error.message} (${error.cause?.code ?? error.name}); server logs: ${diagnostics}`);
    }
    if (!server.alive()) throw Error('Server exited during smoke requests');
    await server.stop();
    console.log(`Health: ${health}; home: ${home}; fake HTTP/SMTP: ${http.calls().length}/${smtp.calls().length}`);
    reportCalls(callLog, adapter.expectedBlocked);
  } finally {
    try { for (const close of shutdown.reverse()) await close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}

main().catch(error => { console.error(`Harness check failed: ${error.message}`); process.exitCode = 1; });
