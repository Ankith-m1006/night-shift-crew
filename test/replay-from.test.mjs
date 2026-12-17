import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Exercise the CLI and its real evidence loader in a disposable crew root.
test('replay uses the selected confirmed evidence and records its path', t => {
  const root = mkdtempSync(join(tmpdir(), 'replay-from-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['bin', 'src', 'cases', 'flows', 'crew.config.json']) {
    cpSync(new URL(`../${path}`, import.meta.url), join(root, path), { recursive: true });
  }
  const save = (path, value) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(value));
  };
  const read = path => readFileSync(join(root, path), 'utf8');
  writeFileSync(join(root, 'src/target.mjs'), `export const ensureSource = () => '/src', ensureDeps = () => '/deps';`);
  writeFileSync(join(root, 'src/bad-night/fix-replay.mjs'), `
    export function replayProof({ evidence, patchFile, basePatch }) {
      return { d: { pass: true, reason: evidence.attempts[0].findings[0].ruleId }, e: { pass: true, reason: patchFile, basePatch } };
    }`);
  const { target } = JSON.parse(read('crew.config.json'));
  const id = 'confirm-appointment-timeout', fix = 'runs/fix-example';
  const def = JSON.parse(read(`cases/${target.name}/${id}.json`));
  const path = label => `runs/cases-${label}/cases/${id}.json`;
  const result = 'not as expected';
  function evidence(label, ruleIds) {
    save(`runs/cases-${label}/state.json`, { target });
    save(path(label), { ...def, result, attempts: ruleIds.map(ruleId => ({ result, findings: [{ ruleId }] })) });
  }
  evidence('old', ['R1', 'R1']);
  evidence('new', ['R2', 'R2']);
  save(`${fix}/state.json`, { target });
  const patchFile = join(root, fix, 'fix.patch');
  writeFileSync(patchFile, '');
  save(`${fix}/proof.json`, { id, commit: target.commit, from: path('old'), proof: { a: { pass: true }, b: { pass: true }, c: { pass: true } } });
  const args = ['bin/bad-night.mjs', 'replay', `--fix-run=${fix}`];
  for (const [label, rule, extra] of [['old', 'R1', []], ['new', 'R2', [`--from=${path('new')}`]]]) {
    const output = execFileSync(process.execPath, [...args, ...extra], { cwd: root, encoding: 'utf8' });
    const dir = `runs/${/^Run: (replay-\S+)$/m.exec(output)[1]}`;
    const record = JSON.parse(read(`${dir}/proof.json`));
    assert.equal(record.from, path(label));
    assert.equal(record.proof.d.reason, rule);
    assert.equal(realpathSync(record.proof.e.reason), realpathSync(patchFile));
    assert.ok(read(`${dir}/FIX-REPORT.md`).includes(`Evidence: \`${path(label)}\``));
  }
  // No agent or target: check the fix CLI wiring and the persisted baseline.
  writeFileSync(join(root, 'src/bad-night/case-fixer.mjs'), `
    import { readFileSync, writeFileSync } from 'node:fs';
    export function runCaseFixer({ ctx, basePatch }) {
      writeFileSync(ctx.path('fixer.prompt.txt'), 'stub prompt');
      return { patchFile: basePatch, note: readFileSync(basePatch, 'utf8') };
    }`);
  writeFileSync(join(root, 'src/bad-night/fix-checks.mjs'), `
    export function checkProof({ basePatch, patchFile }) {
      return Object.fromEntries(['a', 'b', 'c'].map(k => [k, { pass: basePatch === patchFile }]));
    }`);
  writeFileSync(join(root, 'earlier.patch'), 'fixture baseline');
  const output = execFileSync(process.execPath, ['bin/bad-night.mjs', 'fix', `--case=${id}`, `--from=${path('new')}`, '--base-patch=earlier.patch'], { cwd: root, encoding: 'utf8' });
  const stacked = `runs/${/^Run: (fix-\S+)$/m.exec(output)[1]}`;
  const record = JSON.parse(read(`${stacked}/proof.json`));
  assert.equal(record.basePatch, 'earlier.patch');
  assert.equal(record.note, 'fixture baseline');
  assert.ok(read(`${stacked}/FIX-REPORT.md`).includes('`earlier.patch`'));
  assert.deepEqual(record.replayCode, { original: { commit: target.commit, patch: 'private/base.patch' }, fixed: { commit: target.commit, patch: 'fix.patch' } });
  const report = read(`${stacked}/FIX-REPORT.md`);
  assert.equal(record.proof.d.faults.length, 8);
  for (const row of record.proof.d.faults) assert.equal(report.split('\n').filter(line => line.startsWith(`  - ${row.fault}:`)).length, 1);
  assert.match(report, /\[Fixer prompt\]\(fixer\.prompt\.txt\)/);
  for (const side of ['original', 'fixed']) assert.ok(report.includes(`Judge d/e ${side}: \`${target.commit}\` + \`${record.replayCode[side].patch}\``));
  rmSync(join(root, 'earlier.patch'));
  const replay = execFileSync(process.execPath, ['bin/bad-night.mjs', 'replay', `--fix-run=${stacked}`], { cwd: root, encoding: 'utf8' });
  const replayDir = `runs/${/^Run: (replay-\S+)$/m.exec(replay)[1]}`;
  const replayed = JSON.parse(read(`${replayDir}/proof.json`));
  assert.equal(realpathSync(replayed.proof.e.basePatch), realpathSync(join(root, stacked, 'private/base.patch')));
  assert.equal(realpathSync(join(root, replayDir, replayed.replayCode.original.patch)), realpathSync(replayed.proof.e.basePatch));
  // The saved a–c all passed, but a fresh Judge can disagree. The Fixer must not load.
  writeFileSync(join(root, 'src/bad-night/case-fixer.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync('unexpected-fixer', 'loaded');`);
  writeFileSync(join(root, stacked, 'fix.patch'), 'saved fixed code');
  writeFileSync(join(root, 'src/bad-night/fix-checks.mjs'), `
    import { readFileSync } from 'node:fs';
    export function checkProof({ evidence, patchFile, basePatch }) {
      return { a: { pass: evidence.attempts[0].findings[0].ruleId === 'R2' },
        b: { pass: true, reason: readFileSync(basePatch, 'utf8') }, c: { pass: true, reason: readFileSync(patchFile, 'utf8') } };
    }`);
  const rejudge = ['bin/bad-night.mjs', 'rejudge', `--fix-run=${stacked}`];
  for (const [label, rule, extra, status] of [['new', 'R2', [], 0], ['old', 'R1', [`--from=${path('old')}`], 1]]) {
    const run = spawnSync(process.execPath, [...rejudge, ...extra], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, status, run.stderr);
    const dir = `runs/${/^Run: (rejudge-\S+)$/m.exec(run.stdout)[1]}`;
    const result = JSON.parse(read(`${dir}/proof.json`)), report = read(`${dir}/FIX-REPORT.md`);
    assert.equal(result.mode, 'rejudge');
    assert.equal(result.fixRun, stacked);
    assert.equal(result.from, path(label));
    assert.equal(result.note, record.note);
    assert.equal(result.proof.a.pass, status === 0);
    assert.equal(result.proof.b.reason, 'fixture baseline');
    assert.equal(result.proof.c.reason, 'saved fixed code');
    assert.equal(result.proof.d.reason, rule);
    assert.equal(realpathSync(result.proof.e.reason), realpathSync(join(root, stacked, 'fix.patch')));
    assert.match(report, /Parts a–e were rerun/);
    assert.doesNotMatch(report, /Only d–e were rerun/);
    assert.ok(report.includes(`[Fixer prompt](../${stacked.slice(5)}/fixer.prompt.txt)`));
  }
  assert.throws(() => read('unexpected-fixer'), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(read(`${stacked}/proof.json`)), record);
  evidence('new', ['R1', 'R2']);
  const rejected = spawnSync(process.execPath, [...args, `--from=${path('new')}`], { cwd: root, encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.doesNotMatch(rejected.stdout, /Run:/);
});
