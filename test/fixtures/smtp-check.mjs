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
const client = String.raw`
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
const socket = connect(2525, 'smtp.invalid');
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
  }
} finally { socket.destroy(); }
`;

export function registerSmtpTest() {
  test('raw SMTP redirect records only envelope count and message metadata', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'night-smtp-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const logFile = join(dir, 'received.jsonl');
    const plan = join(dir, 'plan.json');
    const fake = await startFakeSmtp({ port: 0, logFile, originalHost: 'smtp.invalid', planPath: plan });
    t.after(() => fake.close());
    const edgeLog = join(dir, 'edge.jsonl');
    writePlan(plan, healthyPlan({ recipientProfiles: {'smtp.invalid':{aliases:{'first@private.invalid':1, 'second@private.invalid':2}}}, redirects: { 'smtp.invalid:2525': `127.0.0.1:${fake.port}` } }));
    await promisify(execFile)(process.execPath, ['--import', preload, '--input-type=module', '--eval', client], {
      env: { ...process.env, NIGHT_SHIFT_FAULT_PLAN: plan, NIGHT_SHIFT_CALL_LOG: edgeLog },
      timeout: 4000,
    });
    const body = 'Private ☕\r\n.dot\r\n';
    const [row, single] = (await readFile(logFile, 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    assert.ok(Number.isFinite(Date.parse(row.timestamp)));
    assert.deepEqual(row, {
      timestamp: row.timestamp, channel: 'smtp', originalHost: 'smtp.invalid', recipientCount: 2, bodySize: Buffer.byteLength(body),
      bodySha256: createHash('sha256').update(body).digest('hex'),
    });
    assert.deepEqual(single, {...row,timestamp:single.timestamp,recipientCount:1,fixtureRecipient:createHash('sha256').update('fixture-recipient:1').digest('hex')});
    assert.deepEqual(fake.calls(), [row,single]);
    fake.assertHealthy();
    assert.doesNotMatch(await readFile(edgeLog, 'utf8'), /private\.invalid|Private ☕/);
  });
}
