import { compareStrings } from '../util/order.mjs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort(compareStrings).map(k => [k, canonical(value[k])]));
  return value;
}
export const hashObservation = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

// Adapter enumerates ALL tables as {table: Map<primaryKey,row> | rowWithId[]}.
export function snapshot(tables) {
  return Object.fromEntries(Object.entries(tables).map(([table, records]) => {
    const entries = records instanceof Map ? records : records.map(row => [row.id, row]);
    const rows = Array.from(entries, ([id, row]) => {
      if (id == null) throw Error(`Missing row identity in ${table}`);
      const content = Object.fromEntries(Object.entries(row).filter(([key]) => !/^(id|(?:created|updated)(?:_at|At)|timestamp)$/i.test(key)));
      return { id, hash: hashObservation(row), contentHash: hashObservation(content), ...(typeof row.host === 'string' && { deliveryHostHash: hashObservation(row.host) }), states: Object.entries(content).filter(([k, v]) => /(?:^|_)(state|status)$/i.test(k) && /^(sent|confirmed|pending|failed)$/i.test(v)).map(([, v]) => v) };
    });
    return [table, { count: rows.length, rows }];
  }));
}
export function changes(before, after) {
  const delta = [];
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = new Map(before[table]?.rows.map(r => [r.id, r]));
    for (const row of after[table]?.rows ?? []) {
      const prior = old.get(row.id);
      if (prior?.hash !== row.hash) delta.push({ table, kind: prior ? 'changed' : 'added', ...row });
      old.delete(row.id);
    }
    for (const row of old.values()) delta.push({ table, kind: 'removed', ...row });
  }
  return delta;
}
async function lines(source) {
  if (typeof source === 'function') return source();
  try { return (await readFile(source, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
async function request(baseURL, { path, ...options }, budget, stop) {
  const start = performance.now();
  const deadline = AbortSignal.timeout(Math.max(1, Math.ceil(budget)));
  const signal = stop ? AbortSignal.any([stop, deadline]) : deadline;
  const response = { status: null, headers: {}, body: '', complete: false, truncated: false };
  try {
    const res = await fetch(new URL(path, baseURL), { ...options, redirect: 'manual', signal });
    response.status = res.status;
    response.headers = Object.fromEntries([...res.headers].filter(([k]) => ['location', 'content-type'].includes(k)));
    const parts = []; let size = 0;
    for await (const chunk of res.body ?? []) {
      const keep = chunk.subarray(0, 65536 - size);
      if (keep.length) parts.push(Buffer.from(keep));
      size += keep.length;
      if (keep.length < chunk.length) response.truncated = true;
    }
    response.body = Buffer.concat(parts).toString(); response.complete = true;
  } catch (e) { response.error = e.cause?.code ?? e.name; }
  response.elapsedMs = performance.now() - start;
  return response;
}

// Supply a piped ChildProcess to capture both log streams and liveness.
export async function observe({ baseURL, requests, dbSnapshot, callLog, fakeServiceLog, appProcess, signal, flowTimeoutMs = 5000 }) {
  const dbBefore = snapshot(await dbSnapshot());
  const [edgeStart, fakeStart] = await Promise.all([lines(callLog), lines(fakeServiceLog)]);
  const serverLog = { lines: [], captured: Boolean(appProcess?.stdout && appProcess?.stderr) };
  const cleanup = [];
  for (const stream of ['stdout', 'stderr']) {
    const input = appProcess?.[stream]; if (!input) continue;
    const decoder = new StringDecoder(); let tail = '';
    const push = text => { const chunks = (tail + text).split(/\r?\n/); tail = chunks.pop(); serverLog.lines.push(...chunks.map(line => ({ stream, line }))); };
    const listener = chunk => push(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    input.on('data', listener);
    cleanup.push(() => { input.off('data', listener); push(decoder.end()); if (tail) serverLog.lines.push({ stream, line: tail }); });
  }
  const receiptOffsets = [], response = [], start = performance.now();
  try {
    for (const spec of requests) {
      if (response.length) receiptOffsets.push((await lines(fakeServiceLog)).length - fakeStart.length);
      const remaining = flowTimeoutMs - (performance.now() - start);
      if (remaining <= 0) break;
      signal?.throwIfAborted();
      const step = await request(baseURL, spec, remaining, signal); response.push(step);
      signal?.throwIfAborted();
      if (!step.complete) break;
    }
  } finally { for (const stop of cleanup) stop(); }
  const elapsedMs = performance.now() - start;
  serverLog.alive = appProcess ? appProcess.exitCode === null && appProcess.signalCode === null : null;
  const dbAfter = snapshot(await dbSnapshot());
  const [edge, fake] = await Promise.all([lines(callLog), lines(fakeServiceLog)]);
  // One call per observation, even if its finish arrives in a later flow.
  const previous = new Set(edgeStart.filter(row => row.phase === 'started').map(row => row.callId));
  const calls = new Map();
  for (const row of edge.slice(edgeStart.length)) {
    if (!previous.has(row.callId)) calls.set(row.callId ?? Symbol(), row);
  }
  const observed = [...calls.values()];
  return { response, receiptOffsets, elapsedMs, flowTimeoutMs, dbBefore, dbAfter, dbChanges: changes(dbBefore, dbAfter), serverLog,
    appliedFaults: observed.filter(row => row.faultApplied).map(row => [row.host, row.fault]),
    outsideCalls: { edge: observed, fake: fake.slice(fakeStart.length) } };
}
