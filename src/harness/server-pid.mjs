// Only signal a detached group when a current member still carries its launch marker.
// A PID file alone is not proof: the OS may have recycled the numeric group ID.
import { execFileSync } from 'node:child_process';
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function instanceSuffix(instance) {
  if (instance === undefined) return '';
  if (!['original', 'patched'].includes(instance)) throw Error('Invalid harness instance');
  return `-${instance}`;
}
const fileFor = (runDir, instance) => join(runDir, 'private', `server${instanceSuffix(instance)}.pid`);
const validPid = n => Number.isSafeInteger(n) && n > 1;
function exists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { if (err.code === 'ESRCH') return false; throw err; }
}
function identifiesGroup({ pid, marker }) {
  const options = { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const members = execFileSync('/usr/bin/pgrep', ['-g', String(pid), '.'], options).trim().split(/\s+/);
    for (const member of members.filter(n => /^\d+$/.test(n))) {
      let command;
      try { command = execFileSync('/bin/ps', ['eww', '-p', member, '-o', 'command='], options); }
      catch (err) { if (err.status === 1) continue; throw err; }
      if (command.split(/\s+/).includes(`NIGHT_SHIFT_SERVER_MARKER=${marker}`)) return true;
    }
    return false;
  } catch (err) {
    if (err.status === 1) return false;
    // Never expose a ps command's captured environment.
    throw Error('Could not inspect recorded server group');
  }
}

export function trackServer(runDir, pid, marker, instance) {
  const path = fileFor(runDir, instance), temp = `${path}.${marker}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const text = JSON.stringify({ owner: process.pid, pid, marker });
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  try { linkSync(temp, path); } finally { rmSync(temp, { force: true }); }
  return () => { if (readFileSync(path, 'utf8') === text) rmSync(path); };
}

export async function cleanupStaleServer(runDir, { instance, alive = exists, matches = identifiesGroup, kill = process.kill.bind(process), wait = delay } = {}) {
  const path = fileFor(runDir, instance);
  const privateDir = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (!privateDir) return;
  if (!privateDir.isDirectory()) throw Error('Invalid run private directory');
  let record;
  try { record = JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return; throw Error('Unreadable server PID file'); }
  const { pid, owner, marker } = record;
  if (!validPid(pid) || !validPid(owner) || !/^[a-f\d]{32}$/.test(marker)) throw Error('Invalid server PID file');
  if (alive(owner)) throw Error('Recorded server has a live runner');
  if (alive(-pid)) {
    if (!matches(record)) throw Error('Cannot verify recorded server group; refusing to signal it');
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (!alive(-pid)) break;
      if (!matches(record)) throw Error('Recorded group identity changed');
      try { kill(-pid, signal); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      for (let i = 0; i < 30 && alive(-pid); i++) await wait(100);
    }
    if (alive(-pid)) throw Error('Recorded server group did not exit');
  }
  if (alive(pid)) throw Error('Recorded server PID is still live');
  const current = JSON.parse(readFileSync(path, 'utf8'));
  if (current.pid !== pid || current.owner !== owner || current.marker !== marker) throw Error('Server PID record changed');
  rmSync(path);
}

// A new run ID can use the same port as an interrupted run. Inspect only sibling
// run folders, and fail before changing the DB if another runner is still active.
export async function cleanupStaleServers(runDir, options) {
  if (!lstatSync(runDir).isDirectory()) throw Error('Invalid run directory');
  const parent = dirname(runDir);
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const other = join(parent, entry.name);
    // Single and paired-original share a port and database; the patched
    // side must not inspect/signal its active peer in this same run.
    for (const instance of options?.instance === 'patched' ? ['patched'] : [undefined, 'original']) {
      if (resolve(other) !== resolve(runDir) || options?.nonSalon || instance !== options?.instance) {
        let state;
        try { state = JSON.parse(readFileSync(join(other, 'private', `salon${instanceSuffix(instance)}`, 'state.json'), 'utf8')); }
        catch (err) { if (err.code !== 'ENOENT') throw Error('Unreadable salon recovery state'); }
        if (state !== undefined && !['parked', 'idle'].includes(state?.phase)) throw Error('Resume the interrupted salon before opening another harness');
      }
      await cleanupStaleServer(other, { ...options, instance });
    }
  }
  if (options?.instance === 'patched') return;
  const dir = dirname(fileFor(runDir));
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw Error('Invalid run private directory');
  const { alive = exists, onRemoved = name => console.info(`Removed stale private/${name}`) } = options ?? {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('pronto-')) continue;
    // Current archives publish their owner atomically at mkdtemp, even before
    // server.pid exists or between servers. Legacy directories have no PID.
    const owner = /^pronto-(\d+)-/.exec(entry.name);
    if (owner && (!validPid(Number(owner[1])) || alive(Number(owner[1])))) continue;
    rmSync(join(dir, entry.name), { recursive: true });
    onRemoved(entry.name);
  }
}
