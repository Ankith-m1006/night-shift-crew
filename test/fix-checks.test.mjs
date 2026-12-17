import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCaseFixer } from '../src/bad-night/case-fixer.mjs';
import { checkProof } from '../src/bad-night/fix-checks.mjs';
import { snapshotRepo } from '../src/target.mjs';

function setup(t, regression, protectedEdit, stacked = false) {
  const dir = mkdtempSync(join(tmpdir(), 'proof-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'), deps = join(dir, 'deps'), patchFile = join(dir, 'fix.patch');
  for (const name of [source, deps, join(dir, 'work')]) mkdirSync(name);
  const write = (file, text) => writeFileSync(join(source, file), text);
  write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
  write('calc.mjs', 'export default 1;\n');
  write('existing.test.mjs', '/* immutable */\n');
  snapshotRepo(source, 'fixture');
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: source, encoding: 'utf8' });
  const ctx = { state: { target: { commit: git('rev-parse', 'HEAD').trim() } }, path: (...parts) => join(dir, ...parts), checkpointGuard() {}, secondsLeft: () => 15 };
  const basePatch = stacked ? join(dir, 'base.patch') : undefined;
  if (stacked) {
    write('calc.mjs', 'export default 3;\n');
    write('first.test.mjs', `import test from 'node:test'; test('first', () => {});`);
    git('add', '-A');
    writeFileSync(basePatch, git('diff', '--cached', '--binary'));
  }
  write('calc.mjs', 'export default 2;\n');
  write('regression.test.mjs', regression);
  if (protectedEdit) write(...protectedEdit);
  git('add', '-A');
  writeFileSync(patchFile, git('diff', '--cached', '--binary'));
  const roots = [];
  const runners = { runChecks(root) { roots.push(root); return [{ exitCode: 0, status: 'succeeded' }]; },
    runLocked(root, command) {
      roots.push(root);
      // Only our own synthetic node:test fixture; never run the target or the sandbox.
      const { NODE_TEST_CONTEXT, ...env } = process.env;
      const { status } = spawnSync('/bin/sh', ['-c', command], { cwd: root, env, timeout: 10000 });
      return { exitCode: status, status: status === 0 ? 'succeeded' : 'failed' };
    } };
  const args = { ctx, source, deps, patchFile, basePatch };
  return { args, execute: () => checkProof(args, runners), roots };
}
const prefix = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport value from './calc.mjs';\n`;
test('Judge isolates full, tests-only, and fixed runs; records an assertion turning green', async t => {
  const f = setup(t, prefix + `test('calc', () => assert.equal(value, 2));`);
  const { a, b, c } = await f.execute();
  assert.ok(a.pass, a.reason); assert.ok(b.pass, b.reason); assert.ok(c.pass, c.reason);
  assert.equal(new Set(f.roots).size, 3);
});
test('stacked red isolates the new regression and runs it on the first fix', async t => {
  const regression = prefix + `test('second', () => assert.notEqual(value, 3));`;
  const f = setup(t, regression, null, true);
  const { ctx } = f.args;
  ctx.config = { tirion: { timeoutSeconds: 15 } };
  ctx.log = { append() {} };
  mkdirSync(ctx.path('private'));
  const app = ctx.path('work', 'case-fixer', 'app');
  const result = 'not as expected';
  const attempt = { result, findings: ['R5', 'R7', 'R5', 'maxStatus'].map(ruleId => ({ ruleId })) };
  const expect = { maxStatus: 503, recovery: 'retry succeeds', otherDestinationsDuringFault: true, everyRecipientDuringFault: true };
  await runCaseFixer({ ...f.args, flow: { steps: [{ json: { apiKey: 'fixture-key-value' } }] },
    evidence: { result, expect, fault: 'timeout', attempts: [attempt, attempt] } }, {
    sandboxFor: () => ({}), runner: { run({ task }) {
      assert.equal(readFileSync(ctx.path('fixer.prompt.txt'), 'utf8'), task);
      assert.ok(task.includes(JSON.stringify(expect)));
      assert.match(task, /R5: Repeating a request/);
      assert.equal(task.match(/R5:/g).length, 1);
      assert.match(task, /R7: Work still owed/);
      assert.match(task, /same recipient, host, method and path/);
      assert.match(task, /every recipient reached when healthy must receive at least one delivery on a working channel/);
      assert.doesNotMatch(task, /R2:|time budget|notification|fixture-key-value/);
      assert.equal(readFileSync(join(app, 'calc.mjs'), 'utf8'), 'export default 3;\n');
      writeFileSync(join(app, 'calc.mjs'), 'export default 2;\n');
      writeFileSync(join(app, 'regression.test.mjs'), regression);
      return { exitCode: 0, stdout: JSON.stringify({ final_text: 'stub fix' }) };
    } }
  });
  assert.match(readFileSync(f.args.patchFile, 'utf8'), /first\.test\.mjs/);
  const { a, b, c } = await f.execute();
  assert.ok(a.pass, a.reason); assert.ok(b.pass, b.reason); assert.ok(c.pass, c.reason);
  assert.deepEqual(b.tests, ['regression.test.mjs']);
});
test('module load failures do not constitute red; skipped assertions do not constitute green', async t => {
  const { b, c } = await setup(t, prefix + `if (value === 1) await import('./missing.mjs');\ntest.skip('calc', () => {});`).execute();
  assert.equal(b.pass, false); assert.equal(c.pass, false);
});
test('green must include the same failing assertion', async t => {
  const { b, c } = await setup(t, prefix + `test(String(value), () => assert.equal(value, 2));`).execute();
  assert.equal(b.pass, true); assert.equal(c.pass, false);
});
for (const file of ['existing.test.mjs', 'package.json', 'vitest.config.ts']) {
  test(`reject changes to ${file} before executing patched code`, async t => {
    const f = setup(t, prefix, [file, '/* changed */']);
    const { a, b, c } = await f.execute();
    assert.equal(a.pass || b.pass || c.pass, false); assert.deepEqual(f.roots, []);
  });
}
