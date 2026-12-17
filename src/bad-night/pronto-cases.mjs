import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prontoNeutralReplies } from '../../targets/pronto/neutral-replies.mjs';
import * as pronto from '../../targets/pronto/adapter.mjs';
import { startFakeServices, startFakeSmtp } from '../edge/fake-services.mjs';
import { oneRulePlan, slowDelayMs, writePlan } from '../edge/plan.mjs';
import { dumpDatabase, readTables, restoreDatabase } from '../harness/db.mjs';
import { buildEnv, SMTP_HOST } from '../harness/env.mjs';
import { buildPlan, cleanupStaleServers, startServer } from '../harness/server.mjs';
import { observe } from '../judge/observe.mjs';
import { CREW_ROOT } from '../run.mjs';
import { applyPatch, ensureDeps, ensureSource, makeWorkspace } from '../target.mjs';
import { requestsForFlow } from './case-requests.mjs';

// Fixed dependencies of the two authored routes, not a discovered inventory.
const httpHosts = ['api.telegram.org', 'chatapi.viber.com', 'graph.facebook.com', 'api.resend.com'];
const serviceNames = ['CRON_SECRET', 'INTERNAL_API_SECRET'];
const socketFaults = ['timeout', 'slow', 'reset', 'refused'];
const httpFaults = [...socketFaults, 'http500', 'rate_limit', 'bad_json', 'empty_body'];
const stageError = stage => Object.assign(Error(`Pronto harness: ${stage}`), { stage });

