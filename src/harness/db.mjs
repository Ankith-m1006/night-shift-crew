import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, open, realpath, rename, rm } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { dirname, isAbsolute, relative } from 'node:path';
import { CREW_ROOT } from '../run.mjs';
import { createInterface } from 'node:readline';
import { snapshot } from '../judge/observe.mjs';

const dockerBins = ['/opt/homebrew/bin/docker', '/usr/local/bin/docker',
  '/Applications/Docker.app/Contents/Resources/bin/docker', '/usr/bin/docker'];

async function executable(path) {
  if (path !== undefined && !isAbsolute(path)) throw Error('dockerPath must be absolute');
  for (const bin of path === undefined ? dockerBins : [path]) {
    try { await access(bin, constants.X_OK); return bin; } catch { /* try next */ }
  }
  throw Error('No executable Docker CLI found; supply an absolute dockerPath');
}

async function exec({ container, dockerPath, database = 'postgres', user = 'postgres', timeoutMs = 120_000 },
  program, flags, stdio, interactive = false) {
  if (typeof container !== 'string' || !/^[\w][\w.-]*$/.test(container)) throw Error('Invalid database container');
  // In particular, never let libpq interpret a supplied database as a connection URI.
  for (const name of [database, user]) if (typeof name !== 'string' || !/^[\w][\w.-]*$/.test(name)) throw Error('Invalid database or role name');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw Error('Invalid database command timeout');
  // Killing the Docker client alone can leave a restore running inside the container.
  const child = spawn(await executable(dockerPath), ['exec', ...(interactive ? ['-i'] : []), container,
    'timeout', '-s', 'KILL', `${timeoutMs / 1000}s`, program, '--username', user, '--dbname', database, ...flags],
    { stdio, timeout: timeoutMs, killSignal: 'SIGKILL' });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(Error(`${program} failed (${signal ?? code}); database output withheld`)));
  });
  return { child, done };
}

// dumpPath belongs in a private harness folder, never in the target's workspace.
// Publish only a completed custom-format archive. A failed dump leaves the old one intact.
export async function dumpDatabase(options) {
  const { dumpPath } = options;
  if (!dumpPath || !dumpPath.endsWith('.dump')) throw Error('Expected a .dump archive');
  const folder = relative(await realpath(CREW_ROOT), await realpath(dirname(dumpPath)));
  if (!/^(?:\.cache|runs\/[^/]+\/private)(?:\/|$)/.test(folder)) throw Error('Database archive must be in cache or a private run directory');
  const temp = `${dumpPath}.${randomUUID()}.tmp`;
  const file = await open(temp, 'wx', 0o600);
  try {
    const { done } = await exec(options, 'pg_dump', ['--format=custom'], ['ignore', file.fd, 'ignore']);
    await done;
    if (!(await file.stat()).size) throw Error('Empty database dump');
    await rename(temp, dumpPath);
  } finally { await file.close(); await rm(temp, { force: true }); }
}

// Run against the dedicated target DB with writers quiesced. --clean replaces the
// archived objects (including sequence states); unrelated newly-created objects
// are not pruned. Roll back the whole restore on a SQL error.
export async function restoreDatabase(options) {
  const start = performance.now();
  const file = await open(options.dumpPath, 'r');
  try {
    const { done } = await exec(options, 'pg_restore', ['--clean', '--if-exists', '--single-transaction', '--exit-on-error'],
      [file.fd, 'ignore', 'ignore'], true);
    await done;
    return { elapsedMs: Math.round(performance.now() - start) };
  } finally { await file.close(); }
}

function queries(schemas) {
  if (!Array.isArray(schemas) || !schemas.length || schemas.some(s => typeof s !== 'string' || !s || /[\x00-\x1f]/.test(s))) throw Error('Expected nonempty schema names');
  // Let Postgres quote discovered identifiers. Generate one header followed by row
  // records per table, in a single consistent read-only transaction. PK values are
  // encoded in the database, preserving composite keys and full integer precision.
  const literals = schemas.map(s => `'${s.replaceAll("'", "''")}'`).join(',');
  return `SET standard_conforming_strings = on;
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT format($query$
SELECT json_build_array(%L::text);
SELECT json_build_array(%L::text, %s, to_jsonb(t)) FROM ONLY %I.%I AS t
ORDER BY (to_jsonb(t)::text) COLLATE "C";
$query$, format('%I.%I', t.table_schema, t.table_name), format('%I.%I', t.table_schema, t.table_name),
CASE WHEN pk.cols IS NULL THEN 'NULL' ELSE 'jsonb_build_array(' || pk.cols || ')::text' END,
t.table_schema, t.table_name)
FROM information_schema.tables t
LEFT JOIN LATERAL (
  SELECT string_agg(format('t.%I', k.column_name), ', ' ORDER BY k.ordinal_position) AS cols
  FROM information_schema.table_constraints c JOIN information_schema.key_column_usage k
  USING (constraint_catalog, constraint_schema, constraint_name, table_schema, table_name)
  WHERE c.table_schema=t.table_schema AND c.table_name=t.table_name AND c.constraint_type='PRIMARY KEY'
) pk ON true
WHERE t.table_type='BASE TABLE' AND t.table_schema IN (${literals})
ORDER BY t.table_schema COLLATE "C", t.table_name COLLATE "C"
\\gexec
COMMIT;
`;
}

// Return raw rows only to the in-process judge. Never log SQL, rows or stderr.
export async function readTables(options) {
  const sql = queries(options.schemas ?? ['public']);
  const { child, done } = await exec(options, 'psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1'], ['pipe', 'pipe', 'ignore'], true);
  const tables = Object.create(null);
  const input = new Promise((resolve, reject) => {
    child.stdin.once('error', reject);
    child.stdin.end(sql, resolve);
  });
  async function collect() {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const copies = new Map();
    for await (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch { throw Error('Invalid database snapshot output'); }
      const [table, key, row] = record;
      if (record.length === 1) { tables[table] = new Map(); copies.clear(); continue; }
      // A keyless table has multiset identity: represent duplicate rows separately.
      let id = key;
      if (id === null) {
        const digest = createHash('sha256').update(line).digest('hex');
        const n = copies.get(digest) ?? 0;
        copies.set(digest, n + 1); id = `${digest}:${n}`;
      }
      tables[table].set(id, row);
    }
  }
  try { await Promise.all([input, collect(), done]); }
  catch (err) { child.kill(); throw err; }
  return tables;
}

// One scalar only: no row data, credentials or Docker diagnostics in telemetry.
export async function databaseSizeBytes(options) {
  const { child, done } = await exec({ ...options, timeoutMs: 2000 }, 'psql',
    ['-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT pg_database_size(current_database())'], ['ignore', 'pipe', 'ignore']);
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (output.length + chunk.length <= 64) output += chunk;
    else { output = 'invalid'; child.kill('SIGKILL'); }
  });
  await done;
  const bytes = Number(output.trim());
  if (!/^\d+$/.test(output.trim()) || !Number.isSafeInteger(bytes)) throw Error('Invalid database size');
  return bytes;
}

export async function snapshotTables(options) { return snapshot(await readTables(options)); }
