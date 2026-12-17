import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Run, CREW_ROOT, loadConfig, readJson, writeJsonAtomic } from '../run.mjs';
import { compareStrings } from '../util/order.mjs';
import { ensureSource, ensureDeps } from '../target.mjs';
import { faults, loadCases } from './cases.mjs';

const parts = {
  a: 'Existing checks on the patched target', b: 'New test fails on the original',
  c: 'New test passes with the patch', d: 'Confirmed repair and fault-time deliveries and findings across all faults',
  e: 'Healthy flow preserves outside calls'
};

export function verdict(proof) {
  return Object.keys(parts).every(k => proof[k]?.pass === true) ? 'fixed and proven' : 'not proven';
}

export function loadConfirmedCase(id, from, config) {
  const path = relative(CREW_ROOT, resolve(from));
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !/^runs\/cases-[\w-]+\/cases\/[\w-]+\.json$/.test(path) || !path.endsWith(`/cases/${id}.json`)) throw Error('Case path mismatch');
  const state = readJson(resolve(dirname(from), '..', 'state.json'));
  const evidence = readJson(from);
  const [caseDef] = loadCases(join(CREW_ROOT, 'cases', config.target.name), id);
  const rules = a => a.findings?.map(f => f.ruleId).sort(compareStrings);
  if (!isDeepStrictEqual(state.target, config.target) || ['id', 'flow', 'dependency', 'fault', 'fixture', 'expect'].some(k => !isDeepStrictEqual(caseDef[k], evidence[k])) ||
      evidence.result !== 'not as expected' || evidence.attempts?.length !== 2 || !evidence.attempts.every(a => a.result === 'not as expected' && rules(a)?.some(r => /^R[1-9]$/.test(r))) ||
      !isDeepStrictEqual(...evidence.attempts.map(rules))) throw Error('Case not confirmed at pinned target');
  return { evidence, caseDef, path };
}

function writeReport(ctx, record) {
  const artifacts = record.fixRun ? join(CREW_ROOT, record.fixRun) : ctx.dir;
  const artifact = name => relative(ctx.dir, join(artifacts, name));
  record.replayCode = {
    original: { commit: record.commit, patch: record.basePatch ? artifact('private/base.patch') : null },
    fixed: { commit: record.commit, patch: artifact('fix.patch') }
  };
  record.proof.d.faults ??= faults.map(fault => ({ fault, pass: false, reason: 'No comparison recorded' }));
  writeJsonAtomic(ctx.path('proof.json'), record);
  const saved = readJson(ctx.path('proof.json'));
  const lines = [`# Fix report: ${saved.id}`, '', `Verdict: **${saved.verdict}**`, '', `Evidence: \`${saved.from}\``, `Target: \`${saved.commit}\``, ''];
  if (existsSync(join(artifacts, 'fixer.prompt.txt'))) lines.push(`[Fixer prompt](${artifact('fixer.prompt.txt')})`, '');
  for (const [side, { commit, patch }] of Object.entries(saved.replayCode)) {
    lines.push(`Judge d/e ${side}: \`${commit}\`${patch ? ` + \`${patch}\`` : ' (no patch)'}`, '');
  }
  if (saved.basePatch) lines.push(`Base patch (original baseline): \`${saved.basePatch}\``, '');
  if (saved.mode === 'rejudge') lines.push(`Parts a–e were rerun. Patch artifacts and Fixer note reused from: \`${saved.fixRun}\`. No Fixer was run.`, '');
  else if (saved.fixRun) lines.push(`Parts a–c and Fixer note reused from: \`${saved.fixRun}\`. Only d–e were rerun.`, '');
  for (const [id, title] of Object.entries(parts)) {
    const step = saved.proof[id];
    lines.push(`- ${id}. ${title}: ${step.pass ? 'pass' : 'not proven'}${step.reason ? ` — ${step.reason}` : ''}`);
    if (id === 'd') for (const row of step.faults) {
      lines.push(`  - ${row.fault}: ${row.pass ? 'pass' : 'not proven'}${row.reason ? ` — ${row.reason}` : ''}; original: ${JSON.stringify(row.original ?? [])}; fixed: ${JSON.stringify(row.fixed ?? [])}`);
    }
  }
  lines.push('', 'Fixer note:', '', saved.note ? saved.note.split(/\r?\n/).map(s => `> ${s}`).join('\n') : '(no note recorded)', '');
  writeFileSync(ctx.path('FIX-REPORT.md'), lines.join('\n'));
}

