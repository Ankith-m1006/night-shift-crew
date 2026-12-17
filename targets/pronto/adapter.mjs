import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { CREW_ROOT } from '../../src/run.mjs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { lockedSandbox } from '../../src/target.mjs';
import { fixedEnv, tools } from '../../src/tools.mjs';

export const port = 3130;
export const baseUrl = `http://127.0.0.1:${port}`;
export const healthUrl = `${baseUrl}/api/health`;
export const schemas = Object.freeze(['public']);
// Development-only lookups observed during a cold home-page compilation.
export const expectedBlocked = new Map([
  ['registry.npmjs.org', 'Next.js checks for a newer version'],
  ['fonts.googleapis.com', 'next/font requests Google Fonts; dev mode uses its offline fallback'],
]);
// The whole local stack includes platform-owned objects not owned by postgres.
export const databaseRole = 'supabase_admin';
export function devCommand(workspace, portOverride = port) {
  // Webpack supports the workspace's symlinks to its shared dependency tree.
  // The target ships on Node 20. Let Tailwind load its mixed TS/CommonJS
  // config with its own loader rather than newer Node's native type stripping.
  const flags = process.allowedNodeEnvironmentFlags.has('--no-strip-types') ? ['--no-strip-types'] : [];
  return { command: tools.node, args: [...flags, join(resolve(workspace), 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '-H', '127.0.0.1', '-p', String(portOverride)] };
}
export function supabaseDir() {
  const path = process.env.NIGHT_SHIFT_SUPABASE_DIR ?? join(homedir(), 'night-shift-smoke/pronto');
  return resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
}
// A stable project ID lets a killed runner reconnect to its own live DB.
export function instanceBackend(instance, runDir) {
  if (instance === undefined || instance === 'original') return { dir: supabaseDir(), appPort: port, apiPort: '54321', dbPort: '54322' };
  if (instance !== 'patched') throw Error('Invalid Pronto instance');
  const project = `night-shift-${createHash('sha256').update(resolve(runDir)).digest('hex').slice(0, 16)}`;
  return { project, dir: join(CREW_ROOT, '.cache', project), appPort: 3131, apiPort: '55321', dbPort: '55322' };
}
export function projectConfig({ project, appPort, apiPort, dbPort }) {
  return { project_id: project, api: { port: Number(apiPort) },
    db: { port: Number(dbPort), major_version: 17, shadow_port: 55320, pooler: { enabled: false, port: 55329 },
      migrations: { enabled: false }, seed: { enabled: false } },
    auth: { site_url: `http://127.0.0.1:${appPort}` },
    local_smtp: { enabled: true, port: 55324, smtp_port: 55325, pop3_port: 55326 },
    studio: { enabled: false, port: 55323 }, realtime: { enabled: false },
    analytics: { enabled: false, port: 55327 }, edge_runtime: { enabled: false, inspector_port: 8183 } };
}
const cliEnv = () => ({ HOME: homedir(), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' });
const execAsync = promisify(execFile);
export async function startPatchedBackend(backend, registerClose, { bin = executable('supabase'), signal } = {}) {
  if (!backend.project || !isAbsolute(bin)) throw Error('Expected a dedicated patched project and absolute CLI');
  signal?.throwIfAborted();
  const folder = join(backend.dir, 'supabase'), configPath = join(folder, 'config.jsonc');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(`${configPath}.tmp`, JSON.stringify(projectConfig(backend)), { mode: 0o600 });
  renameSync(`${configPath}.tmp`, configPath);
  async function manage(action, timeout, startSignal) {
    try { await execAsync(bin, [action], { cwd: backend.dir, env: cliEnv(), timeout, signal: startSignal, killSignal: 'SIGKILL', maxBuffer: 8 << 20 }); }
    catch { throw Error(`Supabase ${action} failed; service output withheld`); }
  }
  // Register before start: a failed health check may have created containers.
  // Default stop retains local data, including an interrupted parking operation.
  registerClose(() => manage('stop', 180_000));
  await manage('start', 300_000, signal);
}
function executable(name) {
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
    const file = join(dir, name);
    try { accessSync(file, constants.X_OK); return file; } catch { /* next known installation */ }
  }
  throw Error(`Cannot locate ${name} in the fixed tool directories`);
}
function cli(command, args, cwd) {
  if (!isAbsolute(command)) throw Error('An absolute command path is required');
  try {
    return execFileSync(command, args, { cwd, timeout: 30000, killSignal: 'SIGKILL', encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: cliEnv() });
  } catch { throw Error(`${args[0]} failed; service output withheld`); }
}
function requireLocal(value, protocols, portNumber) {
  let url;
  try { url = new URL(value); } catch { /* Never include the input in the error. */ }
  if (!url || !protocols.includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.port !== portNumber || url.search || url.hash) {
    throw Error('Expected the dedicated local Supabase endpoint');
  }
}
export function backendEnv(statusEnv, backend = instanceBackend()) {
  if (!statusEnv) {
    const text = cli(executable('supabase'), ['status', '-o', 'env'], backend.dir);
    statusEnv = Object.fromEntries([...text.matchAll(/^([A-Z_]+)="([^"\r\n]*)"\s*$/gm)].map(([, k, v]) => [k, v]));
  }
  const { API_URL, DB_URL, ANON_KEY, SERVICE_ROLE_KEY } = statusEnv;
  requireLocal(API_URL, ['http:'], backend.apiPort);
  requireLocal(DB_URL, ['postgres:', 'postgresql:'], backend.dbPort);
  if (!ANON_KEY || !SERVICE_ROLE_KEY) throw Error('Missing local Supabase keys');
  return { NEXT_PUBLIC_SUPABASE_URL: API_URL, DATABASE_URL: DB_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_KEY, SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY };
}
export function containerName(dockerPath = executable('docker'), backend = instanceBackend()) {
  const rows = cli(dockerPath, ['ps', '--filter', 'name=supabase_db_', '--format', '{{.Names}}\t{{.Ports}}']).trim().split('\n');
  const names = rows.map(line => line.split('\t')).filter(([name, ports]) => /^supabase_db_[\w.-]+$/.test(name) &&
    (!backend.project || name === `supabase_db_${backend.project}`) && ports?.split(/,\s*/).some(binding => binding.endsWith(`:${backend.dbPort}->5432/tcp`))).map(([name]) => name);
  if (names.length !== 1) throw Error(`Expected exactly one running Supabase database exposed on port ${backend.dbPort}`);
  return names[0];
}
// Restoring auth and storage recreates their row types. Discard idle API pool
// connections with prepared statements bound to the old type OIDs, while quiet.
export function afterRestore({ container }) {
  cli(executable('docker'), ['exec', container, 'timeout', '-s', 'KILL', '30s', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', databaseRole, '-d', 'postgres', '-c',
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND state='idle' AND usename IN ('authenticator','supabase_auth_admin','supabase_storage_admin'); NOTIFY pgrst, 'reload schema';`]);
}
export async function migrate({ workspace, env, backend = instanceBackend() }) {
  requireLocal(env.DATABASE_URL, ['postgres:', 'postgresql:'], backend.dbPort);
  const sandbox = lockedSandbox(workspace);
  try {
    const { exitCode } = await sandbox.run({ command: tools.node, args: ['scripts/migrate.js'], timeoutMs: 120000,
      env: fixedEnv({ DATABASE_URL: env.DATABASE_URL, MIGRATE_SSL: 'false', NEXT_PUBLIC_APP_URL: env.NEXT_PUBLIC_APP_URL ?? `http://127.0.0.1:${backend.appPort}`, CRON_SECRET: env.CRON_SECRET }) });
    if (exitCode !== 0) throw Error('migration failed');
  } catch { throw Error('Pronto migration failed; service output withheld'); }
  finally { await sandbox.dispose?.(); }
}

// Stable fixture IDs allow subsequent smoke runs to refresh these rows without
// clearing tables or enumerating unrelated auth users.
const id = n => `97437524-98ac-4bf3-b842-${String(n).padStart(12, '0')}`;
const clientNumbers = Array.from({ length: 16 }, (_, i) => i + 1);
const phone = n => `+120255501${String(n).padStart(2, '0')}`;
const email = name => `${name}@night-shift.test`;
// Sender-specific aliases for these synthetic, single-notification-per-user
// flows. All channels map to the same ordinal; fakes record only its digest.
export function fixtureRecipientProfiles(smtpHost) {
  const entries = [0, ...clientNumbers]; // owner, then seeded clients
  const profile = (field, addresses) => ({ field, aliases: Object.fromEntries(entries.flatMap(n => addresses(n).map(a => [a, n + 1]))) });
  const mail = profile('to', n => [email(n ? `fixture-client-${n}` : 'fixture-owner')]);
  return {
    'api.telegram.org': profile('chat_id', n => [`900000000${n}`]),
    'chatapi.viber.com': profile('receiver', n => [n ? `fixture-client-viber-${n}` : 'fixture-owner-viber']),
    'graph.facebook.com': profile('to', n => { const p = phone(n ? 30 + n : 0); return [p, p.slice(1)]; }),
    'api.resend.com': mail, [smtpHost]: mail,
  };
}

// A restore disconnects the PostgREST pool. Its first write can return 503
// while it reconnects; stable IDs make retrying the same upsert safe.
export async function upsertFixture(db, table, rows, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    const { error, status } = await db.from(table).upsert(rows, { onConflict: 'id' });
    if (!error) return;
    if (status !== 503 || attempt === 5) throw Error(`Fixture upsert failed for ${table} (status ${status})`);
    await wait(250 * 2 ** attempt);
  }
}
function fixtureClient({ workspace, env, backend = instanceBackend() }) {
  requireLocal(env.NEXT_PUBLIC_SUPABASE_URL, ['http:'], backend.apiPort);
  const require = createRequire(join(resolve(workspace), 'package.json'));
  const { createClient } = require('@supabase/supabase-js');
  return createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: (url, init) => {
      const deadline = AbortSignal.timeout(30_000);
      return fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
    } },
  });
}

