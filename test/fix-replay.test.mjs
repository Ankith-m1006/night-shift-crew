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
      return { setPlan(c) { faulted = c?.fault; }, restore() { restores.push(fixed); }, close() { closed.push(fixed); }, redact: s => s,
        run() {
          const host = def.dependency, path = fixed && options.changed ? '/other' : '/send';
          return { response: [{ status: faulted ? (options.newFinding && fixed && faulted === 'slow' ? 504 : !fixed && faulted === def.fault && !options.notReproduced ? 504 : 502) : 200, body: faulted ? 'failed' : 'ok', headers: {}, complete: true }],
            serverLog: { alive: true, lines: [] }, dbChanges: [], flowTimeoutMs: 1000, elapsedMs: 10,
            appliedFaults: faulted ? [[host, faulted]] : [], outsideCalls: { edge: [{ host, path, faultApplied: !!faulted, fault: faulted }],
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
test('infrastructure findings cannot qualify a replay', async t => {
  const { inputs, starts } = setup(t);
  inputs.evidence.attempts = [0,1].map(() => ({ ...bad, findings: [{ ruleId: 'observation' }] }));
  assert.ok(!(await replayProof(inputs)).d.pass);
  assert.equal(starts.length, 0);
});