export const replayCommand = (folder, from) => judgeSavedRun('replay', folder, from);
export const rejudgeCommand = (folder, from) => judgeSavedRun('rejudge', folder, from);

async function judgeSavedRun(mode, folder, from) {
  const config = loadConfig();
  const dir = resolve(folder), fixRun = relative(CREW_ROOT, dir);
  if (!/^runs\/fix-[\w-]+$/.test(fixRun)) throw Error('Expected a fix run folder');
  const saved = readJson(join(dir, 'proof.json'));
  if (saved.commit !== config.target.commit || !isDeepStrictEqual(readJson(join(dir, 'state.json')).target, config.target)) throw Error('Target mismatch');
  const { evidence, caseDef, path } = loadConfirmedCase(saved.id, from ?? resolve(CREW_ROOT, saved.from), config);
  const ctx = new Run(`${mode}-${randomUUID()}`, config);
  console.log(`Run: ${ctx.id}`);
  const proof = mode === 'rejudge' ? {} : Object.fromEntries(['a', 'b', 'c'].map(k => [k, saved.proof?.[k] ?? { pass: false, reason: 'Missing from source fix run' }]));
  try {
    ctx.checkpointGuard('target setup');
    const source = ensureSource(config.target), deps = ensureDeps(config.target, source);
    await runJudges({ ctx, source, deps, evidence, caseDef, flow: caseDef.flowSpec, basePatch: saved.basePatch ? join(dir, 'private', 'base.patch') : undefined, patchFile: join(dir, 'fix.patch') }, proof, mode === 'replay');
  } catch { ctx.log.append('fix.incomplete', { stage: mode }); }
  for (const k of Object.keys(parts)) proof[k] ??= { pass: false, reason: `${mode} did not complete` };
  const record = { id: saved.id, from: path, fixRun, mode, basePatch: saved.basePatch, commit: saved.commit, proof, verdict: verdict(proof), note: saved.note };
  writeReport(ctx, record);
  ctx.log.append('fix.verdict', { id: saved.id, verdict: record.verdict, fixRun });
  return record;
}

async function runJudges(args, proof, replayOnly = false) {
  for (const [ids, run] of [
    [['a', 'b', 'c'], async () => (await import('./fix-checks.mjs')).checkProof(args)],
    [['d', 'e'], async () => (await import('./fix-replay.mjs')).replayProof(args)]
  ]) {
    if (replayOnly && ids[0] === 'a') continue;
    const stage = `Judge ${ids.join('/')}`;
    args.ctx.checkpointGuard(stage);
    try { Object.assign(proof, await run()); }
    catch { for (const k of ids) proof[k] = { pass: false, reason: `${stage} did not complete` }; }
  }
}

export async function fixCommand(id, from, basePatch) {
  const config = loadConfig();
  const { evidence, caseDef, path } = loadConfirmedCase(id, from, config);
  const ctx = new Run(`fix-${randomUUID()}`, config);
  console.log(`Run: ${ctx.id}`);
  let note = '', stage = 'target setup';
  const proof = {};
  try {
    ctx.checkpointGuard(stage);
    const source = ensureSource(config.target), deps = ensureDeps(config.target, source);
    const args = { ctx, source, deps, evidence, caseDef, flow: caseDef.flowSpec };
    if (basePatch) {
      stage = 'base patch setup';
      args.basePatch = ctx.path('private', 'base.patch');
      copyFileSync(resolve(basePatch), args.basePatch);
    }
    stage = 'Fixer';
    const { runCaseFixer } = await import('./case-fixer.mjs');
    const fix = await runCaseFixer(args);
    note = fix.note ?? '';
    if (!fix.patchFile) throw Error('No patch');
    args.patchFile = fix.patchFile;
    stage = 'Judge';
    await runJudges(args, proof);
  } catch { ctx.log.append('fix.incomplete', { stage }); }
  for (const k of Object.keys(parts)) proof[k] ??= { pass: false, reason: `No proof recorded; stopped at ${stage}` };
  const record = { id, from: path, basePatch, commit: config.target.commit, proof, verdict: verdict(proof), note };
  writeReport(ctx, record);
  ctx.log.append('fix.verdict', { id, verdict: record.verdict });
  return record;
}
