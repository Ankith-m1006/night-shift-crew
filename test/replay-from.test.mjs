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
    export function replayProof({ evidence, patchFile }) {
      return { d: { pass: true, reason: evidence.attempts[0].findings[0].ruleId }, e: { pass: true, reason: patchFile } };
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
    import { readFileSync } from 'node:fs';
    export function runCaseFixer({ basePatch }) {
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
  evidence('new', ['R1', 'R2']);
  const rejected = spawnSync(process.execPath, [...args, `--from=${path('new')}`], { cwd: root, encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.doesNotMatch(rejected.stdout, /Run:/);
});
