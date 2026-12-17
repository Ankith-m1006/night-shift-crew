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
      let faulted = false;
      return { setPlan(c) { faulted = !!c; }, restore() { restores.push(fixed); }, close() { closed.push(fixed); }, redact: s => s,
        run() {
          const host = def.dependency, path = fixed && options.changed ? '/other' : '/send';
          return { response: [{ status: faulted ? (fixed || options.notReproduced ? 502 : 504) : 200, body: faulted ? 'failed' : 'ok', headers: {}, complete: true }],
            serverLog: { alive: true, lines: [] }, dbChanges: [], flowTimeoutMs: 1000, elapsedMs: 10,
            appliedFaults: faulted ? [[host, def.fault]] : [], outsideCalls: { edge: [{ host, path, faultApplied: faulted, fault: faulted ? def.fault : null }],
              fake: faulted ? [] : [{ originalHost: host, path, bodySha256: 'digest' }] } };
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
  assert.deepEqual(restores, [false,false,false,false,true,true,true,true]);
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
test('infrastructure findings cannot qualify a replay', async t => {
  const { inputs, starts } = setup(t);
  inputs.evidence.attempts = [0,1].map(() => ({ ...bad, findings: [{ ruleId: 'observation' }] }));
  assert.ok(!(await replayProof(inputs)).d.pass);
  assert.equal(starts.length, 0);
});
