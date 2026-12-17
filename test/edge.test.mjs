import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { observe } from '../src/judge/observe.mjs';
import { startFakeServices } from '../src/edge/fake-services.mjs';
import { healthyPlan, oneRulePlan, slowDelayMs, writePlan } from '../src/edge/plan.mjs';

import { registerSmtpTest } from './fixtures/smtp-check.mjs';

registerSmtpTest();

const preload = fileURLToPath(new URL('../src/edge/preload.mjs', import.meta.url));
const host = 'upstream.invalid';
const route = '/items?token=PRIVATE_QUERY';
const payload = 'PRIVATE_BODY_☕';
const bodySize = Buffer.byteLength(payload);
const clients = ['fetch', 'request'];
const run = (name, fn) => test(name, { timeout: 4900 }, fn);

// The same child handles successive IPC messages, so reload is tested in place.
const childSource = `
import { connect, createConnection, Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { request as httpRequest, get as httpGet } from 'node:http';
import { request as httpsRequest, get as httpsGet } from 'node:https';
process.on('message', async ({ client, url, method, body, abortMs }) => {
  const controller = new AbortController();
  const timer = abortMs && setTimeout(() => controller.abort(), abortMs);
  const start = performance.now();
  let result;
  try {
    const options = { method, signal: controller.signal, headers: { 'x-secret': 'PRIVATE_HEADER' } };
    if (['connect', 'createConnection', 'Socket', 'tls'].includes(client)) {
      const { hostname, port } = new URL(url);
      result = await new Promise((resolve, reject) => {
        const opts = { host: hostname, port, lookup() { throw Error('unexpected DNS lookup'); } };
        const socket = client === 'Socket' ? new Socket().connect(opts) : client === 'tls' ? connectTls(opts)
          : client === 'createConnection' ? createConnection(port, hostname) : connect(opts);
        socket.on('error', reject);
        socket.on('data', data => { resolve({ text: data.toString() }); socket.destroy(); });
        controller.signal.addEventListener('abort', () => {
          resolve({ aborted: !socket.destroyed && socket.connecting }); socket.destroy();
        }, { once: true });
      });
    } else if (client === 'fetch' || client === 'stream-fetch') {
      if (client === 'stream-fetch') {
        body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); } });
        options.duplex = 'half';
      }
      const res = await fetch(url, { ...options, body });
      result = { status: res.status, headers: Object.fromEntries(res.headers), text: await res.text() };
    } else {
      if (client === 'timeout-option') options.timeout = 50;
      const https = url.startsWith('https:');
      const call = client === 'get' ? (https ? httpsGet : httpGet) : (https ? httpsRequest : httpRequest);
      result = await new Promise((resolve, reject) => {
        const req = call(url, options, async res => {
          try {
            let text = '';
            for await (const chunk of res) text += chunk;
            resolve({ status: res.statusCode, headers: res.headers, text });
          } catch (e) { reject(e); }
        });
        if (client === 'timeout-option') req.once('timeout', () => {
          resolve({ advisory: !req.destroyed }); req.destroy();
        });
        req.on('error', reject);
        if (client !== 'get') req.end(body);
      });
    }
  } catch (e) { result = { error: [e.name, e.code, e.cause?.code] }; }
  clearTimeout(timer);
  process.send({ ...result, ms: performance.now() - start });
});`;

