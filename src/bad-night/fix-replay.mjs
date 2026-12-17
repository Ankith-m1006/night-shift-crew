import { isDeepStrictEqual } from 'node:util';
import { isAbsolute } from 'node:path';
import { LimitReached, StopRequested } from '../run.mjs';
import { runCases } from './cases.mjs';

const fail = reason => ({ pass: false, reason });
const pass = reason => ({ pass: true, reason });
const ruleIds = attempt => (attempt.findings ?? []).map(f => f.ruleId).sort();
const findings = attempt => (attempt.findings ?? []).map(f => JSON.stringify([f.ruleId, f.claim])).sort();
const twice = row => row?.attempts?.length === 2;

// Order is not part of the flow contract: compare multisets, retaining retries,
// destinations and the distinction between attempted (edge) and actually
// received (fake) calls. As in evidence-rules, regenerated message IDs and
// timestamps are not distinct calls, so payload hashes are not identities.
function healthyCalls(attempt, host) {
  const h = attempt.evidence?.healthy;
  if (!['not as expected', 'as expected'].includes(attempt.result) || !Array.isArray(h?.fake) ||
      !Array.isArray(h.edge) || !h.edge.some(c => c.host === host && c.faultApplied === false) ||
      !h.fake.some(c => c.host === host)) return null;
  const keys = rows => rows.map(r => JSON.stringify(r)).sort();
  return [keys(h.edge.map(c => [c.host, c.protocol, c.port, c.method, c.path, c.status, c.errorCode, c.faultApplied])),
    keys(h.fake.map(c => [c.host, c.channel, c.method, c.path]))];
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
  async function replay(label) {
    const run = { dir: ctx.dir, config: ctx.config, log: ctx.log,
      path: (...parts) => ctx.path('replay', label, ...parts), checkpointGuard: where => ctx.checkpointGuard(`${label} replay: ${where}`) };
    const [row] = await runCases({ cases: [caseDef], run,
      openHarness: opts => openHarness({ ...opts, source, deps, patchFile: label === 'fixed' ? patchFile : basePatch }) });
    return row;
  }
  let original, fixed;
  try {
    original = await replay('original');
    fixed = await replay('fixed');
  } catch (err) {
    if (err instanceof LimitReached || err instanceof StopRequested) throw err;
    return reject('Replay failed to finish or clean up.');
  }
  const reproduced = original.result === 'not as expected' && twice(original) && original.attempts.every(a =>
    isDeepStrictEqual(findings(a), expected) && a.evidence?.faulted?.edge?.some(c => c.host === caseDef.dependency && c.faultApplied && c.fault === caseDef.fault));
  const repaired = fixed.result === 'as expected' && twice(fixed) && fixed.attempts.every(a => a.result === 'as expected');
  const d = !reproduced ? fail('Original did not reproduce the confirmed findings twice with the specified fault.') :
    !repaired ? fail('Fixed code did not yield “as expected” twice.') : pass('Both original attempts reproduced the findings and both fixed attempts were as expected.');
  const calls = [...original.attempts, ...fixed.attempts].map(a => healthyCalls(a, caseDef.dependency));
  const e = twice(original) && twice(fixed) && calls.every(c => c && isDeepStrictEqual(c, calls[0])) ?
    pass('All four healthy runs succeeded with matching outside calls.') : fail('Healthy flow did not succeed twice on both versions with matching recorded outside calls.');
  return { d, e };
}
