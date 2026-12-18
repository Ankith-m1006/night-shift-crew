import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { compareStrings } from '../util/order.mjs';
import { parseLimits } from '../limit-flags.mjs';
import { syntheticReply } from '../edge/node-http.mjs';
import { CREW_ROOT, Run, LimitReached, StopRequested, loadConfig, readJson, writeJsonAtomic } from '../run.mjs';
import { evaluate, successfulFlow } from '../judge/evidence-rules.mjs';
import { deliveryExpectations, deliveryFindings } from './delivery-expectations.mjs';
import { findingIds } from './finding-identity.mjs';
import { caseEvidence } from './case-evidence.mjs';

const rules = 'no findings from evidence-rules R1 to R9';
const recovery = 'the same flow succeeds once the dependency is healthy';
export const faults = ['http500', 'timeout', 'reset', 'refused', 'slow', 'bad_json', 'empty_body', 'rate_limit'];
export function loadCases(dir, only) {
  const cases = [], ids = new Set();
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort(compareStrings)) {
    const c = readJson(join(dir, file));
    if (!/^[a-z0-9][a-z0-9-]*$/.test(c.id ?? '') || typeof c.id !== 'string' || ids.has(c.id) ||
        !/^flows\/pronto\/[\w-]+\.json$/.test(c.flow) || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(c.dependency) ||
        !faults.includes(c.fault) || c.expect?.rules !== rules || c.expect?.recovery !== recovery ||
        Object.keys(deliveryExpectations).some(k => c.expect[k] !== undefined && typeof c.expect[k] !== 'boolean') ||
        (c.fixture !== undefined && !(Number.isSafeInteger(c.fixture?.dueRecipients) && c.fixture.dueRecipients > 0)) ||
        (c.expect.maxStatus !== undefined && !(Number.isInteger(c.expect.maxStatus) && c.expect.maxStatus >= 100 && c.expect.maxStatus <= 599)) ||
        typeof c.notes !== 'string' || !c.notes.trim()) throw Error(`Invalid case file: ${file}`);
    ids.add(c.id);
    if (!only || only === c.id) cases.push({ ...c, flowSpec: readJson(join(CREW_ROOT, c.flow)) });
  }
  if (!cases.length) throw Error('No matching cases');
  return cases;
}

const statuses = obs => obs.response.map(r => r.status);
const complete = (obs, flow) => obs.response.length === flow.steps.length && successfulFlow(obs) && obs.serverLog.alive !== false;
const check = (ruleId, field, value) => ({ ruleId, evidence: { [field]: JSON.stringify(value) } });
async function attempt(c, h, signal, run) {
  const flow = c.flowSpec, caseStartedAt = Date.now();
  let phase = 'healthy';
  const evidence = {};
  async function observePhase() {
    signal?.throwIfAborted();
    const phaseStartedAt = Date.now();
    const obs = await h.run(flow);
    signal?.throwIfAborted();
    evidence[phase] = caseEvidence(obs, h.redact, phaseStartedAt);
    return obs;
  }
  try {
    run.checkpointGuard(`before healthy ${c.id}`);
    await h.setPlan(null);
    await h.restore(caseStartedAt, c.fixture);
    const healthy = await observePhase();
    if (!complete(healthy, flow) || !healthy.outsideCalls.edge.some(e => e.host === c.dependency && !e.faultApplied)) {
      return { evidence, result: 'could not run healthy', statuses: statuses(healthy), dependencyReached: healthy.outsideCalls.edge.some(e => e.host === c.dependency) };
    }
    phase = 'faulted';
    run.checkpointGuard(`before faulted ${c.id}`);
    await h.restore(caseStartedAt, c.fixture);
    await h.setPlan(c);
    const faulted = await observePhase();
    phase = 'recovery';
    run.checkpointGuard(`before recovery ${c.id}`);
    await h.setPlan(null);
    const recovered = await observePhase();
    const findings = evaluate({ healthy, faulted, recovery: recovered, noRepeatDeliveries: c.expect.noRepeatDeliveries, fault: { host: c.dependency, dummySecrets: h.dummySecrets, upstreamBody: ['http500', 'rate_limit'].includes(c.fault) ? syntheticReply(c.fault).body : undefined } });
    findings.push(...deliveryFindings(c, healthy, faulted));
    if (c.expect.noRepeatDeliveries && (faulted.response.length !== flow.steps.length || faulted.response.some(r => !r.complete)))
      findings.push(check('retry', 'faulted.statuses', statuses(faulted)));
    if (!faulted.appliedFaults.some(([host, fault]) => host === c.dependency && fault === c.fault))
      findings.push(check('dependency', 'faulted.appliedFaults', faulted.appliedFaults));
    if (c.expect.maxStatus !== undefined && faulted.response.some(r => r.status > c.expect.maxStatus)) findings.push(check('maxStatus', 'faulted.statuses', statuses(faulted)));
    if (!complete(recovered, flow) && !findings.some(f => f.ruleId === 'R7')) findings.push(check('recovery', 'recovery.statuses', statuses(recovered)));
    return { evidence, result: findings.length ? 'not as expected' : 'as expected', findings: findings.map(f => ({ ...f, evidence: Object.fromEntries(Object.entries(f.evidence).map(([key, value]) => [key, h.redact(value)])) })) };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof StopRequested || error instanceof LimitReached) throw error;
    return { evidence, result: 'could not run', phase, message: h.redact(String(error?.message ?? error)).slice(0, 512) };
  }
}
const signature = a => JSON.stringify([a.result, findingIds(a)]);