async function fixture(t, rule, { recordBodies = false, enabled = true, allowHosts = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'night-edge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls.jsonl');
  const serviceLog = join(dir, 'received.jsonl');
  const plan = join(dir, 'plan.json');
  const fake = await startFakeServices({ port: 0, logFile: serviceLog, recordBodies });
  t.after(() => fake.close());
  const options = { redirects: { [host]: fake.url }, allowHosts };
  const install = r => writePlan(plan, r ? oneRulePlan(r, options) : healthyPlan(options));
  await install(rule);
  const env = { ...process.env, NODE_OPTIONS: `--import "${preload}"` };
  delete env.NIGHT_SHIFT_FAULT_PLAN;
  delete env.NIGHT_SHIFT_CALL_LOG;
  if (enabled) Object.assign(env, { NIGHT_SHIFT_FAULT_PLAN: plan, NIGHT_SHIFT_CALL_LOG: log });
  const child = fork('--eval', [childSource], { execArgv: ['--input-type=module'], env, silent: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  async function call(client, { url = `http://${host}${route}`, method = 'POST', body = payload, abortMs } = {}) {
    const reply = once(child, 'message').then(([result]) => result);
    child.send({ client, url, method, body: method === 'GET' ? undefined : body, abortMs });
    return Promise.race([reply, exited.then(() => { throw Error(`child exited: ${stderr}`); })]);
  }
  return { fake, log, serviceLog, call, install };
}

const ruleFor = fault => ({ id: `test-${fault}`, match: { host, method: 'POST', pathPrefix: '/items' }, fault });
const readLines = async path => (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const finished = rows => rows.filter(row => row.phase === 'finished');
function assertPrivate(data) {
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE_HEADER|PRIVATE_BODY|PRIVATE_QUERY/);
}

test('slow delay defaults to half the budget and accepts a configured fraction', () => {
  assert.equal(slowDelayMs(1000), 500);
  assert.equal(slowDelayMs(1000, 0.2), 200);
  assert.throws(() => slowDelayMs(1000, 2), /slowFraction/);
});

run('request timeout option emits timeout without destroying the request', async t => {
  const { call } = await fixture(t, ruleFor('timeout'));
  const result = await call('timeout-option', { abortMs: 800 });
  assert.equal(result.advisory, true);
  assert.ok(result.ms >= 45);
});

run('healthy redirects reach the fake and both logs omit secrets', async t => {
  const { fake, call, log, serviceLog } = await fixture(t, null, { recordBodies: true });
  for (const client of clients) {
    const result = await call(client);
    assert.equal(result.status, 200);
    const json = JSON.parse(result.text);
    assert.ok(json.ok && json.id);
  }
  const lines = await readLines(log);
  assert.equal(lines.length, 2);
  for (const row of lines) {
    assert.ok(row.timestamp);
    assert.equal(row.protocol, 'http:');
    assert.equal(row.host, host);
    assert.equal(row.port, 80);
    assert.equal(row.method, 'POST');
    assert.equal(row.path.split('?')[0], '/items');
    assert.equal(row.bodySize, bodySize);
    assert.equal(row.status, 200);
    assert.ok(Number.isFinite(row.durationMs) && row.durationMs >= 0);
    assert.equal(row.fault, null);
    assert.equal(row.faultApplied, false);
    assert.equal(row.ruleId, null);
  }
  assertPrivate(lines);
  const received = await readLines(serviceLog);
  assert.deepEqual(fake.calls(), received);
  assert.equal(received.length, 2);
  for (const row of received) {
    assert.ok(row.timestamp);
    assert.equal(row.originalHost, host);
    assert.equal(row.method, 'POST');
    assert.equal(row.path.split('?')[0], '/items');
    assert.equal(row.bodySize, bodySize);
    assert.equal(row.bodySha256, createHash('sha256').update(payload).digest('hex'));
  }
});

for (const fault of ['timeout', 'slow', 'http500', 'refused', 'bad_json', 'empty_body', 'rate_limit', 'reset']) {
  run(`${fault} behaves and is logged for fetch and http.request`, async t => {
    const rule = { ...ruleFor(fault), delayMs: fault === 'slow' ? 150 : 0 };
    const { fake, call, log } = await fixture(t, rule);
    for (const client of clients) {
      const r = await call(client, { abortMs: fault === 'timeout' ? 300 : undefined });
      switch (fault) {
        case 'timeout':
          assert.ok(r.ms >= 270, `answered too soon: ${r.ms} ms`);
          assert.match(JSON.stringify(r.error), /AbortError|ABORT_ERR|ETIMEDOUT/);
          break;
        case 'refused': case 'reset':
          assert.ok(r.error?.includes(fault === 'reset' ? 'ECONNRESET' : 'ECONNREFUSED'));
          break;
        case 'slow':
          assert.ok(r.ms >= 140, `answered too soon: ${r.ms} ms`);
          assert.equal(r.status, 200);
          assert.equal(JSON.parse(r.text).ok, true);
          break;
        case 'http500':
          assert.equal(r.status, 500);
          assert.ok(JSON.parse(r.text));
          break;
        case 'bad_json':
          assert.equal(r.status, 200);
          assert.match(r.headers['content-type'], /^application\/json/i);
          assert.ok(r.text.length);
          assert.throws(() => JSON.parse(r.text), SyntaxError);
          break;
        case 'empty_body':
          assert.equal(r.status, 200);
          assert.equal(r.text, '');
          break;
        case 'rate_limit':
          assert.equal(r.status, 429);
          assert.ok(r.headers['retry-after']);
      }
    }
    assert.equal(fake.calls().length, fault === 'slow' ? 2 : 0);
    const lines = await readLines(log);
    assert.deepEqual(lines.map(row => row.phase), ['started', 'finished', 'started', 'finished']);
    assert.equal(lines[0].callId, lines[1].callId);
    assert.equal(lines[2].callId, lines[3].callId);
    assert.notEqual(lines[0].callId, lines[2].callId);
    for (const row of finished(lines)) {
      assert.equal(row.fault, fault);
      assert.equal(row.faultApplied, true);
      assert.equal(row.ruleId, rule.id);
      if (['timeout', 'refused', 'reset'].includes(fault)) assert.ok(row.errorCode);
      else assert.equal(row.status, { http500: 500, rate_limit: 429 }[fault] ?? 200);
    }
    assertPrivate(lines);
  });
}

run('observation records an applied timeout before the downstream call finishes', async t => {
  const { call, log } = await fixture(t, ruleFor('timeout'));
  // Warm the child before the timed flow. Its downstream request gets no abort signal.
  await call('request', { method: 'GET' });
  const server = createServer(() => { call('fetch').catch(() => {}); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const obs = await observe({ baseURL: `http://127.0.0.1:${server.address().port}`, requests: [{ path: '/' }],
    dbSnapshot: () => ({}), callLog: log, fakeServiceLog: () => [], flowTimeoutMs: 350 });
  assert.equal(obs.response[0].complete, false);
  assert.deepEqual(obs.appliedFaults, [[host, 'timeout']]);
  assert.deepEqual(obs.outsideCalls.edge.map(row => row.phase), ['started']);
});

run('timeout remains abortable while a streaming upload is still open', async t => {
  const { call, fake, log } = await fixture(t, ruleFor('timeout'));
  const r = await call('stream-fetch', { abortMs: 300 });
  assert.match(JSON.stringify(r.error), /AbortError|ABORT_ERR|ETIMEDOUT/);
  assert.equal(fake.calls().length, 0);
  const [row] = finished(await readLines(log));
  assert.equal(row.bodySize, 1);
  assert.equal(row.fault, 'timeout');
});

run('unlisted hosts are refused without contacting the listener', async t => {
  const { fake, call, log } = await fixture(t);
  // A real, reachable but unlisted destination makes a missed block observable
  // without risking a connection to a public service if the policy regresses.
  for (const client of clients) {
    const r = await call(client, { url: fake.url + route });
    assert.ok(r.error?.includes('ECONNREFUSED'));
    const outside = await call(client, { url: 'https://outside.invalid/status' });
    assert.ok(outside.error?.includes('ECONNREFUSED'));
  }
  assert.deepEqual(fake.calls(), []);
  const lines = finished(await readLines(log));
  assert.equal(lines.length, 4);
  for (const row of lines) {
    assert.equal(row.fault, 'blocked');
    assert.equal(row.errorCode, 'ECONNREFUSED');
  }
});

run('fetch rechecks the destination of a Location redirect', async t => {
  const { call, fake, log } = await fixture(t, null, { allowHosts: ['localhost'] });
  const server = createServer((req, res) => res.writeHead(302, { location: fake.url }).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const r = await call('fetch', { url: `http://localhost:${server.address().port}/`, method: 'GET' });
  assert.ok(r.error?.includes('ECONNREFUSED'));
  assert.deepEqual(fake.calls(), []);
  assert.deepEqual(finished(await readLines(log)).map(row => row.fault), [null, 'blocked']);
});

run('plan reload scopes matching-call counters and restores healthy behaviour', async t => {
  const { call, install } = await fixture(t);
  const status = async (client, options) => (await call(client, options)).status;
  assert.equal(await status('request'), 200);
  await sleep(25); // Allow distinct mtimes even on coarser CI filesystems.
  await install({ ...ruleFor('http500'), afterCalls: 1, maxFaults: 1 });
  assert.equal(await status('request', { method: 'GET' }), 200);
  assert.equal(await status('fetch', { url: `http://${host}/unmatched` }), 200);
  assert.equal(await status('fetch'), 200);
  assert.equal(await status('request'), 500);
  assert.equal(await status('request'), 200);
  await sleep(25);
  await install(ruleFor('rate_limit'));
  assert.equal(await status('fetch'), 429);
  await sleep(25);
  await install(null);
  assert.equal(await status('request'), 200);
});

run('http.get, https.get and https.request use the redirect policy', async t => {
  const { call, fake, log } = await fixture(t);
  for (const [scheme, client] of [['http', 'get'], ['https', 'get'], ['https', 'request']]) {
    const r = await call(client, { url: `${scheme}://${host}/health`, method: 'GET' });
    assert.equal(r.status, 200);
  }
  const rows = fake.calls();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.originalHost, host);
    assert.equal(row.bodySha256, undefined);
  }
  assert.deepEqual((await readLines(log)).map(row => row.protocol), ['http:', 'https:', 'https:']);
});

run('explicitly allowed loopback traffic reaches its original port', async t => {
  const { fake, call, log } = await fixture(t, null, { allowHosts: ['127.0.0.1'] });
  for (const client of clients) assert.equal((await call(client, { url: fake.url + route })).status, 200);
  assert.equal(fake.calls().length, 2);
  const lines = await readLines(log);
  assert.deepEqual(lines.map(row => row.port), [fake.port, fake.port]);
});

run('all socket factories refuse outside hosts without DNS, even if HTTP allows them', async t => {
  const { call, log } = await fixture(t, null, { allowHosts: [host] });
  for (const client of ['connect', 'createConnection', 'Socket', 'tls']) {
    const result = await call(client, { url: `tcp://${host}:2525` });
    assert.ok(result.error?.includes('ECONNREFUSED'), JSON.stringify(result));
  }
  const rows = finished(await readLines(log));
  assert.deepEqual(rows.map(r => r.protocol), ['tcp:', 'tcp:', 'tcp:', 'tls:']);
  for (const r of rows) assert.deepEqual([r.host, r.port, r.fault, r.errorCode], [host, 2525, 'blocked', 'ECONNREFUSED']);
});

run('loopback sockets apply only matching TCP faults and never dial for timeout/refused/reset', async t => {
  let accepts = 0;
  const server = createTcpServer(s => { accepts++; s.end('hello'); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(r => server.close(r)));
  const { port } = server.address();
  const { call, log, install } = await fixture(t);
  const send = abortMs => call('connect', { url: `tcp://localhost:${port}`, abortMs });
  const rule = { id: 'socket-rule', match: { host: 'localhost', port } };
  for (const spec of [null, { ...rule, fault: 'http500' }, { ...rule, match: { port: port + 1 }, fault: 'refused' }]) {
    await install(spec);
    assert.equal((await send()).text, 'hello');
  }
  for (const fault of ['timeout', 'refused', 'reset', 'slow']) {
    await install({ ...rule, fault, delayMs: 120 });
    const r = await send(fault === 'timeout' ? 250 : undefined);
    if (fault === 'timeout') assert.equal(r.aborted, true);
    else if (fault === 'slow') { assert.ok(r.ms >= 110); assert.equal(r.text, 'hello'); }
    else assert.ok(r.error?.includes(fault === 'reset' ? 'ECONNRESET' : 'ECONNREFUSED'));
    assert.equal(accepts, fault === 'slow' ? 4 : 3);
  }
  const rows = finished(await readLines(log));
  assert.deepEqual(rows.map(r => r.fault), [null, null, null, 'timeout', 'refused', 'reset', 'slow']);
  assert.ok(rows.slice(3).every(r => r.ruleId === rule.id));
});

run('preload is inert without either environment variable', async t => {
  const { fake, call } = await fixture(t, null, { enabled: false });
  for (const client of clients) assert.equal((await call(client, { url: fake.url })).status, 200);
  assert.equal(fake.calls().length, 2);
});
