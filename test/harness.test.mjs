import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildEnv } from '../src/harness/env.mjs';
import { buildPlan } from '../src/harness/server.mjs';

import { upsertFixture } from '../targets/pronto/adapter.mjs';

test('fixture upsert survives pool reconnects without retrying constraint errors', async () => {
  const row = { id: 'fixture' }, waits = [];
  let responses = [503, 503, 201, 409];
  const db = { from(table) {
    assert.equal(table, 'businesses');
    return { upsert(actual, options) {
      assert.equal(actual, row); assert.deepEqual(options, { onConflict: 'id' });
      const status = responses.shift();
      return { status, error: status === 201 ? null : {} };
    } };
  } };
  const put = () => upsertFixture(db, 'businesses', row, ms => waits.push(ms));
  await put();
  await assert.rejects(put, /status 409/);
  assert.deepEqual(waits, [250, 500]);
  responses = Array(6).fill(503);
  await assert.rejects(put, /status 503/);
  assert.equal(responses.length, 0);
});

const staticMap = { hosts: { external: ['api.example.test', 'assets.example.test'], env: ['CHAT_TOKEN', 'SMTP_PASSWORD'] } };
const baseUrl = 'http://127.0.0.1:3333';

test('env uses adapter backend values, not example or inherited credentials', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'harness-env-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, '.env.example'), `# example only
LOCAL_SERVICE_KEY=example
LOCAL_DATABASE_URL=example
SMTP_HOST=mail.example.org
SMTP_PORT="2525" # non-default
SMTP_PASSWORD=example-password
export PAYMENT_API_KEY=do-not-copy
NEXT_PUBLIC_APP_URL=https://example.org
UNRELATED=do-not-copy
`);
  const backendEnv = async () => ({ LOCAL_SERVICE_KEY: 'fixture-local', LOCAL_DATABASE_URL: 'fixture-url', OTHER_KEY: 'unused' });
  const result = await buildEnv({ workspace, staticMap, baseUrl, backendEnv });
  const { env, dummySecrets, smtpHost, smtpPort } = result;
  assert.equal(env.LOCAL_SERVICE_KEY, 'fixture-local');
  assert.equal(env.LOCAL_DATABASE_URL, 'fixture-url');
  assert.equal(env.SMTP_HOST, smtpHost);
  assert.match(smtpHost, /\.test$/);
  assert.equal(smtpPort, 2525);
  assert.equal(env.SMTP_PORT, '2525');
  assert.equal(env.NEXT_PUBLIC_APP_URL, baseUrl);
  assert.equal(env.NEXT_TELEMETRY_DISABLED, '1');
  for (const unknown of ['HOME', 'OTHER_KEY', 'UNRELATED']) assert.ok(!Object.hasOwn(env, unknown));
  const expected = ['CHAT_TOKEN', 'SMTP_PASSWORD', 'PAYMENT_API_KEY'];
  for (const k of expected) assert.match(env[k], new RegExp(`^nsdummy-${k}-[0-9a-f]{8}$`));
  assert.deepEqual(new Set(dummySecrets), new Set(expected.map(k => env[k])));
  await writeFile(join(workspace, '.env.example'), 'SMTP_PORT=not-a-port\n');
  const other = await buildEnv({ workspace, staticMap, baseUrl });
  assert.equal(other.env.SMTP_PORT, '587');
  assert.notEqual(other.env.CHAT_TOKEN, env.CHAT_TOKEN);
});

test('healthy plan redirects mapped hosts and the SMTP socket only to loopback fakes', () => {
  const httpUrl = 'http://127.0.0.1:4012';
  const plan = buildPlan({ staticMap, httpUrl, fakeSmtpPort: 4013, smtpPort: 2525 });
  assert.deepEqual(plan.redirects, {
    'api.example.test': httpUrl, 'assets.example.test': httpUrl,
    'smtp.night-shift.test:2525': '127.0.0.1:4013',
  });
  assert.deepEqual(new Set(plan.allowHosts), new Set(['localhost', '127.0.0.1', '[::1]']));
  assert.deepEqual(plan.rules, []);
  assert.throws(() => buildPlan({ staticMap, httpUrl: 'https://not-a-fake.example', fakeSmtpPort: 25 }));
});