export async function runCases({ cases, run, openHarness, patchFile, report = () => {}, unattended = false, alwaysRepeat = false, signal }) {
  // Replay proofs are always fresh single passes. Only the cases CLI resumes/repeats.
  const results = new Map();
  if (unattended) for (const c of cases) {
    const path = run.path('cases', `${c.id}.json`);
    if (existsSync(path)) {
      results.set(c.id, readJson(path));
      const reason = 'finished before resume';
      run.log.append('case.skipped', { id: c.id, reason });
      console.log(`case.skipped ${c.id}: ${reason}`);
    }
  }
  const completed = id => results.has(id) ? results.get(id).pass ?? 1 : 0;
  let pass = 1 + Math.min(...cases.map(c => completed(c.id)));
  mkdirSync(run.path('cases'), { recursive: true });
  let harness;
  try {
    do {
      if (unattended) {
        if (run.secondsLeft() <= 0) break;
        run.log.append('case.pass', { pass });
      }
      for (const c of cases) {
        signal?.throwIfAborted();
        if (completed(c.id) >= pass) continue;
        run.checkpointGuard(`before case ${c.id}`);
        const attempts = [];
        try { harness ??= await openHarness({ runDir: run.dir, config: run.config, cases, signal, ...(patchFile && { patchFile }) }); }
        catch (err) {
          attempts.push({ evidence: {}, result: 'could not run', phase: 'setup',
            message: err.safeMessage ?? 'Harness setup failed (no sanitized diagnostic)',
            ...(typeof err.stage === 'string' && /^[a-z -]{1,60}$/.test(err.stage) && { stage: err.stage }) });
        }
        signal?.throwIfAborted();
        if (harness) {
          attempts.push(await attempt(c, harness, signal, run));
          if (alwaysRepeat || !attempts[0].result.startsWith('could not run')) attempts.push(await attempt(c, harness, signal, run));
        }
        const result = attempts.some(a => a.result === 'could not run') ? 'could not run' :
          attempts.length === 2 && signature(attempts[0]) !== signature(attempts[1]) ? 'flaky' : attempts[0].result;
        const row = { pass, id: c.id, flow: c.flow, dependency: c.dependency, fault: c.fault, ...(c.fixture && { fixture: c.fixture }), expect: c.expect, result, attempts };
        if (results.has(c.id)) {
          const priorDir = run.path('cases', `pass-${completed(c.id)}`);
          mkdirSync(priorDir, { recursive: true });
          writeJsonAtomic(join(priorDir, `${c.id}.json`), results.get(c.id));
        }
        writeJsonAtomic(run.path('cases', `${c.id}.json`), row);
        run.log.append('case.result', { id: c.id, result, pass });
        results.set(c.id, row);
        report(row);
      }
      pass++;
    } while (unattended);
  } finally { await harness?.close(); }
  return cases.map(c => results.get(c.id)).filter(Boolean);
}

export function caseOptions(args, defaults) {
  let dir, only, id, patchFile;
  const flags = [];
  for (const arg of args) {
    if (arg.startsWith('--dir=') && !dir) dir = arg.slice(6);
    else if (/^--only=[a-z0-9][a-z0-9-]*$/.test(arg) && !only) only = arg.slice(7);
    else if (/^--patch=.+$/.test(arg) && !patchFile) patchFile = resolve(arg.slice(8));
    else if (!id && /^(?:--run-id=)?[A-Za-z0-9][\w-]*$/.test(arg)) id = arg.replace(/^--run-id=/, '');
    else flags.push(arg);
  }
  if (!dir) throw Error('Expected --dir=<case directory>');
  return { dir, only, ...(patchFile && { patchFile }), id: id ?? `cases-${randomUUID()}`, limits: parseLimits(defaults, flags) };
}

export async function supervised(run, work, { events = process, platform = process.platform, launch = spawn } = {}) {
  const controller = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = signals.map(name => () => controller.abort(name));
  signals.forEach((s, i) => events.on(s, handlers[i]));
  let awake;
  try {
    if (platform === 'darwin') {
      awake = launch('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
      await once(awake, 'spawn');
      run.log.append('run.caffeinate', { pid: awake.pid, watching: process.pid });
    }
    return await work(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
  } finally {
    awake?.kill();
    signals.forEach((s, i) => events.off(s, handlers[i]));
    if (controller.signal.aborted) {
      const signal = controller.signal.reason;
      run.log.append('run.interrupted', { signal });
      events.exitCode = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal];
    }
  }
}

export async function casesCommand(args) {
  const config = loadConfig();
  const { dir, only, id, limits, patchFile } = caseOptions(args, config.limits);
  const cases = loadCases(dir, only);
  const run = new Run(id, { ...config, limits });
  run.config = { ...config, limits: run.state.limits, target: run.state.target };
  const { openHarness } = await import('./pronto-cases.mjs');
  const { cleanupStaleServers } = await import('../harness/server.mjs');
  console.log(`Run: ${run.id}`);
  return supervised(run, async signal => {
    // Even an expired resume must release the previous runner's port.
    await cleanupStaleServers(run.dir, { onRemoved: name => run.log.append('run.cleanup', { removed: `private/${name}` }) });
    return runCases({ cases, run, openHarness, patchFile, unattended: true, signal,
      report: row => console.log(`Pass ${row.pass} ${row.id}: ${row.result}`) });
  });
}
