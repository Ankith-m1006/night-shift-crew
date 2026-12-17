import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startFakeSmtp } from '../../src/edge/fake-services.mjs';
import { healthyPlan, writePlan } from '../../src/edge/plan.mjs';

const preload = new URL('../../src/edge/preload.mjs', import.meta.url).href;
const smtpExchange = String.raw`
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { lookup, resolve4, resolve6 } from 'node:dns';
import { lookup as lookupAsync } from 'node:dns/promises';
import { promisify } from 'node:util';
async function resolveDestination() {
  assert.deepEqual(await lookupAsync('http.invalid', { family: 6, all: true }), [{ address: '::1', family: 6 }]);
  assert.deepEqual(await promisify(resolve6)('smtp.invalid', { ttl: true }), [{ address: '::1', ttl: 0 }]);
  assert.deepEqual(await promisify(resolve4)('smtp.invalid'), ['127.0.0.1']);
  await assert.rejects(lookupAsync('outside.invalid'), { code: 'ENOTFOUND' });
  const address = await new Promise((resolve, reject) => lookup('smtp.invalid', (err, ip, family) => {
    if (err) return reject(err);
    assert.equal(family, 4);
    resolve(ip);
  }));
  assert.equal(address, '127.0.0.1');
  return address;
}
const destination = process.env.TEST_SMTP_DNS === 'yes' ? await resolveDestination() : 'smtp.invalid';
if (process.env.TEST_SMTP_RECOVERY === 'yes') {
  // Recovery replaces the plan while the mailer retains its numeric DNS answer.
  const { readFileSync, renameSync, writeFileSync } = await import('node:fs');
  const path = process.env.NIGHT_SHIFT_FAULT_PLAN;
  const plan = JSON.parse(readFileSync(path));
  writeFileSync(path + '.healthy', JSON.stringify({ ...plan, rules: [] }));
  renameSync(path + '.healthy', path);
}
const socket = connect(2525, destination);
const lines = createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
async function expect(code) {
  const { value } = await lines.next();
  assert.equal(value?.split(' ')[0], code);
}
try {
  await expect('220');
  for (const [command, code] of [
    ['EHLO client', '250'], ['MAIL FROM:<sender@private.invalid>', '250'],
    ['RCPT TO:<first@private.invalid>', '250'], ['RCPT TO:<second@private.invalid>', '250'],
    ['DATA', '354'], ['Private ☕\r\n..dot\r\n.', '250'],
    ['MAIL FROM:<sender@private.invalid>', '250'], ['RCPT TO:<first@private.invalid>', '250'],
    ['DATA', '354'], ['Private ☕\r\n..dot\r\n.', '250'], ['QUIT', '221'],
  ]) {
    socket.write(command + '\r\n');
    await expect(code);
    if (command.startsWith('MAIL FROM:')) {
      console.log(Date.now()); // Envelope started; body has not arrived at the service yet.
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
} finally { socket.destroy(); }
`;

export function registerSmtpTest() {
  for (const mode of ['raw', 'DNS-then-connect', 'cached DNS after recovery']) test(`${mode} SMTP redirect records only envelope count and message metadata`, async t => {
    const dnsFirst = mode !== 'raw', recovery = mode === 'cached DNS after recovery';
    const dir = await mkdtemp(join(tmpdir(), 'night-smtp-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const logFile = join(dir, 'received.jsonl');
    const plan = join(dir, 'plan.json');
    const fake = await startFakeSmtp({ port: 0, logFile, originalHost: 'smtp.invalid', planPath: plan });
    t.after(() => fake.close());
    const edgeLog = join(dir, 'edge.jsonl');
    const initial = healthyPlan({ recipientProfiles: {'smtp.invalid':{aliases:{'first@private.invalid':1, 'second@private.invalid':2}}}, redirects: { 'http.invalid': 'http://127.0.0.1', 'smtp.invalid:2525': `127.0.0.1:${fake.port}` } });
    if (recovery) initial.rules.push({ id: 'smtp-down', match: { host: 'smtp.invalid', port: 2525 }, fault: 'refused' });
    writePlan(plan, initial);
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', preload, '--input-type=module', '--eval', smtpExchange], {
      env: { ...process.env, TEST_SMTP_DNS: dnsFirst ? 'yes' : 'no', TEST_SMTP_RECOVERY: recovery ? 'yes' : 'no', NIGHT_SHIFT_FAULT_PLAN: plan, NIGHT_SHIFT_CALL_LOG: edgeLog },
      timeout: 4000,
    });
    const body = 'Private ☕\r\n.dot\r\n';
    const [row, single] = (await readFile(logFile, 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    const [firstEnvelope, secondEnvelope] = stdout.trim().split('\n').map(Number);
    assert.ok(Date.parse(row.timestamp) <= firstEnvelope);
    assert.ok(Date.parse(single.timestamp) > firstEnvelope && Date.parse(single.timestamp) <= secondEnvelope);
    assert.deepEqual(row, {
      timestamp: row.timestamp, channel: 'smtp', originalHost: 'smtp.invalid', recipientCount: 2, bodySize: Buffer.byteLength(body),
      bodySha256: createHash('sha256').update(body).digest('hex'),
    });
    assert.deepEqual(single, {...row,timestamp:single.timestamp,recipientCount:1,fixtureRecipient:createHash('sha256').update('fixture-recipient:1').digest('hex')});
    assert.deepEqual(fake.calls(), [row,single]);
    fake.assertHealthy();
    const calls = await readFile(edgeLog, 'utf8');
    assert.doesNotMatch(calls, /private\.invalid|Private ☕/);
    const finished = calls.trim().split('\n').map(line => JSON.parse(line)).filter(r => r.phase === 'finished');
    if (dnsFirst) {
      assert.ok(finished.some(r => r.protocol === 'dns' && r.host === 'smtp.invalid' && !r.fault));
      assert.ok(finished.some(r => r.protocol === 'dns' && r.host === 'outside.invalid' && r.fault === 'blocked'));
    }
    assert.ok(finished.some(r => r.protocol === 'tcp:' && r.host === 'smtp.invalid' && r.port === 2525 && !r.fault));
  });
}
