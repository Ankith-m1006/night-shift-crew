import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sampleResources } from '../src/harness/resources.mjs';

// No Docker or live server is needed to test independent missing samples.
test('resource samples preserve available sizes without following workspace links', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'crew-resource-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace'), archive = join(dir, 'archive');
  await Promise.all([mkdir(workspace), mkdir(archive)]);
  await writeFile(join(archive, 'dump'), Buffer.alloc(128 * 1024, 7));
  await symlink(archive, join(workspace, 'linked'));
  const sample = await sampleResources(undefined, workspace, archive, { container: '-invalid' });
  assert.equal(sample.rssBytes, null);
  assert.equal(sample.cpuPercent, null);
  assert.equal(sample.databaseBytes, null);
  assert.equal(sample.diskBytes, null);
  assert.ok(Number.isSafeInteger(sample.workspaceBytes));
  assert.ok(Number.isSafeInteger(sample.archiveBytes));
  assert.ok(sample.archiveBytes > sample.workspaceBytes);
  assert.equal((await sampleResources(null, join(dir, 'absent'), archive)).workspaceBytes, null);
});
