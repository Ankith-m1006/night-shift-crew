import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backendEnv, instanceBackend, startPatchedBackend } from '../targets/pronto/adapter.mjs';
import { cleanupStaleServers, trackServer } from '../src/harness/server-pid.mjs';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pronto-pair-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

test('instance endpoints, project identity and project directory are separate and stable across resume', () => {
  const original = instanceBackend('original', '/fixture/a'), patched = instanceBackend('patched', '/fixture/a');
  assert.deepEqual(original, instanceBackend());
  assert.deepEqual(patched, instanceBackend('patched', '/fixture/a'));
  assert.notEqual(patched.project, instanceBackend('patched', '/fixture/b').project);
  for (const key of ['dir','dbPort','apiPort','appPort']) assert.notEqual(original[key], patched[key]);
  const status = { API_URL: 'http://localhost:55321', DB_URL: 'postgres://localhost:55322/postgres', ANON_KEY: 'fixture', SERVICE_ROLE_KEY: 'fixture' };
  assert.equal(backendEnv(status, patched).DATABASE_URL, status.DB_URL);
  assert.throws(() => backendEnv(status, original), /dedicated local/);
  assert.throws(() => backendEnv({ ...status, DB_URL: 'postgres://localhost:54322/postgres' }, patched), /dedicated local/);
});

test('partial stack startup still registers a local-project stop; CLI output is withheld', async t => {
  const dir = await temp(t), bin = join(dir, 'cli');
  await writeFile(bin, '#!/bin/sh\necho "$1" >> actions\necho private-output >&2\n[ "$1" = stop ]\n', { mode: 0o700 });
  let close;
  const backend = { ...instanceBackend('patched', dir), dir: join(dir, 'project') };
  await assert.rejects(startPatchedBackend(backend, fn => { close = fn; }, { bin }), { message: 'Supabase start failed; service output withheld' });
  const config = JSON.parse(await readFile(join(backend.dir, 'supabase/config.jsonc')));
  assert.equal(config.project_id, backend.project);
  assert.equal(config.api.port, 55321);
  assert.equal(config.db.port, 55322);
  await close();
  assert.equal(await readFile(join(backend.dir, 'actions'), 'utf8'), 'start\nstop\n');
});

test('paired PID and salon state cleanup ignores its live peer, not other writers to the same backend', async t => {
  const root = await temp(t), dir = join(root, 'pair'), next = join(root, 'next');
  await mkdir(next);
  const forget = trackServer(dir, 100, 'a'.repeat(32), 'original');
  await cleanupStaleServers(dir, { instance: 'patched' });
  const forgetPatched = trackServer(dir, 101, 'b'.repeat(32), 'patched');
  await assert.rejects(cleanupStaleServers(next), /live runner/);
  await assert.rejects(cleanupStaleServers(next, { instance: 'patched' }), /live runner/);
  forget(); forgetPatched();
  const marker = join(dir, 'private/salon-original');
  await mkdir(marker);
  await writeFile(join(marker, 'state.json'), JSON.stringify({ phase: 'active' }));
  await assert.rejects(cleanupStaleServers(next), /interrupted salon/);
  await cleanupStaleServers(dir, { instance: 'original' });
});