export async function seed(options, db = fixtureClient(options)) {
  const { env } = options;
  const owner_id = id(1), business_id = id(2), ownerEmail = email('fixture-owner');
  // A recycled API pool may report the disconnected session on its first read.
  let existing;
  for (let attempt = 0; attempt < 4; attempt++) {
    existing = await db.auth.admin.getUserById(owner_id);
    if (!(existing.error?.status >= 500)) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (existing.data.user) {
    if (existing.data.user.email !== ownerEmail) throw Error('Fixture owner ID already belongs to another user');
  } else {
    if (existing.error && existing.error.status !== 404 && existing.error.code !== 'user_not_found') throw Error('Fixture owner lookup failed');
    const { error } = await db.auth.admin.createUser({ id: owner_id, email: ownerEmail, email_confirm: true, password: randomBytes(24).toString('hex') });
    if (error) throw Error('Fixture owner creation failed');
  }
  const put = (table, rows) => upsertFixture(db, table, rows);
  const dummySecrets = [];
  function dummy(name) {
    const candidate = env[name];
    const value = candidate?.startsWith(`nsdummy-${name}-`) ? candidate : `nsdummy-${name}-${randomBytes(4).toString('hex')}`;
    dummySecrets.push(value);
    return value;
  }
  await put('businesses', { id: business_id, owner_id, name: 'Fixture Studio', slug: 'night-shift-fixture-studio', type: 'other', address: '100 Example Lane', phone: phone(0), email: ownerEmail, onboarding_completed: true,
    telegram_bot_token: dummy('TELEGRAM_BOT_TOKEN'), telegram_chat_id: '9000000000', viber_bot_token: dummy('VIBER_BOT_TOKEN'), viber_chat_id: 'fixture-owner-viber',
    owner_whatsapp: phone(0), meta_whatsapp_phone_number_id: '9000000000', meta_whatsapp_access_token: dummy('META_WHATSAPP_ACCESS_TOKEN'),
    ...Object.fromEntries(['confirmation', 'reminder', 'thankyou', 'reactivation', 'birthday'].map(k => [`wa_template_${k}`, `fixture_${k}`])), wa_template_language: 'en',
    email_provider: null, smtp_host: 'smtp.night-shift.test', smtp_port: Number(env.SMTP_PORT ?? 587), smtp_user: email('fixture-smtp'), smtp_pass: dummy('SMTP_PASS'), smtp_from: email('fixture-mail'), resend_api_key: dummy('RESEND_API_KEY') });
  await put('employees', clientNumbers.map(n => ({ id: id(10 + n), business_id, name: `Staff ${n}`, email: email(`fixture-staff-${n}`), phone: phone(10 + n) })));
  await put('services', [1, 2].map(n => ({ id: id(20 + n), business_id, name: `Service ${n}`, price: 25, duration_min: 30 })));
  await put('clients', clientNumbers.map(n => ({ id: id(30 + n), business_id, name: `Client ${n}`, email: email(`fixture-client-${n}`), phone: phone(30 + n), whatsapp_number: phone(30 + n), telegram_id: `900000000${n}`, viber_user_id: `fixture-client-viber-${n}` })));
  const day = new Date(); day.setUTCHours(10, 0, 0, 0);
  await put('appointments', clientNumbers.map(n => {
    // Separate times of day too, so a later seed cannot overlap an old fixture slot.
    const start = +day + n * 86400000 + n * 3600000;
    // PostgREST bulk upserts use one column set; omitted statuses become NULL.
    return { status: 'pending', id: id(40 + n), business_id, client_id: id(30 + n), employee_id: id(10 + n), service_id: id(21 + (n - 1) % 2), starts_at: new Date(start).toISOString(), ends_at: new Date(start + 1800000).toISOString(), price: 25 };
  }));
  return { dummySecrets };
}

// Apply after restoring the neutral baseline for a phase. Pass the same caseStartedAt
// (epoch ms) to each phase so snapshots compare equivalent fixture timestamps.
export async function prepareCaseFixture(options, db = fixtureClient(options)) {
  const { caseStartedAt } = options;
  if (!Number.isSafeInteger(caseStartedAt)) throw Error('Expected a case start time in milliseconds');
  const count = options.fixture === undefined ? 1 : options.fixture?.dueRecipients;
  if (!Number.isInteger(count) || count < 1 || count > clientNumbers.length) throw Error(`Expected dueRecipients between 1 and ${clientNumbers.length}`);
  const offsets = options.fixture?.dueMinutes;
  if (offsets !== undefined && (!Array.isArray(offsets) || offsets.length !== count ||
    Array.from(offsets).some(m => !Number.isFinite(m) || m < 0 || !Number.isFinite(new Date(caseStartedAt + 90_000_000 + Math.round(m * 60000) + 1_800_000).getTime()))))
    throw Error('Expected one nonnegative dueMinutes offset per recipient');
  const business_id = id(2);
  for (let n = 1; n <= count; n++) {
    // The pinned reminder query selects starts_at between now+23h and now+25h.
    // A scheduled salon reminder first enters that window exactly at its due time.
    const start = caseStartedAt + (offsets ? 90_000_000 + Math.round(offsets[n - 1] * 60000) : 86_400_000);
    const ref = id(40 + n);
    await upsertFixture(db, 'appointments', { id: ref, business_id, client_id: id(30 + n), employee_id: id(10 + n),
      service_id: id(21), status: 'confirmed', starts_at: new Date(start).toISOString(), ends_at: new Date(start + 1_800_000).toISOString(), price: 25 });
    const { error } = await db.from('notification_log').delete().eq('business_id', business_id)
      .eq('ref_id', ref).in('type', ['confirm', 'reminder_24h']).eq('channel', 'email');
    if (error) throw Error('Could not prepare fixture reminder');
  }
}
