import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { CREW_ROOT, Run, StopRequested, loadConfig, readJson, writeJsonAtomic } from '../run.mjs';
import { caseEvidence } from './case-evidence.mjs';
import { faults, supervised } from './cases.mjs';
import { buildLedger, renderReport, SHORTENED_LABEL } from './salon-ledger.mjs';

const hosts = ['api.telegram.org', 'chatapi.viber.com', 'graph.facebook.com', 'smtp.night-shift.test'];
const positive = n => Number.isSafeInteger(n) && n > 0;
export function validateScenario(s) {
  if (s?.flow !== 'flows/pronto/scheduled-notifications.json' || !/^[\w-]+$/.test(s.id ?? '') ||
      !positive(s.durationMinutes) || !positive(s.tickMinutes) || !positive(s.fixture?.dueRecipients) ||
      s.fixture.dueRecipients > 16 || !Array.isArray(s.fixture.dueMinutes) || s.fixture.dueMinutes.length !== s.fixture.dueRecipients ||
      !s.fixture.dueMinutes.every(n => Number.isInteger(n) && n >= 0 && n < s.durationMinutes) || !Array.isArray(s.outages)) throw Error('Invalid salon scenario');
  let end = 0;
  const ids = new Set();
  for (const w of s.outages) {
    if (!/^[\w-]+$/.test(w.id ?? '') || ids.has(w.id) || !hosts.includes(w.dependency) || !faults.includes(w.fault) ||
        (w.dependency === hosts[3] && !['reset','refused','slow','timeout'].includes(w.fault)) ||
        !Number.isInteger(w.startMinute) || w.startMinute < end || !positive(w.endMinute) || w.endMinute <= w.startMinute || w.endMinute > s.durationMinutes) throw Error('Invalid salon outage');
    ids.add(w.id); end = w.endMinute;
  }
  return s;
}
export const outageAt = (s, minute) => s.outages.find(w => minute >= w.startMinute && minute < w.endMinute) ?? null;

export function salonOptions(args) {
  const opts = {};
  for (const arg of args) {
    if (arg.startsWith('--scenario=') && arg.length > 11 && !opts.file) opts.file = arg.slice(11);
    else if (arg.startsWith('--patch=') && arg.length > 8 && !opts.patch) opts.patch = arg.slice(8);
    else if (/^--tick-seconds=\d+$/.test(arg) && !opts.tickSeconds && positive(Number(arg.slice(15)))) opts.tickSeconds = Number(arg.slice(15));
    else if (/^[a-zA-Z0-9][\w-]*$/.test(arg) && !opts.id) opts.id = arg;
    else throw Error('Invalid salon arguments');
  }
  if (!opts.file) throw Error('Expected --scenario=<file>');
  return opts;
}

