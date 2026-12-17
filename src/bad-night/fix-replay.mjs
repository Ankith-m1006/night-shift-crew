import { isDeepStrictEqual } from 'node:util';
import { isAbsolute } from 'node:path';
import { LimitReached, StopRequested } from '../run.mjs';
import { compareStrings } from '../util/order.mjs';
import { faults, runCases } from './cases.mjs';

const fail = reason => ({ pass: false, reason });
const pass = reason => ({ pass: true, reason });
const ruleIds = attempt => (attempt.findings ?? []).map(f => f.ruleId).sort(compareStrings);
const findings = attempt => (attempt.findings ?? []).map(f => JSON.stringify([f.ruleId, f.claim])).sort(compareStrings);
const twice = row => row?.attempts?.length === 2;

// Order is not part of the flow contract: compare multisets, retaining retries,
// destinations and the distinction between attempted (edge) and actually
// received (fake) calls. As in evidence-rules, regenerated message IDs and
// timestamps are not distinct calls, so payload hashes are not identities.
function healthyCalls(attempt, host, backend) {
  const h = attempt.evidence?.healthy;
  // Per-channel bookkeeping in rejudge-04f90e95 changed the DB POST count.
  // Only the configured backend is bookkeeping; other loopback peers count.
  const local = c => backend && c.host === backend.host && c.port === backend.port;
  const calls = Array.isArray(h?.edge) && h.edge.filter(c => c.protocol !== 'dns');
  const edge = calls && calls.filter(c => !local(c));
  if (!['not as expected', 'as expected'].includes(attempt.result) || !Array.isArray(h?.fake) ||
      !edge || !edge.some(c => c.host === host && c.faultApplied === false) ||
      !h.fake.some(c => c.host === host)) return null;
  const keys = rows => rows.map(r => JSON.stringify(r)).sort(compareStrings);
  const edgeKey = c => [c.host, c.port, c.protocol, c.method, c.path, c.status, c.errorCode, c.faultApplied];
  const excluded = calls.filter(local);
  return { outside: [keys(edge.map(edgeKey)),
    keys(h.fake.map(c => [c.host, c.channel, c.method, c.path, c.fixtureRecipient]))],
    backend: { calls: keys(excluded.map(edgeKey)), writes: excluded.filter(c => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.method)).length } };
}

// A fixture recipient is a stable identity. Without one, distinct payloads
// distinguish sends within a run; hashes need not survive regeneration.
function destinations(fake) {
  const byRoute = new Map();
  for (const { host, method, path, fixtureRecipient, bodySha256 } of fake) {
    const key = JSON.stringify([host, method, path]);
    if (!byRoute.has(key)) byRoute.set(key, { host, method, path, recipients: new Set(), hashes: new Set() });
    const group = byRoute.get(key);
    if (fixtureRecipient != null) group.recipients.add(fixtureRecipient);
    else group.hashes.add(bodySha256);
  }
  return [...byRoute.values()].map(g => ({ ...g, recipients: [...g.recipients].sort(compareStrings), hashes: [...g.hashes].sort(compareStrings) }));
}

function covers(original, fixed) {
  return original.every(o => fixed.some(f => o.host === f.host && o.method === f.method && o.path === f.path &&
    o.recipients.every(r => f.recipients.includes(r)) && f.recipients.length + f.hashes.length >= o.recipients.length + o.hashes.length));
}

function compareFault(c, original, fixed, expected) {
  const summary = row => row.attempts.map(a => ({ result: a.result, findings: findings(a),
    applied: a.evidence?.faulted?.edge?.some(call => call.host === c.dependency && call.faultApplied && call.fault === c.fault) === true,
    deliveries: Array.isArray(a.evidence?.faulted?.fake) ? destinations(a.evidence.faulted.fake) : null }));
  const before = summary(original), after = summary(fixed);
  const reasons = [];
  if (![original, fixed].every(r => twice(r) && ['as expected', 'not as expected'].includes(r.result)) ||
      ![...before, ...after].every(a => a.applied && a.deliveries)) reasons.push('Missing or inconsistent fault replay evidence.');
  for (const [i, a] of after.entries()) {
    const b = before[i];
    if (!b) continue;
    if (a.deliveries && b.deliveries && !covers(b.deliveries, a.deliveries)) reasons.push(`the fix delivers less than the original during ${c.fault}: original ${JSON.stringify(b.deliveries)}, fixed ${JSON.stringify(a.deliveries)}`);
    const added = a.findings.filter(f => !b.findings.includes(f));
    if (added.length) reasons.push(`New findings during ${c.fault}: ${added.join(', ')}`);
  }
  if (expected) {
    if (!before.every(a => a.result === 'not as expected' && isDeepStrictEqual(a.findings, expected))) reasons.push('Original did not reproduce the confirmed findings twice.');
    if (!after.every(a => a.result === 'as expected')) reasons.push('Fixed code did not yield “as expected” twice.');
  }
  return { fault: c.fault, original: before, fixed: after, pass: !reasons.length, reason: [...new Set(reasons)].join(' ') };
}

