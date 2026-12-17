import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { installDns } from './dns.mjs';
import { installSockets } from './sockets.mjs';
import { installHttp } from './node-http.mjs';
import { installFetch } from './fetch.mjs';

const { NIGHT_SHIFT_CALL_LOG: log, NIGHT_SHIFT_FAULT_PLAN: file } = process.env;
const none = { allowHosts: [], redirects: {}, rules: [] };
let revision, plan = none, counts = new Map();

// Clients can cache DNS answers across plan changes. Keep their identity, not
// the redirect target or fault: beginSocket reads both from the current plan.
const resolvedPeers = new Map();

function currentPlan() {
  if (!file) return none;
  try {
    const stat = statSync(file, { bigint: true });
    const version = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
    if (version !== revision) {
      plan = JSON.parse(readFileSync(file, 'utf8'));
      revision = version;
      counts.clear();
    }
    return plan ?? none;
  } catch {
    // Missing, partial and unreadable plans must never enable a real call.
    revision = undefined;
    return none;
  }
}

function loopback(host) {
  if (host === '::1') return host;
  if (host === 'localhost') return '127.0.0.1';
  if (host === '[::1]') return host;
  return isIP(host) === 4 && host.startsWith('127.') ? host : null;
}

const socketFaults = new Set(['timeout', 'slow', 'refused', 'reset']);

function matchRule(plan, host, port, method, path) {
  for (const [index, rule] of (plan.rules ?? []).entries()) {
    const m = rule.match ?? {};
    if (!method && (!socketFaults.has(rule.fault) || m.method || m.pathPrefix)) continue;
    if ((m.host && m.host !== host) || (m.port != null && Number(m.port) !== port) ||
        (m.method && m.method.toUpperCase() !== method) || (m.pathPrefix && !path.startsWith(m.pathPrefix))) continue;
    const seen = counts.get(index) ?? 0;
    counts.set(index, seen + 1);
    const n = seen - (rule.afterCalls ?? 0);
    if (n >= 0 && n < (rule.maxFaults ?? Infinity)) return rule;
  }
  return { fault: null };
}

function decision(fields, rule) {
  const start = performance.now(), timestamp = new Date().toISOString();
  const { fault, id: ruleId = null, delayMs = 0 } = rule;
  const common = { timestamp, ...fields, faultApplied: fault !== null, fault, ruleId, callId: randomUUID() };
  if (log && common.faultApplied) appendFileSync(log, JSON.stringify({ ...common, phase: 'started' }) + '\n');
  let logged = false;
  return { fault, delayMs, finish(outcome) {
    if (logged || !log) return;
    logged = true;
    appendFileSync(log, JSON.stringify({ ...common, phase: 'finished', ...outcome, durationMs: performance.now() - start }) + '\n');
  } };
}

function answerDns(name, family) {
  const host = String(name).toLowerCase(), redirects = currentPlan().redirects ?? {};
  const address = family === 6 ? '::1' : '127.0.0.1';
  const local = loopback(host);
  const ports = Object.keys(redirects).flatMap(key => {
    const match = /^(.+):(\d+)$/.exec(key);
    return match?.[1] === host ? [Number(match[2])] : [];
  });
  const allowed = local || Object.hasOwn(redirects, host) || ports.length;
  decision({ protocol: 'dns', host }, { fault: allowed ? null : 'blocked' })
    .finish({ errorCode: allowed ? null : 'ENOTFOUND' });
  if (!allowed) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host });
  const ip = local && host !== 'localhost' ? local.replace(/[\[\]]/g, '') : address;
  for (const port of ports) {
    const key = `${ip}:${port}`;
    // A numeric dial carries no hostname. Never guess between two resolved peers.
    if (!resolvedPeers.has(key)) resolvedPeers.set(key, host);
    else if (resolvedPeers.get(key) !== host) resolvedPeers.set(key, null);
  }
  return ip;
}

function beginSocket(host, port, protocol, isPipe) {
  const plan = currentPlan();
  const peer = `${host}:${port}`;
  if (resolvedPeers.has(peer)) {
    const original = resolvedPeers.get(peer);
    if (!original) return decision({ protocol, host, port }, { fault: 'blocked' });
    host = original;
  }
  const key = `${host === '::1' ? '[::1]' : host}:${port}`;
  let ip = loopback(host), targetPort = port;
  if (Object.hasOwn(plan.redirects ?? {}, key)) {
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(plan.redirects[key]);
    ip = match && loopback(match[1]);
    targetPort = match && Number(match[2]);
  }
  const allowed = !isPipe && ip && Number.isInteger(targetPort) && targetPort >= 0 && targetPort <= 65535;
  return { ip: ip === '[::1]' ? '::1' : ip, port: targetPort,
    ...decision({ protocol, host, port }, allowed ? matchRule(plan, host, port) : { fault: 'blocked' }) };
}

function begin(url, method) {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const host = url.hostname, plan = currentPlan();
  const redirected = Object.hasOwn(plan.redirects ?? {}, host);
  let target = new URL(url), rule = { fault: 'blocked' };
  try {
    if (redirected) {
      target = new URL(plan.redirects[host]);
      target.pathname = url.pathname;
      target.search = url.search;
    }
    const ip = loopback(target.hostname);
    if ((redirected || plan.allowHosts?.includes(host)) && ip && ['http:', 'https:'].includes(target.protocol)) {
      target.hostname = ip; // Never resolve a plan-supplied DNS name.
      rule = matchRule(plan, host, port, method, url.pathname);
    }
  } catch { rule = { fault: 'blocked' }; }
  return { target, redirected, ...decision({ method, protocol: url.protocol, host, port, path: url.pathname }, rule) };
}

if (file || log) {
  installDns(answerDns);
  installSockets(beginSocket);
  installHttp(begin);
  installFetch();
}