// The append-only start record reserves a slot BEFORE issuing its request. Never replay
// a request of unknown outcome. Reconcile its durable receipts on the next invocation.
export async function runSalon({ run, openHarness, signal, now = Date.now, sleep = ms => wait(ms, undefined, {signal}) }) {
  const { scenario, flow, tickMs, shortened, patchHash } = run.state.salon;
  const startedAt = Date.parse(run.state.startedAt), minuteMs = tickMs / scenario.tickMinutes;
  const end = startedAt + scenario.durationMinutes * minuteMs, slots = Math.ceil(scenario.durationMinutes / scenario.tickMinutes);
  const fixture = { ...scenario.fixture, dueMinutes: scenario.fixture.dueMinutes.map(m => Math.round(m * minuteMs) / 60000) };
  const ledgerFile = run.path('ledger.json'), reportFile = run.path('SALON-REPORT.md');
  let ledger = existsSync(ledgerFile) ? readJson(ledgerFile) : [], harness;
  const history = run.log.entries(), ticks = new Map(), directory = run.path('ticks');
  mkdirSync(directory, {recursive:true});
  for (const {event,data} of history) if (['tick.started','tick.missed','tick.finished'].includes(event)) ticks.set(data.index, { event, data });
  let next = ticks.size, align = history.some(e => e.event === 'salon.open');
  const report = () => {
    writeFileSync(reportFile + '.tmp', renderReport({ledger,scenario,startedAt,tickMs,shortened,endedAt:Math.min(now(), end)}));
    renameSync(reportFile + '.tmp', reportFile);
  };
  if (history.some(e => e.event === 'salon.finished')) { report(); return; }
  async function reconcile() {
    const evidence = await harness.salonEvidence();
    ledger = buildLedger({ ...evidence, startedAt, fixture, asOf:Math.min(now(),end), previous:ledger });
    writeJsonAtomic(ledgerFile, ledger);
    return evidence;
  }
  const tickFile = index => join(directory, `${index}.json`);
  function finish(data, record) {
    run.log.append('tick.finished', { ...data, outcome:record.outcome, statuses:record.response.map(r => r.status), receipts:record.fake.length,
      owed:ledger.length, stillOwed:ledger.filter(row => !row.deliveryCount).length });
  }
  let pending = ticks.get(next - 1)?.event === 'tick.started' ? ticks.get(next - 1).data : null;
  function recoverAttempt(evidence) {
    if (!pending) return;
    const {index, at} = pending;
    const since = rows => rows.filter(row => Date.parse(row.receivedAt ?? row.timestamp) >= at);
    const record = existsSync(tickFile(index)) ? readJson(tickFile(index)) : { ...pending, outcome:'interrupted; response unknown',
      ...caseEvidence({response:[],outsideCalls:{edge:since(evidence.edge),fake:since(evidence.receipts)}},harness.redact,at) };
    if (!existsSync(tickFile(index))) writeJsonAtomic(tickFile(index),record);
    finish(pending,record);
    pending = null;
  }
  function guard() {
    signal?.throwIfAborted();
    if (existsSync(run.path('STOP')) || existsSync(join(CREW_ROOT,'STOP'))) throw new StopRequested('Salon stop file present');
  }
  try {
    run.log.append('salon.open', { tickMs, shortened });
    harness = await openHarness({ runDir:run.dir, config:run.config, cases:scenario.outages, signal, salon:{startedAt,fixture},
      ...(patchHash && {patchFile:run.path('private','salon.patch')}) });
    recoverAttempt(await reconcile());
    while (true) {
      guard();
      const at = now(), due = startedAt + next * tickMs;
      // On reopening, only future slots (or one exactly due now) may run. In a
      // live process tolerate normal timer jitter, but never drain a backlog.
      if (next < slots && (at >= end || at - due >= tickMs || (align && at > due))) {
        const until = Math.min(slots, Math.ceil((at - startedAt) / tickMs));
        while (next < until) {
          const scheduledAt = startedAt + next * tickMs;
          run.log.append('tick.missed',{index:next++,scheduledAt,observedAt:at,gapMs:at-scheduledAt});
        }
        continue;
      }
      align = false;
      if (at >= end) break;
      const delay = Math.min(end, due) - at;
      if (delay > 0) {
        const wakeIn = Math.min(delay,5000);
        await sleep(wakeIn);
        // A suspended timer can oversleep a boundary without missing an entire interval.
        align = now() - (at + wakeIn) > Math.min(1000, tickMs / 10);
        continue;
      }
      const plan = outageAt(scenario,(at-startedAt)/minuteMs);
      await harness.setPlan(plan);
      const data = {index:next++,scheduledAt:due,at,plan:plan?.id ?? 'healthy'};
      run.log.append('tick.started',data);
      pending = data;
      const obs = await harness.run(flow);
      const clean = caseEvidence(obs,harness.redact,at);
      const record = {...data, outcome:'observed', response:clean.response, edge:clean.edge, fake:clean.fake};
      writeJsonAtomic(tickFile(data.index), record); // Retain the response even if reconciliation fails.
      await reconcile();
      finish(data,record);
      pending = null;
      align = true; // A slow flow cannot trigger a late call for a slot it spanned.
    }
    await harness.quiesce();
    await reconcile();
    // Only mark finished after close restores the pre-night database.
  } catch (error) {
    if (harness) {
      await harness.quiesce();
      recoverAttempt(await reconcile());
    }
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    try { report(); } finally { await harness?.close(); }
  }
  run.log.append('salon.finished',{ticks:slots});
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export async function salonCommand(args) {
  const opts = salonOptions(args), config = loadConfig();
  const scenario = validateScenario(readJson(opts.file)), id = opts.id ?? `salon-${randomUUID()}`;
  const stateFile = join(CREW_ROOT,'runs',id,'state.json');
  const saved = existsSync(stateFile) ? readJson(stateFile) : null;
  if (saved && (!saved.salon || JSON.stringify(saved.salon.scenario) !== JSON.stringify(scenario))) throw Error('Run does not match scenario');
  const tickSeconds = opts.tickSeconds ?? saved?.salon.tickSeconds ?? null;
  if ((saved && saved.salon.tickSeconds !== tickSeconds) || (tickSeconds !== null && tickSeconds >= scenario.tickMinutes * 60)) throw Error('Invalid shortened interval');
  const tickMs = tickSeconds === null ? scenario.tickMinutes * 60000 : tickSeconds * 1000;
  const minutes = scenario.durationMinutes * tickMs / scenario.tickMinutes / 60000;
  const patch = opts.patch && readFileSync(opts.patch);
  const patchHash = patch ? digest(patch) : saved?.salon.patchHash ?? null;
  if (saved && patchHash !== saved.salon.patchHash) throw Error('Patch differs from original run');
  const privateDir = join(CREW_ROOT,'runs',id,'private'), patchFile = join(privateDir,'salon.patch');
  if (!saved && patch) {
    mkdirSync(privateDir,{recursive:true,mode:0o700});
    writeFileSync(patchFile + '.tmp',patch,{mode:0o600});
    renameSync(patchFile + '.tmp',patchFile);
  }
  const salon = saved?.salon ?? {scenario, flow:readJson(join(CREW_ROOT,scenario.flow)), tickMs, tickSeconds, shortened:tickSeconds !== null, patchHash};
  const run = new Run(id,{...config,limits:{...config.limits,maxMinutes:minutes}},{salon});
  if (patchHash && digest(readFileSync(patchFile)) !== patchHash) throw Error('Saved patch does not match');
  run.config = {...config,limits:run.state.limits,target:run.state.target};
  console.log(`Run: ${id}${run.state.salon.shortened ? `\n${SHORTENED_LABEL}` : ''}`);
  const { openHarness } = await import('./pronto-cases.mjs');
  return supervised(run, signal => runSalon({run,openHarness,signal}));
}
