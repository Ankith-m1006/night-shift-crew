import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayProof } from '../src/bad-night/fix-replay.mjs';

const def = { id: 'notification', flow: 'flow', flowSpec: { steps: [{}] }, dependency: 'notify.invalid', fault: 'http500', expect: { maxStatus: 503 } };
const bad = { result: 'not as expected', findings: [{ ruleId: 'maxStatus' }] };
function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fix-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = { dir, path: (...args) => join(dir, ...args), config: {}, log: { append() {} }, checkpointGuard() {} };
  const starts = [], closed = [], restores = [];
  const inputs = { ctx, caseDef: def, evidence: { ...def, result: bad.result, attempts: [bad, bad] }, source: '/source', deps: '/deps', patchFile: '/fix.patch',
    openHarness({ patchFile, source, deps }) {
      const fixed = patchFile === '/fix.patch';
      starts.push([source, deps, patchFile]);
      let faulted;
      return { backendEndpoint: { host: '127.0.0.1', port: 4242 }, setPlan(c) { faulted = c?.fault; }, restore() { restores.push(fixed); }, close() { closed.push(fixed); }, redact: s => s,
        run() {
          const host = def.dependency, path = fixed && options.changed ? '/other' : '/send';
          return { response: [{ status: faulted ? (options.newFinding && fixed && faulted === 'slow' ? 504 : !fixed && faulted === def.fault && !options.notReproduced ? 504 : 502) : 200, body: faulted ? 'failed' : 'ok', headers: {}, complete: true }],
            serverLog: { alive: true, lines: [] }, dbChanges: [], flowTimeoutMs: 1000, elapsedMs: 10,
            appliedFaults: faulted ? [[host, faulted]] : [], outsideCalls: !faulted && options.healthy ? options.healthy(host, fixed) : { edge: [{ host, path, faultApplied: !!faulted, fault: faulted }],
              fake: faulted ? (options.deliveries?.(faulted, fixed) ?? []) : [{ originalHost: host, path, bodySha256: 'digest' }] } };
        } };
    } };
  return { inputs, starts, closed, restores };
}

