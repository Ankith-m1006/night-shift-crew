import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prontoNeutralReplies } from '../../targets/pronto/neutral-replies.mjs';
import * as pronto from '../../targets/pronto/adapter.mjs';
import { startFakeServices, startFakeSmtp } from '../edge/fake-services.mjs';
import { oneRulePlan, slowDelayMs, writePlan } from '../edge/plan.mjs';
import { dumpDatabase, readTables, restoreDatabase } from '../harness/db.mjs';
import { buildEnv, SMTP_HOST } from '../harness/env.mjs';
import { buildPlan, cleanupStaleServers, startServer } from '../harness/server.mjs';
import { instanceSuffix } from '../harness/server-pid.mjs';
import { sampleResources } from '../harness/resources.mjs';
import { openSalonStore } from '../harness/salon-store.mjs';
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

export async function openHarness({ runDir, config, cases, source, deps, patchFile, signal, salon, instance }) {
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
    if (target.name !== 'pronto' || (instance !== undefined && !salon) || (instance === 'original' && patchFile)) throw stageError(stage);
    const backend = pronto.instanceBackend(instance, runDir);
    const baseUrl = `http://127.0.0.1:${backend.appPort}`;
    const allowed = new Map();
    for (const { dependency, fault } of cases) {
      if (!(dependency === SMTP_HOST ? socketFaults : httpHosts.includes(dependency) ? httpFaults : []).includes(fault)) throw stageError(stage);
      if (!allowed.has(dependency)) allowed.set(dependency, new Set());
      allowed.get(dependency).add(fault);
    }
    stage = 'stale server cleanup';
    await cleanupStaleServers(runDir, { nonSalon: !salon, instance });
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
    const archiveDir = salon ? join(privateDir, `salon${instanceSuffix(instance)}`) : await mkdtemp(join(privateDir, `pronto-${process.pid}-`));
    if (salon) {
      if (!Number.isSafeInteger(salon.startedAt) || !Number.isInteger(salon.fixture?.dueRecipients) || salon.fixture.dueRecipients < 1 || salon.fixture.dueRecipients > 16 || !Array.isArray(salon.fixture.dueMinutes)) throw stageError('salon fixture');
      await mkdir(archiveDir, { recursive: true, mode: 0o700 });
    } else cleanups.push(() => rm(archiveDir, { recursive: true, force: true }));
    stage = 'local backend';
    if (instance === 'patched') await pronto.startPatchedBackend(backend, dispose => cleanups.push(dispose), { signal });
    const local = pronto.backendEnv(undefined, backend);
    secrets.push(local.NEXT_PUBLIC_SUPABASE_ANON_KEY, local.SUPABASE_SERVICE_ROLE_KEY, local.DATABASE_URL, decodeURIComponent(new URL(local.DATABASE_URL).password));
    const staticMap = { hosts: { external: httpHosts, env: [...Object.keys(local), ...serviceNames, 'SMTP_HOST', 'SMTP_PORT'] } };
    const { env, dummySecrets, smtpHost, smtpPort } = await buildEnv({ workspace, staticMap, baseUrl, backendEnv: local });
    const backendUrl = new URL(env.NEXT_PUBLIC_SUPABASE_URL);
    const backendEndpoint = { host: backendUrl.hostname, port: Number(backendUrl.port || (backendUrl.protocol === 'https:' ? 443 : 80)) };
    secrets.push(...dummySecrets);
    const serviceEnv = Object.fromEntries(serviceNames.map(name => {
      if (!dummySecrets.includes(env[name])) throw stageError('dummy credentials');
      return [name, env[name]];
    }));
    const db = { container: pronto.containerName(undefined, backend), schemas: pronto.schemas, user: pronto.databaseRole, dumpPath: join(archiveDir, 'baseline.dump') };
    async function migrate() {
      stage = 'migration';
      await pronto.migrate({ workspace, env, backend });
      signal?.throwIfAborted();
    }
    async function restoreFrom(archive) {
      await stopServer(); // No pending requests or stale connections while restoring.
      await restoreDatabase(archive);
      await pronto.afterRestore(archive);
    }
    async function seed() {
      stage = 'seed';
      const seeded = await pronto.seed({ workspace, env, backend });
      dummySecrets.push(...seeded.dummySecrets);
      secrets.push(...seeded.dummySecrets);
      signal?.throwIfAborted();
    }
    if (salon) {
      stage = 'salon state';
      await openSalonStore({ dir: archiveDir, identity: JSON.stringify([target.commit, salon.startedAt, salon.fixture.dueMinutes]),
        ...(backend.project && { prepareOriginal: migrate }),
        capture: dumpPath => dumpDatabase({ ...db, dumpPath }), restore: dumpPath => restoreFrom({ ...db, dumpPath }),
        registerClose: dispose => cleanups.push(async () => { await stopServer(); await dispose(); }),
        initialize: async () => { if (!backend.project) await migrate(); await seed(); await pronto.prepareCaseFixture({ workspace, env, backend, caseStartedAt: salon.startedAt, fixture: salon.fixture }); } });
    } else {
      await migrate();
      stage = 'pre-seed dump';
      const original = { ...db, dumpPath: join(archiveDir, 'pre-seed.dump') };
      await dumpDatabase(original);
      cleanups.push(() => restoreFrom(original));
      await seed();
      stage = 'baseline dump';
      await dumpDatabase(db);
    }
    async function restore(caseStartedAt, fixture) {
      if (salon) throw stageError('salon cannot restore a case baseline');
      await restoreFrom(db);
      signal?.throwIfAborted();
      await pronto.prepareCaseFixture({ workspace, env, backend, caseStartedAt, fixture });
    }
    stage = 'fake services';
    const planPath = join(root, 'plan.json'), fakeServiceLog = join(salon ? archiveDir : root, 'fake.jsonl');
    if (salon) await writeFile(fakeServiceLog, '', { flag: 'a', mode: 0o600 });
    const http = await startFakeServices({ planPath, logFile: fakeServiceLog, recordBodies: true, stampReceipts: !!salon });
    cleanups.push(http.close);
    const smtp = await startFakeSmtp({ planPath, logFile: fakeServiceLog, originalHost: smtpHost, stampReceipts: !!salon });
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
    if (salon) {
      // The preload may write only inside the confined workspace. Link just
      // the edge log there; the DB archives and fake receipts remain private.
      const durable = join(archiveDir, 'edge.jsonl');
      await writeFile(durable, '', { flag: 'a', mode: 0o600 });
      await link(durable, callLog);
    } else await writeFile(callLog, '', { mode: 0o600 });
    const { command, args } = pronto.devCommand(workspace, backend.appPort);
    async function ready() {
      if (!server) {
        try { server = await startServer({ runDir, instance, signal, workspace, command: [command, ...args], env, healthUrl: `${baseUrl}/api/health`, planPath, callLog }); }
        catch (error) { throw Error(`Server startup: ${error.message}`); }
      }
    }
    async function run(flow) {
      const requests = requestsForFlow(flow, serviceEnv);
      if (requests.some(spec => new URL(spec.path, baseUrl).origin !== baseUrl)) throw stageError('request destination');
      await ready();
      const mark = server.mark();
      const obs = await observe({ baseURL: baseUrl, requests, dbSnapshot: () => readTables(db),
        callLog, fakeServiceLog, signal, flowTimeoutMs: config.limits.flowTimeoutMs });
      http.assertHealthy();
      smtp.assertHealthy();
      obs.serverLog = { alive: server.alive(), captured: true, lines: server.logLines(mark) };
      return obs;
    }
    async function salonEvidence() {
      http.assertHealthy(); smtp.assertHealthy();
      const rows = async path => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
      const [receipts, edge, tables] = await Promise.all([rows(fakeServiceLog), rows(callLog), readTables(db)]);
      return { receipts, edge, db: tables };
    }
    return { restore, setPlan, run, close, dummySecrets, redact, backendEndpoint, ...(salon && { salonEvidence, ready, quiesce: stopServer, resources: () => sampleResources(server?.pid, root, archiveDir, db) }) };
  } catch (err) {
    // Keep the primary failure even if restoring the pre-seed state also fails.
    const failure = stageError(stage);
    failure.safeMessage = redact(String(err?.message ?? 'Unknown setup error').split('\n')[0]).slice(0, 512);
    try { await close(); } catch { failure.safeMessage += '; cleanup failed'; }
    throw failure;
  }
}
