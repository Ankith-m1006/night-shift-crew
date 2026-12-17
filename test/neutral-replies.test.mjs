import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { oneRulePlan, writePlan } from '../src/edge/plan.mjs';
import { buildPlan } from '../src/harness/server.mjs';
import { startFakeServices } from '../src/edge/fake-services.mjs';
import { prontoNeutralReplies } from '../targets/pronto/neutral-replies.mjs';

test('local fake selects neutral JSON by original host without changing recording', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neutral-replies-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const planPath = join(dir, 'plan.json');
  const service = await startFakeServices({ planPath, recordBodies: true });
  t.after(() => service.close());
  const healthy = buildPlan({ httpUrl: service.url, fakeSmtpPort: 2525,
    staticMap: { hosts: { external: [...Object.keys(prontoNeutralReplies), 'extra.invalid'] } },
    neutralReplies: { ...prontoNeutralReplies, 'extra.invalid': { accepted: true } } });
  writePlan(planPath, healthy);
  const body = 'synthetic body';
  async function post(host) {
    const res = await fetch(`${service.url}/send`, { method: 'POST', headers: { 'x-night-shift-original-host': host }, body });
    assert.equal(res.status, 200);
    return res.json();
  }
  assert.deepEqual(await post('api.telegram.org'), { ok: true });
  assert.deepEqual(await post('CHATAPI.VIBER.COM'), { status: 0 });
  assert.deepEqual(await post('graph.facebook.com'), {});
  assert.ok((await post('api.resend.com')).id);
  assert.deepEqual(await post('extra.invalid'), { accepted: true });
  const fallback = await post('unmapped.invalid');
  assert.equal(fallback.ok, true);
  assert.match(fallback.id, /^[\da-f-]{36}$/);
  const calls = service.calls();
  assert.equal(calls.length, 6);
  assert.equal(calls[1].originalHost, 'CHATAPI.VIBER.COM');
  assert.equal(calls[1].bodySize, Buffer.byteLength(body));
  assert.equal(calls[1].bodySha256, createHash('sha256').update(body).digest('hex'));
  assert.ok(!JSON.stringify(calls).includes(body));

  // Fault injection is upstream; the same running fake still serves unaffected hosts.
  const rule = { id: 'one', match: { host: 'api.telegram.org' }, fault: 'reset' };
  const faulted = oneRulePlan(rule, healthy);
  assert.deepEqual(faulted.neutralReplies, healthy.neutralReplies);
  faulted.neutralReplies['extra.invalid'] = { version: 2 };
  writePlan(planPath, faulted);
  assert.deepEqual(await post('extra.invalid'), { version: 2 });
  writePlan(planPath, healthy);
  assert.deepEqual(await post('extra.invalid'), { accepted: true });
  service.assertHealthy();
  const before = service.calls();
  await writeFile(planPath, 'invalid plan containing private fields');
  assert.equal((await fetch(service.url)).status, 500);
  assert.throws(service.assertHealthy, {message:'Fake service plan: SyntaxError'});
  assert.deepEqual(service.calls(), before);
});

test('a receipt-log write failure is reported as infrastructure, not delivery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'receipt-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await startFakeServices({logFile: dir});
  t.after(() => service.close());
  assert.equal((await fetch(service.url)).status, 500);
  assert.deepEqual(service.calls(), []);
  assert.throws(service.assertHealthy, /receipt write: EISDIR/);
});
