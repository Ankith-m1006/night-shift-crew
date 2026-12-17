import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { installHttp } from './node-http.mjs';
import { installFetch } from './fetch.mjs';

const { NIGHT_SHIFT_CALL_LOG: log, NIGHT_SHIFT_FAULT_PLAN: file } = process.env;
const none = { allowHosts: [], redirects: {}, rules: [] };
let revision, plan = none, counts = new Map();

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
  if (host === 'localhost') return '127.0.0.1';
  if (host === '[::1]') return host;
  return isIP(host) === 4 && host.startsWith('127.') ? host : null;
}

function begin(url, method) {
  const start = performance.now(), timestamp = new Date().toISOString();
  const host = url.hostname, plan = currentPlan();
  const redirected = Object.hasOwn(plan.redirects ?? {}, host);
  let target = new URL(url), fault = 'blocked', ruleId = null, delayMs = 0;
  try {
    if (redirected) {
      target = new URL(plan.redirects[host]);
      target.pathname = url.pathname;
      target.search = url.search;
    }
    const ip = loopback(target.hostname);
    if ((redirected || plan.allowHosts?.includes(host)) && ip && ['http:', 'https:'].includes(target.protocol)) {
      target.hostname = ip; // Never resolve a plan-supplied DNS name.
      fault = null;
      for (const [index, rule] of (plan.rules ?? []).entries()) {
        const m = rule.match ?? {};
        if ((m.host && m.host !== host) || (m.method && m.method.toUpperCase() !== method) ||
            (m.pathPrefix && !url.pathname.startsWith(m.pathPrefix))) continue;
        const seen = counts.get(index) ?? 0;
        counts.set(index, seen + 1);
        const n = seen - (rule.afterCalls ?? 0);
        if (n < 0 || n >= (rule.maxFaults ?? Infinity)) continue;
        ({ fault, id: ruleId, delayMs = 0 } = rule);
        break;
      }
    }
  } catch { fault = 'blocked'; }
  let logged = false;
  return { target, redirected, fault, delayMs, finish({ status, errorCode, bodySize }) {
    if (logged || !log) return;
    logged = true;
    appendFileSync(log, JSON.stringify({ timestamp, method, protocol: url.protocol, host,
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), path: url.pathname,
      bodySize, status, errorCode, durationMs: performance.now() - start, faultApplied: fault !== null,
      fault, ruleId }) + '\n');
  } };
}

if (file || log) {
  installHttp(begin);
  installFetch();
}