test('two clean attempts per version, separate records and fixed-only patch', async t => {
  const { inputs, starts, closed, restores } = setup(t);
  const { d, e } = await replayProof(inputs);
  assert.equal(d.pass, true, d.reason); assert.equal(e.pass, true, e.reason);
  assert.deepEqual(starts, [['/source', '/deps', undefined], ['/source', '/deps', '/fix.patch']]);
  assert.deepEqual(closed, [false, true]);
  assert.deepEqual(restores, [...Array(32).fill(false), ...Array(32).fill(true)]);
  assert.deepEqual(d.faults.map(r => r.fault).sort(), ['bad_json','empty_body','http500','rate_limit','refused','reset','slow','timeout']);
  for (const row of d.faults) for (const side of ['original', 'fixed']) {
    assert.equal(row[side].length, 2);
    assert.ok(row[side].every(a => a.applied));
  }
  for (const side of ['original', 'fixed']) assert.ok(existsSync(inputs.ctx.path('replay', side, 'cases', 'notification.json')));
});
test('stacked replay compares the base to the cumulative fix for both parts', async t => {
  const { inputs, starts } = setup(t);
  const { d, e } = await replayProof({ ...inputs, basePatch: '/base.patch' });
  assert.ok(d.pass, d.reason); assert.ok(e.pass, e.reason);
  assert.deepEqual(starts.map(s => s[2]), ['/base.patch', '/fix.patch']);
});
test('changed healthy call fails e independently; missing original finding fails d independently', async t => {
  const changed = await replayProof(setup(t, { changed: true }).inputs);
  assert.ok(changed.d.pass); assert.ok(!changed.e.pass);
  const absent = await replayProof(setup(t, { notReproduced: true }).inputs);
  assert.ok(!absent.d.pass); assert.ok(absent.e.pass);
});
test('healthy proof ignores local bookkeeping and DNS but preserves outside retries and recipients', async t => {
  for (const difference of ['bookkeeping', 'extra', 'missing', 'duplicate', 'recipient', 'loopback port', 'loopback host', 'edge retry']) {
    const healthy = (host, fixed) => {
      const db = { host: '127.0.0.1', port: 4242, method: 'POST', path: '/rest/v1/log' };
      const call = { host, method: 'POST', path: '/send', status: 200, elapsedMs: fixed ? 8 : 15 };
      const edge = fixed ? [call, db, db, { host, protocol: 'dns' }] : [db, call];
      if (fixed && difference === 'edge retry') edge.push(call);
      if (fixed && difference === 'loopback port') edge.push({ ...db, port: 4243 });
      if (fixed && difference === 'loopback host') edge.push({ ...db, host: 'localhost' });
      const receipt = { ...call, fixtureRecipient: (fixed && difference === 'recipient' ? 'a' : 'b').repeat(64) };
      const fake = [receipt];
      if ((difference === 'extra' && fixed) || (difference === 'missing' && !fixed)) fake.push({ ...receipt, path: '/other' });
      if (difference === 'duplicate' && fixed) fake.push(receipt);
      return { edge, fake };
    };
    const { e } = await replayProof(setup(t, { healthy }).inputs);
    assert.equal(e.pass, difference === 'bookkeeping', difference);
    assert.match(e.reason, /backend writes differ: original 1, fixed 2/);
    assert.deepEqual(e.backendDifferences.map(d => [d.attempt, d.original.writes, d.fixed.writes]), [[1, 1, 2], [2, 1, 2]]);
  }
});
test('lost fault-time receipt fails d and quotes both lists, but dropping a duplicate passes', async t => {
  const receipt = bodySha256 => ({ host: 'secondary.invalid', method: 'POST', path: '/messages', bodySha256 });
  for (const duplicate of [false, true]) {
    const deliveries = (fault, fixed) => fault !== 'reset' ? [] : fixed ? [receipt('a')] : [receipt('a'), receipt(duplicate ? 'a' : 'b')];
    const { d, e } = await replayProof(setup(t, { deliveries }).inputs);
    assert.equal(e.pass, true);
    assert.equal(d.pass, duplicate);
    if (!duplicate) assert.match(d.reason, /the fix delivers less than the original during reset: original .*"a","b".*fixed .*"a"/);
  }
});
test('a dropped destination or recipient cannot be replaced by another at the same count', async t => {
  const receipt = { host: 'secondary.invalid', method: 'POST', path: '/send', fixtureRecipient: 1, bodySha256: 'first' };
  for (const replacement of [[], [{ ...receipt, path: '/other' }], [{ ...receipt, fixtureRecipient: 2 }]]) {
    const deliveries = (fault, fixed) => fault !== 'timeout' ? [] : fixed ? replacement : [receipt];
    const { d, e } = await replayProof(setup(t, { deliveries }).inputs);
    assert.equal(e.pass, true);
    assert.equal(d.pass, false);
    assert.match(d.reason, /the fix delivers less than the original during timeout/);
  }
});
test('a new finding on a non-evidence fault fails d', async t => {
  const { d } = await replayProof(setup(t, { newFinding: true }).inputs);
  assert.equal(d.pass, false);
  assert.match(d.reason, /New findings during slow: .*maxStatus/);
});
test('delivery findings reproduce despite different claims and quoted recipients', async t => {
  const receipt = { host: 'working.invalid', method: 'POST', path: '/send', fixtureRecipient: 1 };
  const { inputs } = setup(t, {
    healthy: host => ({ edge: [{ host, faultApplied: false }], fake: [{ host }, receipt] }),
    deliveries: (_, fixed) => fixed ? [receipt] : [],
  });
  const expect = { otherDestinationsDuringFault: true, everyRecipientDuringFault: true };
  inputs.caseDef = { ...def, expect };
  inputs.evidence.expect = expect;
  inputs.evidence.attempts = [1, 2].map(id => ({ ...bad, findings: Object.keys(expect).map(ruleId => ({
    ruleId, claim: `Missing [${id}]`, evidence: { 'healthy.recipients': `[${id}]` },
  })) }));
  const { d } = await replayProof(inputs);
  assert.ok(d.pass, d.reason);
});
test('different rules or R2 variants reject input before starting a replay', async t => {
  for (const [first, second] of [
    [{ ruleId: 'R1' }, { ruleId: 'R2' }],
    ...['kind', 'code'].map(key => ['deadline', 'incomplete-response'].map(value => ({ ruleId: 'R2', [key]: value }))),
  ]) {
    const { inputs, starts } = setup(t);
    inputs.evidence.attempts = [first, second].map(f => ({ ...bad, findings: [f] }));
    assert.match((await replayProof(inputs)).d.reason, /does not confirm the same application findings/);
    assert.equal(starts.length, 0);
  }
});
test('infrastructure findings cannot qualify a replay', async t => {
  const { inputs, starts } = setup(t);
  inputs.evidence.attempts = [0,1].map(() => ({ ...bad, findings: [{ ruleId: 'observation' }] }));
  assert.ok(!(await replayProof(inputs)).d.pass);
  assert.equal(starts.length, 0);
});
