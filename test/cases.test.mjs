import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { caseOptions, supervised, runCases } from '../src/bad-night/cases.mjs';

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
      const reply = replies[index++];
      if (reply instanceof Error) throw reply;
      const [status, body = 'ok', applied = true, receipts] = reply;
      return { response: [{ status, body, headers: {}, complete: true }], dbChanges: [{ table: 'jobs', kind: 'changed', id: 'test-sensitive', states: [], contentHash: 'same' }], serverLog: { alive: true, lines: [{ stream: 'stdout', line: 'test-sensitive' }] }, elapsedMs: 10, flowTimeoutMs: 1000,
        appliedFaults: plan && applied ? [[c.dependency, plan.fault]] : [],
        outsideCalls: { edge: [{ host: c.dependency, method: 'GET', path: '/test-sensitive', fault: plan?.fault, faultApplied: !!plan && applied }],
          fake: receipts ?? (plan ? [] : [{ originalHost: c.dependency, method: 'GET', path: '/test-sensitive', bodySha256: 'hash' }]) } };
    } };
  return { run, harness, execute: opts => runCases({ cases, run, openHarness: openHarness ?? (() => harness), ...opts }), calls, log, read: () => JSON.parse(readFileSync(join(dir, 'cases', 'notify.json'))) };
}
test('setup report uses only the sanitized diagnostic', async t => {
  const safeMessage = 'Fixture upsert failed for appointments: [redacted]';
  const s = suite(t, { openHarness() { throw Object.assign(Error('test-sensitive'), { stage: 'seed', safeMessage }); } });
  await s.execute();
  assert.deepEqual(s.read().attempts, [{ evidence: {}, phase: 'setup', stage: 'seed', result: 'could not run', message: safeMessage }]);
});
const good = [[200], [502, 'failed'], [200]];
test('delivery expectations compare accepted receipts per recipient, independently of recovery', async t => {
  const first = '1'.repeat(64), second = '2'.repeat(64);
  const send = (fixtureRecipient, originalHost) => ({ fixtureRecipient, originalHost, method: 'POST', path: '/send' });
  const a = send(first, 'working.invalid'), b = send(second, 'working.invalid'), down = send(second, c.dependency);
  const baseline = [a, b, down];
  const variant = { ...c, fixture: { dueRecipients: 2 }, expect: { otherDestinationsDuringFault: true, everyRecipientDuringFault: true } };
  for (const [actual, missing] of [
    [[a, b], []],
    [[a, a, down, { ...b, method: 'GET' }], ['otherDestinationsDuringFault', 'everyRecipientDuringFault']],
    [[a, { ...b, path: '/alternate' }], ['otherDestinationsDuringFault']]
  ]) {
    const trial = [[200, 'ok', true, baseline], [502, 'failed', true, actual], [200, 'ok', true, baseline]];
    const s = suite(t, { cases: [variant], replies: [...trial, ...trial] });
    const restored = [];
    s.harness.restore = (_, fixture) => restored.push(fixture);
    const [row] = await s.execute();
    assert.deepEqual(restored, Array(4).fill(variant.fixture));
    assert.equal(row.result, missing.length ? 'not as expected' : 'as expected');
    for (const attempt of row.attempts) {
      assert.deepEqual(attempt.findings.map(f => f.ruleId), missing);
      for (const { evidence, ruleId } of attempt.findings) {
        const field = ruleId === 'everyRecipientDuringFault' ? 'recipients' : 'destinations';
        assert.equal(JSON.parse(evidence[`healthy.${field}`]).length, 2);
        assert.ok(Array.isArray(JSON.parse(evidence[`faulted.${field}`])));
      }
    }
  }
});
test('each repeat restores baseline and fault state but preserves faulted DB for recovery', async t => {
  const s = suite(t, { replies: [...good, ...good] });
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const runPhase = s.harness.run.bind(s.harness);
  s.harness.run = () => {
    const obs = runPhase();
    obs.outsideCalls.edge[0].timestamp = new Date(now + 12).toISOString();
    for (const receipt of obs.outsideCalls.fake) receipt.timestamp = new Date(now + 37).toISOString();
    now += 2000;
    return obs;
  };
  const [row] = await s.execute();
  assert.equal(row.result, 'as expected');
  assert.deepEqual(s.read().attempts, row.attempts);
  for (const { evidence } of s.read().attempts) {
    assert.deepEqual(Object.keys(evidence), ['healthy', 'faulted', 'recovery']);
    for (const [phase, { hosts, fake, edge }] of Object.entries(evidence)) {
      assert.deepEqual(hosts, [c.dependency]);
      assert.deepEqual(fake, phase === 'faulted' ? [] : [{ startOffsetMs: 37, host: c.dependency, channel: 'http', method: 'GET', path: '/[removed]', bodySha256: 'hash' }]);
      assert.equal(edge.length, 1);
      assert.equal(edge[0].startOffsetMs, 12);
      assert.equal(edge[0].faultApplied, phase === 'faulted');
      assert.equal(edge[0].path, '/[removed]');
    }
  }
  assert.deepEqual(s.log, [['case.result', { id: c.id, result: row.result, pass: 1 }]]);
  const round = ['healthy','restore','run','restore','http500','run','healthy','run'];
  assert.deepEqual(s.calls, [...round, ...round, 'close']);
});
test('saved phase responses redact before truncating at a UTF-8 byte boundary', async t => {
  const prefix = 'x'.repeat(4085);
  const trial = [[200, 'test-sensitive'], [502, prefix + 'test-sensitive😀tail'], [200, 'back']];
  const s = suite(t, { replies: [...trial, ...trial] });
  await s.execute();
  for (const { evidence } of s.read().attempts) {
    assert.deepEqual(evidence.healthy.response, [{ status: 200, body: '[removed]' }]);
    assert.deepEqual(evidence.faulted.response, [{ status: 502, body: prefix + '[removed]' }]);
    assert.deepEqual(evidence.recovery.response, [{ status: 200, body: 'back' }]);
  }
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

test('phase errors retain a redacted diagnostic, even on confirmation', async t => {
  for (const [phase, first] of [['healthy', []], ['faulted', [[200]]], ['recovery', good.slice(0, 2)]]) {
    const [row] = await suite(t, { replies: [...good, ...first, Error('DB: test-sensitive')] }).execute();
    assert.equal(row.result, 'could not run');
    assert.equal(row.attempts[1].phase, phase);
    assert.equal(row.attempts[1].message, 'DB: [removed]');
    assert.ok(!JSON.stringify(row).includes('test-sensitive'));
  }
});

test('R8 uses the actual upstream error body and report keeps phase evidence', async t => {
  const trial = [[200], [502, '{"error":"unavailable"}'], [200]];
  const [row] = await suite(t, { replies: [...trial, ...trial] }).execute();
  assert.deepEqual(row.attempts[0].findings.map(f => f.ruleId), ['R8']);
  const evidence = row.attempts[0].evidence.faulted;
  assert.deepEqual(evidence.serverLog.lines, [{ stream: 'stdout', line: '[removed]' }]);
  assert.deepEqual(evidence.dbChanges, [{ table: 'jobs', kind: 'changed', id: '[removed]', states: [], contentHash: 'same' }]);
});

test('resume completes partial pass before reconfirming in file order', async t => {
  const s = suite(t, { cases: [c, { ...c, id: 'second' }], replies: Array(10).fill(good).flat() });
  await s.execute({ cases: [c] });
  const seen = [], printed = t.mock.method(console, 'log', () => {});
  s.run.secondsLeft = () => seen.length < 3 ? 60 : 0;
  await s.execute({ unattended: true, report: r => seen.push([r.pass, r.id]) });
  assert.deepEqual(s.log.filter(([event]) => event === 'case.skipped'), [['case.skipped', { id: c.id, reason: 'finished before resume' }]]);
  assert.deepEqual(printed.mock.calls.map(call => call.arguments), [[`case.skipped ${c.id}: finished before resume`]]);
  assert.deepEqual(seen, [[1, 'second'], [2, c.id], [2, 'second']]);
  assert.equal(JSON.parse(readFileSync(s.run.path('cases', 'pass-1', `${c.id}.json`))).pass, 1);
});

test('cases accepts a safe run id and existing limit flags', () => {
  const args = ['my-run', '--dir=cases/pronto', '--only=demo', '--max-minutes=0.5'];
  assert.deepEqual(caseOptions(args, {}), { dir: 'cases/pronto', only: 'demo', id: 'my-run', limits: { maxMinutes: 0.5 } });
  for (const invalid of ['../run', '--run-id=../run', '--max-minutes=NaN']) assert.throws(() => caseOptions(['--dir=cases/pronto', invalid], {}));
});

test('cases forwards the resolved CLI patch to harness setup', async t => {
  const s = suite(t, { replies: [...good, ...good] });
  const options = caseOptions(['--dir=cases/pronto', '--only=notify', '--patch=sample/fix.patch'], {});
  const starts = [];
  await s.execute({ ...options, openHarness(opts) { starts.push(opts.patchFile); return s.harness; } });
  assert.deepEqual(starts, [resolve('sample/fix.patch')]);
  for (const flags of [['--patch='], ['--patch=a', '--patch=b']])
    assert.throws(() => caseOptions(['--dir=cases/pronto', ...flags], {}));
});

test('signals stop after cleanup, log interruption and release the sleep assertion', async t => {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const s = suite(t), events = new EventEmitter();
    function launch(file, args) {
      assert.equal(file, '/usr/bin/caffeinate');
      assert.deepEqual(args, ['-i', '-w', String(process.pid)]);
      const awake = new EventEmitter();
      awake.kill = () => s.calls.push('released');
      queueMicrotask(() => awake.emit('spawn'));
      return awake;
    }
    s.harness.run = () => { events.emit(sig); throw Error('aborted'); };
    await supervised(s.run, signal => s.execute({ signal }), { events, platform: 'darwin', launch });
    assert.deepEqual(s.calls.slice(-2), ['close', 'released']);
    assert.deepEqual(s.log.map(([event]) => event), ['run.caffeinate', 'run.interrupted']);
    assert.deepEqual(s.log.at(-1)[1], { signal: sig });
    assert.ok(events.exitCode > 128);
    assert.equal(events.listenerCount(sig), 0);
  }
});
