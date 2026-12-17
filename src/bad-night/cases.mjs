import { mkdirSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CREW_ROOT, Run, readJson, writeJsonAtomic } from '../run.mjs';
import { evaluate, successfulFlow } from '../judge/evidence-rules.mjs';
import { caseEvidence } from './case-evidence.mjs';

const rules = 'no findings from evidence-rules R1 to R9';
const recovery = 'the same flow succeeds once the dependency is healthy';
const faults = ['http500', 'timeout', 'reset', 'refused', 'slow', 'bad_json', 'empty_body', 'rate_limit'];
export function loadCases(dir, only) {
  const cases = [], ids = new Set();
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const c = readJson(join(dir, file));
    if (!/^[a-z0-9][a-z0-9-]*$/.test(c.id ?? '') || typeof c.id !== 'string' || ids.has(c.id) ||
        !/^flows\/pronto\/[\w-]+\.json$/.test(c.flow) || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(c.dependency) ||
        !faults.includes(c.fault) || c.expect?.rules !== rules || c.expect?.recovery !== recovery ||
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
async function attempt(c, h) {
  const flow = c.flowSpec;
  let phase = 'healthy';
  const evidence = {};
  async function observePhase() {
    const obs = await h.run(flow);
    evidence[phase] = caseEvidence(obs, h.redact);
    return obs;
  }
  try {
    await h.setPlan(null);
    await h.restore();
    const healthy = await observePhase();
    if (!complete(healthy, flow) || !healthy.outsideCalls.edge.some(e => e.host === c.dependency && !e.faultApplied)) {
      return { evidence, result: 'could not run healthy', statuses: statuses(healthy), dependencyReached: healthy.outsideCalls.edge.some(e => e.host === c.dependency) };
    }
    phase = 'faulted';
    await h.restore();
    await h.setPlan(c);
    const faulted = await observePhase();
    phase = 'recovery';
    await h.setPlan(null);
    const recovered = await observePhase();
    const findings = evaluate({ healthy, faulted, recovery: recovered, fault: { host: c.dependency, dummySecrets: h.dummySecrets } });
    if (!faulted.appliedFaults.some(([host, fault]) => host === c.dependency && fault === c.fault))
      findings.push(check('dependency', 'faulted.appliedFaults', faulted.appliedFaults));
    if (c.expect.maxStatus !== undefined && faulted.response.some(r => r.status > c.expect.maxStatus)) findings.push(check('maxStatus', 'faulted.statuses', statuses(faulted)));
    if (!complete(recovered, flow) && !findings.some(f => f.ruleId === 'R7')) findings.push(check('recovery', 'recovery.statuses', statuses(recovered)));
    return { evidence, result: findings.length ? 'not as expected' : 'as expected', findings: findings.map(f => ({ ...f, evidence: Object.fromEntries(Object.entries(f.evidence).map(([key, value]) => [key, h.redact(value)])) })) };
  } catch {
    // Infrastructure errors are not evidence of an application defect.
    return phase === 'healthy' ? { evidence, result: 'could not run healthy', phase } : { evidence, result: 'not as expected', findings: [check('observation', 'incompletePhase', phase)] };
  }
}
const signature = a => JSON.stringify([a.result, a.findings?.map(f => f.ruleId).sort()]);

export async function runCases({ cases, run, openHarness, report = () => {} }) {
  const results = [];
  mkdirSync(run.path('cases'), { recursive: true });
  let harness;
  try {
    for (const c of cases) {
      run.checkpointGuard(`before case ${c.id}`);
      const attempts = [];
      try { harness ??= await openHarness({ runDir: run.dir, config: run.config, cases }); }
      catch (err) { attempts.push({ evidence: {}, result: 'could not run healthy', phase: 'setup', ...(err.safeMessage && { message: err.safeMessage }), ...(typeof err.stage === 'string' && /^[a-z -]{1,60}$/.test(err.stage) ? { stage: err.stage } : {}) }); }
      if (harness) {
        attempts.push(await attempt(c, harness));
        if (attempts[0].result !== 'could not run healthy') attempts.push(await attempt(c, harness));
      }
      const result = attempts.length === 2 && signature(attempts[0]) !== signature(attempts[1]) ? 'flaky' : attempts[0].result;
      const row = { id: c.id, flow: c.flow, dependency: c.dependency, fault: c.fault, expect: c.expect, result, attempts };
      writeJsonAtomic(run.path('cases', `${c.id}.json`), row);
      run.log.append('case.result', { id: c.id, result });
      results.push(row);
      report(row);
    }
  } finally { await harness?.close(); }
  return results;
}

export async function casesCommand(dir, only) {
  const cases = loadCases(dir, only);
  const run = new Run(`cases-${randomUUID()}`);
  const { openHarness } = await import('./pronto-cases.mjs');
  console.log(`Run: ${run.id}`);
  return runCases({ cases, run, openHarness, report: row => console.log(`${row.id}: ${row.result}`) });
}
