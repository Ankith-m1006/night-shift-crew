import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { trackServer } from './server-pid.mjs';
export { cleanupStaleServers } from './server-pid.mjs';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { applySandboxShellConfinement, resolveSandboxShellConfinement } from '@future-agi/omega-core';
import { healthyPlan } from '../edge/plan.mjs';
import { SMTP_HOST } from './env.mjs';

const loopback = ['127.0.0.1', 'localhost', '[::1]'];
function localUrl(value) {
  const url = new URL(value);
  if (!loopback.includes(url.hostname) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Expected a loopback HTTP URL without credentials');
  return url;
}
function port(value) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('Invalid SMTP port');
  return value;
}
export function buildPlan({ staticMap, httpUrl, fakeSmtpPort, smtpHost = SMTP_HOST, smtpPort = 587, neutralReplies, recipientProfiles }) {
  localUrl(httpUrl);
  const redirects = Object.fromEntries(staticMap.hosts.external.filter(host => !loopback.includes(host)).map(host => [host, httpUrl]));
  redirects[`${smtpHost}:${port(smtpPort)}`] = `127.0.0.1:${port(fakeSmtpPort)}`;
  return healthyPlan({ redirects, allowHosts: loopback, neutralReplies, recipientProfiles });
}

function lockedCommand(root, temp, argv) {
  // LocalSandbox.run returns a completed result, not a live ChildProcess. Use Omega's
  // own required-mode Seatbelt profile/wrapper so we can stream logs and stop the group.
  const confinement = resolveSandboxShellConfinement({ root, mode: 'required', scratchDirectories: [temp] });
  if (!confinement.active || confinement.mechanism !== 'macos-seatbelt') throw new Error('Harness requires macOS Seatbelt');
  const crew = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
  if (!/^[\w./ -]+$/.test(crew)) throw new Error('Unrepresentable crew path for Seatbelt');
  const privateDirs = `^${crew.replaceAll('.', '[.]')}/runs/[^/]+/private(/|$)`;
  const profile = confinement.profile + `\n(deny file-read* file-write* (regex #"${privateDirs}"))\n`;
  return applySandboxShellConfinement({ ...confinement, profile }, argv[0], argv.slice(1));
}

export async function startServer({ workspace, command, env, healthUrl, planPath, callLog, runDir, instance, signal, timeoutMs = 90_000 }) {
  signal?.throwIfAborted();
  const root = realpathSync(workspace), health = localUrl(healthUrl);
  if (!Array.isArray(command) || !isAbsolute(command[0]) || command[0] === '/usr/bin/sandbox-exec')
    throw new Error('Expected an absolute server executable and its arguments');
  // Do not mistake a server left by a previous run for this one's healthy child.
  const probe = createServer();
  await new Promise((ok, fail) => {
    probe.once('error', fail);
    probe.listen(Number(health.port || (health.protocol === 'https:' ? 443 : 80)), health.hostname.replace(/^\[|\]$/g, ''), () => probe.close(ok));
  });
  const temp = mkdtempSync(join(root, '.night-harness-'));
  // Gate exec inside confinement: if the parent is killed before publishing the
  // PID, stdin closes, so the unrecorded server cannot bind its port.
  const locked = lockedCommand(root, temp, ['/bin/sh', '-c', 'read -r ready && exec "$@"', 'sh', ...command]);
  const logs = Object.fromEntries(['stdout', 'stderr'].map(stream => [stream, join(temp, `${stream}.log`)]));
  for (const path of Object.values(logs)) writeFileSync(path, '', { mode: 0o600 });
  const secrets = Object.entries(env).filter(([k, v]) => v && !v.startsWith('nsdummy-') && /key|token|secret|pass|database_url/i.test(k)).map(([, v]) => v);
  const marker = randomBytes(16).toString('hex');
  const child = spawn(locked.command, locked.args, { cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: {
    ...env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: temp, TMP: temp, TEMP: temp,
    NODE_OPTIONS: `--import ${new URL('../edge/preload.mjs', import.meta.url).href}`,
    NIGHT_SHIFT_SERVER_MARKER: marker, NIGHT_SHIFT_FAULT_PLAN: resolve(planPath), NIGHT_SHIFT_CALL_LOG: resolve(callLog),
  } });
  for (const stream of Object.keys(logs)) {
    createInterface({ input: child[stream], crlfDelay: Infinity }).on('line', line => {
      for (const value of secrets) line = line.replaceAll(value, '[redacted]');
      appendFileSync(logs[stream], line + '\n');
    });
  }
  const closed = new Promise(done => child.once('close', done));
  let spawnError;
  child.once('error', error => { spawnError = error; });
  const alive = () => !!child.pid && !spawnError && child.exitCode === null && child.signalCode === null;
  function signalGroup(signal) {
    if (!child.pid) return false;
    try { process.kill(-child.pid, signal); return true; }
    catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
  }
  let stopping, forget;
  const onAbort = () => { void stop().catch(() => {}); }; // stop() retains its result for teardown.
  child.stdin.on('error', error => { spawnError = error; });
  function stop() {
    return stopping ??= (async () => {
      signal?.removeEventListener('abort', onAbort);
      if (signalGroup('SIGTERM')) {
        for (let i = 0; i < 30 && signalGroup(0); i++) await delay(100);
        if (signalGroup(0)) signalGroup('SIGKILL');
      }
      await closed;
      if (forget) {
        for (let i = 0; i < 30 && signalGroup(0); i++) await delay(100);
        if (signalGroup(0)) throw new Error('Server group did not exit');
        forget();
      }
    })();
  }
  const mark = () => Object.fromEntries(Object.entries(logs).map(([k, path]) => [k, statSync(path).size]));
  const logLines = (since = {}) => Object.entries(logs).flatMap(([stream, path]) =>
    readFileSync(path).subarray(since[stream] ?? 0).toString().split('\n').filter(Boolean).map(line => ({ stream, line })));
  const deadline = Date.now() + timeoutMs;
  try {
    if (runDir && child.pid) forget = trackServer(runDir, child.pid, marker, instance);
    child.stdin.end('ready\n');
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (!alive()) throw new Error('Confined server failed to start');
      try {
        const pollTimeout = AbortSignal.timeout(Math.min(5000, Math.max(1, deadline - Date.now())));
        const res = await fetch(health, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, pollTimeout]) : pollTimeout });
        await res.body?.cancel();
        if (res.ok && alive() && !signal?.aborted) {
          signal?.addEventListener('abort', onAbort, { once: true });
          return { stop, alive, mark, logLines, logs, pid: child.pid };
        }
      } catch { /* not listening yet */ }
      await delay(150, undefined, { signal });
    }
    throw new Error('Confined server health check timed out');
  } catch (error) { await stop(); throw error; }
}