export async function openHarness({ runDir, config, cases, source, deps, patchFile, signal }) {
  let stage = 'configuration', server, closing;
  const cleanups = [], secrets = [];
  const redact = text => [...new Set(secrets)].filter(Boolean).sort((a,b) => b.length-a.length)
    .reduce((s, value) => s.replaceAll(value, '[redacted]'), text).replace(/nsdummy-[\w-]+/g, '[redacted]');
  async function stopServer() {
    if (server) { await server.stop(); server = undefined; }
  }
  function close() {
    return closing ??= (async () => {
      let failed = false;
      for (const dispose of [stopServer, ...cleanups.reverse()]) {
        try { await dispose(); } catch { failed = true; }
      }
      if (failed) throw stageError('cleanup');
    })();
  }
  try {
    const { target } = config;
    if (target.name !== 'pronto') throw stageError(stage);
    const allowed = new Map();
    for (const { dependency, fault } of cases) {
      if (!(dependency === SMTP_HOST ? socketFaults : httpHosts.includes(dependency) ? httpFaults : []).includes(fault)) throw stageError(stage);
      if (!allowed.has(dependency)) allowed.set(dependency, new Set());
      allowed.get(dependency).add(fault);
    }
    stage = 'stale server cleanup';
    await cleanupStaleServers(runDir);
    signal?.throwIfAborted();
    stage = 'target cache';
    source ??= ensureSource(target);
    deps ??= ensureDeps(target, source);
    stage = 'workspace';
    const root = await mkdtemp(join(CREW_ROOT, '.cache/pronto-cases-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workspace = makeWorkspace(source, target.commit, join(root, 'app'), deps);
    if (patchFile) {
      stage = 'patch';
      applyPatch(workspace, patchFile);
    }
    const privateDir = join(runDir, 'private');
    await mkdir(privateDir, { recursive: true, mode: 0o700 });
    const archiveDir = await mkdtemp(join(privateDir, `pronto-${process.pid}-`));
    cleanups.push(() => rm(archiveDir, { recursive: true, force: true }));
    stage = 'local backend';
    const local = pronto.backendEnv();
    secrets.push(local.NEXT_PUBLIC_SUPABASE_ANON_KEY, local.SUPABASE_SERVICE_ROLE_KEY, local.DATABASE_URL, decodeURIComponent(new URL(local.DATABASE_URL).password));
    const staticMap = { hosts: { external: httpHosts, env: [...Object.keys(local), ...serviceNames, 'SMTP_HOST', 'SMTP_PORT'] } };
    const { env, dummySecrets, smtpHost, smtpPort } = await buildEnv({ workspace, staticMap, baseUrl: pronto.baseUrl, backendEnv: local });
    const backendUrl = new URL(env.NEXT_PUBLIC_SUPABASE_URL);
    const backendEndpoint = { host: backendUrl.hostname, port: Number(backendUrl.port || (backendUrl.protocol === 'https:' ? 443 : 80)) };
    secrets.push(...dummySecrets);
    const serviceEnv = Object.fromEntries(serviceNames.map(name => {
      if (!dummySecrets.includes(env[name])) throw stageError('dummy credentials');
      return [name, env[name]];
    }));
    const db = { container: pronto.containerName(), schemas: pronto.schemas, user: pronto.databaseRole, dumpPath: join(archiveDir, 'baseline.dump') };
    stage = 'migration';
    await pronto.migrate({ workspace, env });
    // Keep a second archive of the migrated, pre-fixture DB for teardown. Do
    // not leave the due appointment or discard a previous fixture's dedup rows.
    signal?.throwIfAborted();
    stage = 'pre-seed dump';
    const original = { ...db, dumpPath: join(archiveDir, 'pre-seed.dump') };
    await dumpDatabase(original);
    async function restoreFrom(archive) {
      await stopServer(); // No pending requests or stale connections while restoring.
      await restoreDatabase(archive);
      await pronto.afterRestore(archive);
    }
    cleanups.push(() => restoreFrom(original));
    stage = 'seed';
    const seeded = await pronto.seed({ workspace, env });
    dummySecrets.push(...seeded.dummySecrets);
    secrets.push(...seeded.dummySecrets);
    signal?.throwIfAborted();
    stage = 'baseline dump';
    await dumpDatabase(db);
    async function restore(caseStartedAt, fixture) {
      await restoreFrom(db);
      signal?.throwIfAborted();
      await pronto.prepareCaseFixture({ workspace, env, caseStartedAt, fixture });
    }
    stage = 'fake services';
    const planPath = join(root, 'plan.json'), fakeServiceLog = join(root, 'fake.jsonl');
    const http = await startFakeServices({ planPath, logFile: fakeServiceLog, recordBodies: true });
    cleanups.push(http.close);
    const smtp = await startFakeSmtp({ planPath, logFile: fakeServiceLog, originalHost: smtpHost });
    cleanups.push(smtp.close);
    const callLog = join(workspace, '.night-shift-calls.jsonl');
    const healthy = buildPlan({ staticMap, neutralReplies: prontoNeutralReplies,
      recipientProfiles: pronto.fixtureRecipientProfiles(smtpHost), httpUrl: http.url, fakeSmtpPort: smtp.port, smtpHost, smtpPort });
    function setPlan(c) {
      if (c != null && !allowed.get(c.dependency)?.has(c.fault)) throw stageError('undeclared plan');
      const match = c && { host: c.dependency, ...(c.dependency === smtpHost && { port: smtpPort }) };
      writePlan(planPath, c == null ? healthy : oneRulePlan({ id: c.id, match, fault: c.fault,
        ...(c.fault === 'slow' && { delayMs: slowDelayMs(config.limits.flowTimeoutMs, config.limits.slowFraction) }) }, healthy));
    }
    setPlan(null);
    await writeFile(callLog, '', { mode: 0o600 });
    const { command, args } = pronto.devCommand(workspace);
    async function run(flow) {
      const requests = requestsForFlow(flow, serviceEnv);
      if (requests.some(spec => new URL(spec.path, pronto.baseUrl).origin !== pronto.baseUrl)) throw stageError('request destination');
      if (!server) {
        try { server = await startServer({ runDir, signal, workspace, command: [command, ...args], env, healthUrl: pronto.healthUrl, planPath, callLog }); }
        catch (error) { throw Error(`Server startup: ${error.message}`); }
      }
      const mark = server.mark();
      const obs = await observe({ baseURL: pronto.baseUrl, requests, dbSnapshot: () => readTables(db),
        callLog, fakeServiceLog, signal, flowTimeoutMs: config.limits.flowTimeoutMs });
      http.assertHealthy();
      smtp.assertHealthy();
      obs.serverLog = { alive: server.alive(), captured: true, lines: server.logLines(mark) };
      return obs;
    }
    return { restore, setPlan, run, close, dummySecrets, redact, backendEndpoint };
  } catch (err) {
    // Keep the primary failure even if restoring the pre-seed state also fails.
    const failure = stageError(stage);
    failure.safeMessage = redact(String(err?.message ?? 'Unknown setup error').split('\n')[0]).slice(0, 512);
    try { await close(); } catch { failure.safeMessage += '; cleanup failed'; }
    throw failure;
  }
}
