import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { requestsForFlow } from '../src/bad-night/case-requests.mjs';

const root = new URL('../', import.meta.url);
const load = async path => JSON.parse(await readFile(new URL(path, root), 'utf8'));
const request = step => requestsForFlow({ steps: [{ method: 'POST', path: '/api/local', ...step }] }, {});

test('starter Pronto cases reference a runnable starter request', async () => {
  const files = (await readdir(new URL('cases/pronto/', root))).filter(name => name.endsWith('.json'));
  const routes = [
    ['confirm-appointment', 'INTERNAL_API_SECRET', 'POST', '/api/email/confirm'],
    ['scheduled-notifications', 'CRON_SECRET', 'GET', '/api/cron/notify'],
  ];
  for (const [flowId, key, method, path] of routes) {
    for (const fault of ['http500', 'timeout']) {
      const id = `${flowId}-${fault}`;
      assert.ok(files.includes(`${id}.json`));
      const spec = await load(`cases/pronto/${id}.json`);
      assert.equal(spec.id, id);
      assert.equal(spec.flow, `flows/pronto/${flowId}.json`);
      assert.equal(spec.fault, fault);
      assert.equal(spec.dependency, 'api.telegram.org');
      const flow = await load(spec.flow);
      const value = `nsdummy-${randomUUID()}`;
      const [req] = requestsForFlow(flow, { [key]: value });
      assert.equal(req.method, method);
      assert.equal(req.path, path);
      assert.ok(req.headers.authorization === `Bearer ${value}`);
      if (method === 'POST') {
        assert.equal(req.headers['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(req.body), { appointmentId: '97437524-98ac-4bf3-b842-000000000041' });
      } else assert.equal(req.body, undefined);
      assert.ok(!JSON.stringify(flow).includes(value));
    }
  }
});

test('both retry cases repeat the original confirmation exactly', async () => {
  const original = await load('flows/pronto/confirm-appointment.json');
  for (const fault of ['timeout', 'http500']) {
    const c = await load(`cases/pronto/confirm-retry-after-${fault}.json`);
    assert.equal(c.fault, fault);
    assert.equal(c.dependency, 'api.telegram.org');
    assert.equal(c.expect.noRepeatDeliveries, true);
    assert.deepEqual((await load(c.flow)).steps, [...original.steps, ...original.steps]);
  }
});

test('form replay and anonymous steps do not need an ambient credential', () => {
  const [r] = request({ auth: 'none', form: { name: 'Tea & coffee' } });
  assert.equal(r.body, 'name=Tea+%26+coffee');
  assert.equal(r.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(r.headers.authorization, undefined);
  assert.throws(() => request({ form: {}, json: {} }), /not both/);
});

test('refuses nonlocal URLs, unsupported auth and literal credentials', () => {
  for (const path of ['https://other.test', '//other.test/path', '/\\other.test', '/\n/other.test']) {
    assert.throws(() => request({ path }), /origin-relative/);
  }
  for (const auth of ['owner', 'service:PATH']) assert.throws(() => request({ auth }), /auth marker/);
  assert.throws(() => request({ auth: 'service:CRON_SECRET' }), /dummy service credential/);
  assert.throws(() => request({ headers: { Authorization: 'placeholder' } }), /literal flow header/);
});
