import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCases } from '../src/bad-night/cases.mjs';

const c = { id: 'notify', flowSpec: { steps: [{}] }, fault: 'http500', dependency: 'notify.invalid', expect: { maxStatus: 503 } };
function suite(t, { replies, cases = [c], stop, openHarness } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [], log = [];
  let index = 0, plan;
  const run = { dir, path: (...parts) => join(dir, ...parts), log: { append: (...args) => log.push(args) }, checkpointGuard(where) { if (where === stop) throw Error('stop'); } };
  const harness = { restore() { calls.push('restore'); }, setPlan(p) { plan = p; calls.push(p?.fault ?? 'healthy'); }, close() { calls.push('close'); },
    redact: v => v.replaceAll('test-sensitive', '[removed]'), run() {
      calls.push('run');
      const [status, body = 'ok', applied = true] = replies[index++];
      return { response: [{ status, body, headers: {}, complete: true }], dbChanges: [], serverLog: { alive: true, lines: [] }, elapsedMs: 10, flowTimeoutMs: 1000,
        appliedFaults: plan && applied ? [[c.dependency, plan.fault]] : [],
        outsideCalls: { edge: [{ host: c.dependency, method: 'GET', path: '/test-sensitive', fault: plan?.fault, faultApplied: !!plan && applied }],
          fake: plan ? [] : [{ originalHost: c.dependency, method: 'GET', path: '/test-sensitive', bodySha256: 'hash' }] } };
    } };
  return { execute: () => runCases({ cases, run, openHarness: openHarness ?? (() => harness) }), calls, log, read: () => JSON.parse(readFileSync(join(dir, 'cases', 'notify.json'))) };
}
test('setup report uses only the sanitized diagnostic', async t => {
  const safeMessage = 'Fixture upsert failed for appointments: [redacted]';
  const s = suite(t, { openHarness() { throw Object.assign(Error('test-sensitive'), { stage: 'seed', safeMessage }); } });
  await s.execute();
  assert.deepEqual(s.read().attempts, [{ evidence: {}, phase: 'setup', stage: 'seed', result: 'could not run healthy', message: safeMessage }]);
});
const good = [[200], [502, 'failed'], [200]];
test('each repeat restores baseline and fault state but preserves faulted DB for recovery', async t => {
  const s = suite(t, { replies: [...good, ...good] });
  const [row] = await s.execute();
  assert.equal(row.result, 'as expected');
  assert.deepEqual(s.read().attempts, row.attempts);
  for (const { evidence } of s.read().attempts) {
    assert.deepEqual(Object.keys(evidence), ['healthy', 'faulted', 'recovery']);
    for (const [phase, { hosts, fake, edge }] of Object.entries(evidence)) {
      assert.deepEqual(hosts, [c.dependency]);
      assert.deepEqual(fake, phase === 'faulted' ? [] : [{ host: c.dependency, channel: 'http', method: 'GET', path: '/[removed]', bodySha256: 'hash' }]);
      assert.equal(edge.length, 1);
      assert.equal(edge[0].faultApplied, phase === 'faulted');
      assert.equal(edge[0].path, '/[removed]');
    }
  }
  assert.deepEqual(s.log, [['case.result', { id: c.id, result: row.result }]]);
  const round = ['healthy','restore','run','restore','http500','run','healthy','run'];
  assert.deepEqual(s.calls, [...round, ...round, 'close']);
});
test('stable violations retain rule IDs and quoted evidence', async t => {
  const bad = [[200], [504, 'at handler (test-sensitive.js:1:2)'], [500]];
  const [row] = await suite(t, { replies: [...bad, ...bad] }).execute();
  assert.equal(row.result, 'not as expected');
  const findings = row.attempts[0].findings;
  assert.deepEqual(findings.map(f => f.ruleId), ['R8', 'maxStatus', 'recovery']);
  assert.equal(findings[0].evidence['faulted.response[0].body (excerpt)'], '"at handler ([removed].js:1:2)"');
});
test('repeat must confirm the same checks, not just the same broad label', async t => {
  const [row] = await suite(t, { replies: [[200], [504], [200], [200], [502, 'failed', false], [200]] }).execute();
  assert.equal(row.result, 'flaky');
});
test('an unhealthy baseline skips the fault and proceeds to the next case', async t => {
  const rows = await suite(t, { replies: [[401], ...good, ...good], cases: [c, { ...c, id: 'second' }] }).execute();
  assert.deepEqual(rows.map(r => r.result), ['could not run healthy', 'as expected']);
});
test('guard stop between cases releases harness without running or logging the next case', async t => {
  const s = suite(t, { replies: [...good, ...good], cases: [c, { ...c, id: 'second' }], stop: 'before case second' });
  await assert.rejects(s.execute(), /stop/);
  assert.equal(s.calls.at(-1), 'close');
  assert.equal(s.log.length, 1);
});
