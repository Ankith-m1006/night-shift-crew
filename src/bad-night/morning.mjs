import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CREW_ROOT } from '../run.mjs';
const absent = 'not recorded';
const get = file => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
const ist = value => { const time = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(time) ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(time)) + ' IST' : absent; };
const hashOf = (prev, body) => createHash('sha256').update(prev + '\n' + body).digest('hex');
export function verifyRunLog(text) {
  const lines = text.split('\n').filter(Boolean); let prev = '0'.repeat(64), lastTs = '', ok = true;
  for (let i = 0; i < lines.length; i++) try {
    const row = JSON.parse(lines[i]), { prev: rowPrev, hash, ...entry } = row;
    if (entry.seq !== i + 1 || rowPrev !== prev || hashOf(prev, JSON.stringify({ seq: entry.seq, ts: entry.ts, event: entry.event, data: entry.data })) !== hash || entry.ts < lastTs) ok = false;
    prev = hash; lastTs = entry.ts;
  } catch { ok = false; }
  return { ok, count: lines.length };
}
const key = row => `${row.recipient ?? absent} / ${row.channel ?? absent}`;
const losses = ledger => new Set(ledger.filter(row => !(row.deliveryCount > 0)).map(key));
export function renderMorning({ id, state, logText, ledgers }) {
  const entries = logText.split('\n').filter(Boolean).map(x => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean), check = verifyRunLog(logText);
  const salon = state.salon ?? {}, scenario = salon.scenario ?? {}, start = Date.parse(state.startedAt), duration = Number(scenario.durationMinutes);
  const end = Number.isFinite(start) && Number.isFinite(duration) ? start + duration * (salon.tickMs ?? 60000) / (scenario.tickMinutes ?? 1) : NaN;
  const ticks = entries.filter(e => e.event === 'tick.started').length, missed = entries.filter(e => e.event === 'tick.missed').length;
  const planned = scenario.durationMinutes && scenario.tickMinutes ? Math.ceil(scenario.durationMinutes / scenario.tickMinutes) : null;
  const versions = Object.keys(ledgers), lines = ['# Overnight, the crew tested scheduled reminders during outages.', '', '## The night', `Started: ${ist(state.startedAt)} · ended: ${ist(end)}`, `Duration: ${Number.isFinite(duration) ? `${duration / 60} hours` : absent} · ticks: ${ticks} run / ${planned ?? absent} planned · ${missed} missed`, `verify-log: ${check.ok ? 'pass' : 'failed'} (${check.count} entries)`, '', '## Score'];
  for (const version of versions) lines.push(`**${version}:** ${ledgers[version].filter(r => (r.deliveryCount ?? 0) > 0).length} delivered / ${ledgers[version].length} owed`);
  lines.push('', 'Outage losses (owed reminders with no delivery during each scheduled outage):');
  for (const outage of scenario.outages ?? []) {
    const from = start + outage.startMinute * salon.tickMs / scenario.tickMinutes, to = start + outage.endMinute * salon.tickMs / scenario.tickMinutes;
    for (const version of versions) {
      const rows = ledgers[version].filter(r => Date.parse(r.owedAt) >= from && Date.parse(r.owedAt) < to && !(r.deliveryCount > 0));
      lines.push(`- ${outage.id} — ${version}: ${rows.map(key).join(', ') || 'none recorded as lost'}`);
    }
  }
  lines.push('', '## Fixed overnight vs still broken');
  if (ledgers.original && ledgers.patched) {
    const before = losses(ledgers.original), after = losses(ledgers.patched);
    lines.push(`Fixed overnight: ${[...before].filter(x => !after.has(x)).join(', ') || 'no losses shown as fixed'}.`, `Still broken: ${[...after].join(', ') || 'no remaining losses recorded'}.`, `Proof status: ${salon.patchStatus ?? absent}`);
    lines.push('', '## Needs a human today');
    const shared = [...before].filter(x => after.has(x)).slice(0, 3);
    lines.push(...(shared.length ? shared.map(x => `- Check shared loss: ${x}.`) : ['- No shared losses are recorded in both ledgers.']));
  } else lines.push('Version comparison: not recorded.', '', '## Needs a human today', '- Version comparison is not recorded.');
  const models = entries.filter(e => e.event === 'model.run'), spend = models.reduce((n, e) => n + (Number(e.data?.estimatedUsd) || 0), 0);
  lines.push('', '---', `Run: ${id} · log entries: ${check.count} · model spend: ${models.length ? `$${spend.toFixed(6)}` : '$0 recorded'}`);
  return lines.join('\n') + '\n';
}
export function morningCommand(id) {
  if (!/^[\w-]+$/.test(id ?? '')) throw new Error('Invalid salon run id');
  const dir = join(CREW_ROOT, 'runs', id), state = get(join(dir, 'state.json'));
  if (!state?.salon) throw new Error('Not a salon run');
  const logFile = join(dir, 'log.jsonl'), ledgers = {};
  for (const version of ['original', 'patched']) { const ledger = get(join(dir, `ledger-${version}.json`)); if (ledger) ledgers[version] = ledger; }
  if (!Object.keys(ledgers).length) { const ledger = get(join(dir, 'ledger.json')); if (ledger) ledgers.single = ledger; }
  const report = renderMorning({ id, state, logText: existsSync(logFile) ? readFileSync(logFile, 'utf8') : '', ledgers });
  writeFileSync(join(dir, 'MORNING-REPORT.md'), report); return report;
}