export async function replayProof({ ctx, caseDef, evidence, source, deps, patchFile, basePatch, openHarness }) {
  const reject = reason => ({ d: fail(reason), e: fail(reason) });
  if (![source, deps, patchFile, ...(basePatch === undefined ? [] : [basePatch])].every(p => typeof p === 'string' && isAbsolute(p))) return reject('Replay requires absolute source, dependency and patch paths.');
  if (!twice(evidence) || evidence.result !== 'not as expected' ||
      !['id', 'flow', 'dependency', 'fault', 'expect'].every(k => isDeepStrictEqual(caseDef[k], evidence[k]))) return reject('Input is not a confirmed result for this case definition.');
  const expected = findings(evidence.attempts[0]);
  if (!expected.length || !ruleIds(evidence.attempts[0]).every(id => /^R[1-9]$|^(maxStatus|recovery)$/.test(id)) ||
      !evidence.attempts.every(a => a.result === 'not as expected' && isDeepStrictEqual(findings(a), expected))) return reject('Input does not confirm the same application findings twice.');

  openHarness ??= (await import('./pronto-cases.mjs')).openHarness;
  const cases = faults.map(fault => fault === caseDef.fault ? caseDef : { ...caseDef, id: `${caseDef.id}-${fault}`, fault });
  const endpoints = {};
  async function replay(label) {
    const run = { dir: ctx.dir, config: ctx.config, log: ctx.log,
      path: (...parts) => ctx.path('replay', label, ...parts), checkpointGuard: where => ctx.checkpointGuard(`${label} replay: ${where}`) };
    return runCases({ cases, run, alwaysRepeat: true,
      openHarness: async opts => {
        const harness = await openHarness({ ...opts, source, deps, patchFile: label === 'fixed' ? patchFile : basePatch });
        endpoints[label] = harness.backendEndpoint;
        return harness;
      } });
  }
  let original, fixed;
  try {
    original = await replay('original');
    fixed = await replay('fixed');
  } catch (err) {
    if (err instanceof LimitReached || err instanceof StopRequested) throw err;
    return reject('Replay failed to finish or clean up.');
  }
  const comparisons = cases.map((c, i) => compareFault(c, original[i], fixed[i], c.fault === evidence.fault ? expected : null));
  const failures = comparisons.filter(row => !row.pass);
  const d = { pass: !failures.length, reason: failures.length ? failures.map(r => r.reason).join(' ') : 'Confirmed repair; no fault gained findings or lost deliveries.', faults: comparisons };
  const i = cases.indexOf(caseDef);
  const before = original[i].attempts.map(a => healthyCalls(a, caseDef.dependency, endpoints.original));
  const after = fixed[i].attempts.map(a => healthyCalls(a, caseDef.dependency, endpoints.fixed));
  const calls = [...before, ...after];
  const e = twice(original[i]) && twice(fixed[i]) && calls.every(c => c && isDeepStrictEqual(c.outside, calls[0].outside)) ?
    pass('All four healthy runs succeeded with matching outside calls.') : fail('Healthy flow did not succeed twice on both versions with matching recorded outside calls.');
  for (const [j, a] of before.entries()) {
    const b = after[j];
    if (!a || !b || isDeepStrictEqual(a.backend, b.backend)) continue;
    (e.backendDifferences ??= []).push({ attempt: j + 1, original: a.backend, fixed: b.backend });
    const label = a.backend.writes === b.backend.writes ? 'backend calls differ; writes' : 'backend writes differ';
    e.reason += ` Attempt ${j + 1}: ${label}: original ${a.backend.writes}, fixed ${b.backend.writes} (${a.backend.calls.length} vs ${b.backend.calls.length} calls).`;
  }
  return { d, e };
}
