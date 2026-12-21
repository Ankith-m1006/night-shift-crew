import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { CREW_ROOT, Run, StopRequested, loadConfig, readJson, writeJsonAtomic } from '../run.mjs';
import { caseEvidence } from './case-evidence.mjs';
import { faults, supervised } from './cases.mjs';
import { buildLedger, renderPairReport, renderReport, SHORTENED_LABEL } from './salon-ledger.mjs';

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
    else if (arg === '--pair' && !opts.pair) opts.pair = true;
    else if (/^--patch-status=[^\r\n]+$/.test(arg) && !opts.patchStatus) opts.patchStatus = arg.slice(15);
    else if (/^--tick-seconds=\d+$/.test(arg) && !opts.tickSeconds && positive(Number(arg.slice(15)))) opts.tickSeconds = Number(arg.slice(15));
    else if (/^[a-zA-Z0-9][\w-]*$/.test(arg) && !opts.id) opts.id = arg;
    else throw Error('Invalid salon arguments');
  }
  if (!opts.file) throw Error('Expected --scenario=<file>');
  return opts;
}

// The append-only start record reserves a slot BEFORE issuing its request. Never replay
// a request of unknown outcome. Reconcile its durable receipts on the next invocation.
export async function runSalon({ run, openHarness, signal, now = Date.now, sleep = ms => wait(ms, undefined, {signal}), untilSlot, harnessCache = new Map() }) {
  const { scenario, flow, tickMs, shortened, patchHash } = run.state.salon;
  const startedAt = Date.parse(run.state.startedAt), minuteMs = tickMs / scenario.tickMinutes;
  const end = startedAt + scenario.durationMinutes * minuteMs, slots = Math.ceil(scenario.durationMinutes / scenario.tickMinutes);
  const fixture = { ...scenario.fixture, dueMinutes: scenario.fixture.dueMinutes.map(m => Math.round(m * minuteMs) / 60000) };
  const { pair, patchPath, patchStatus } = run.state.salon;
  const reportFile = run.path('SALON-REPORT.md');
  const sides = (pair ? ['original','patched'] : [undefined]).map(instance => {
    const file = run.path(instance ? `ledger-${instance}.json` : 'ledger.json');
    return { instance, file, ledger:existsSync(file) ? readJson(file) : [] };
  });
  // Wait for both outcomes before quiescing or restoring either database.
  async function each(fn) {
    const results = await Promise.allSettled(sides.map(async side => fn(side)));
    const error = results.find(r => r.status === 'rejected');
    if (error) throw error.reason;
    return results.map(r => r.value);
  }
  const history = run.log.entries(), ticks = new Map(), directory = run.path('ticks');
  mkdirSync(directory, {recursive:true});
  for (const {event,data} of history) if (['tick.started','tick.missed','tick.finished'].includes(event)) ticks.set(data.index, { event, data });
  let next = ticks.size, align = history.some(e => e.event === 'salon.open');
  const report = () => {
    const options = {scenario,startedAt,tickMs,shortened,endedAt:Math.min(now(), end)};
    writeFileSync(reportFile + '.tmp', pair ? renderPairReport({sides,patchPath,patchStatus,...options}) : renderReport({ledger:sides[0].ledger,...options}));
    renameSync(reportFile + '.tmp', reportFile);
  };
  if (history.some(e => e.event === 'salon.finished')) { report(); return; }
  async function reconcile(side) {
    const evidence = await side.harness.salonEvidence();
    side.ledger = buildLedger({ ...evidence, startedAt, fixture, asOf:Math.min(now(),end), previous:side.ledger });
    writeJsonAtomic(side.file, side.ledger);
    return evidence;
  }
  const tickFile = (index, instance) => join(directory, `${index}${instance ? '-'+instance : ''}.json`);
  function finish(data, records) {
    const summaries = records.map((record,i) => ({outcome:record.outcome, statuses:record.response.map(r => r.status), receipts:record.fake.length,
      owed:sides[i].ledger.length, stillOwed:sides[i].ledger.filter(row => !row.deliveryCount).length}));
    run.log.append('tick.finished', {...data,...(pair ? {original:summaries[0],patched:summaries[1]} : summaries[0])});
  }
  let pending = ticks.get(next - 1)?.event === 'tick.started' ? ticks.get(next - 1).data : null;
  function recoverAttempt(evidence) {
    if (!pending) return;
    const {index, at} = pending;
    const since = rows => rows.filter(row => Date.parse(row.receivedAt ?? row.timestamp) >= at);
    const records = sides.map(({instance,harness},i) => {
      const file = tickFile(index,instance);
      if (existsSync(file)) return readJson(file);
      const record = { ...pending, outcome:'interrupted; response unknown',
        ...caseEvidence({response:[],outsideCalls:{edge:since(evidence[i].edge),fake:since(evidence[i].receipts)}},harness.redact,at) };
      writeJsonAtomic(file,record);
      return record;
    });
    finish(pending,records);
    pending = null;
  }
  function guard() {
    signal?.throwIfAborted();
    if (existsSync(run.path('STOP')) || existsSync(join(CREW_ROOT,'STOP'))) throw new StopRequested('Salon stop file present');
  }
  let early = false;
  try {
    let opened = false;
    for (const side of sides) {
      if (harnessCache.has(side.instance)) side.harness = harnessCache.get(side.instance);
      else {
        opened = true;
        side.harness = await openHarness({ runDir:run.dir, config:run.config, cases:scenario.outages, signal, salon:{startedAt,fixture}, instance:side.instance,
          ...(patchHash && side.instance !== 'original' && {patchFile:run.path('private','salon.patch')}) });
        harnessCache.set(side.instance, side.harness);
      }
    }
    if (opened) run.log.append('salon.open', { tickMs, shortened });
    recoverAttempt(await each(reconcile));
    if (opened && pair && now() < end) {
      guard();
      await each(({harness}) => harness.ready());
    }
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
      if (untilSlot !== undefined && next >= untilSlot) { early = true; return {done:false}; }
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
      await each(({harness}) => harness.setPlan(plan));
      const data = {index:next++,scheduledAt:due,at,plan:plan?.id ?? 'healthy'};
      run.log.append('tick.started',data);
      pending = data;
      let records;
      try {
        records = await each(async ({harness,instance}) => {
          const clean = caseEvidence(await harness.run(flow),harness.redact,at);
          const record = {...data, outcome:'observed', response:clean.response, edge:clean.edge, fake:clean.fake};
          writeJsonAtomic(tickFile(data.index,instance), record);
          return record;
        });
      } finally {
        if (pair) {
          const [original,patched] = await each(({harness}) => harness.resources());
          run.log.append('tick.resources',{index:data.index,original,patched});
        }
      }
      await each(reconcile);
      finish(data,records);
      pending = null;
      align = true; // A slow flow cannot trigger a late call for a slot it spanned.
    }
    await each(({harness}) => harness.quiesce());
    await each(reconcile);
    // Only mark finished after close restores the pre-night database.
  } catch (error) {
    if (sides.every(side => side.harness)) {
      await each(({harness}) => harness.quiesce());
      recoverAttempt(await each(reconcile));
    }
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    try { report(); } finally { if (!early) await each(({harness}) => harness?.close()); }
  }
  run.log.append('salon.finished',{ticks:slots});
  return {done:true};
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
  const pair = opts.pair ?? saved?.salon.pair ?? false;
  const patchPath = opts.patch ?? saved?.salon.patchPath, patchStatus = opts.patchStatus ?? saved?.salon.patchStatus;
  if ((pair && (!patchPath || !patchStatus?.trim() || /[\r\n]/.test(patchPath))) || (!pair && patchStatus)) throw Error('Pair requires --patch and --patch-status');
  if (saved && (pair !== !!saved.salon.pair || (pair && (patchPath !== saved.salon.patchPath || patchStatus !== saved.salon.patchStatus)))) throw Error('Pair differs from original run');
  const patch = opts.patch && readFileSync(opts.patch);
  const patchHash = patch ? digest(patch) : saved?.salon.patchHash ?? null;
  if (saved && patchHash !== saved.salon.patchHash) throw Error('Patch differs from original run');
  const privateDir = join(CREW_ROOT,'runs',id,'private'), patchFile = join(privateDir,'salon.patch');
  if (!saved && patch) {
    mkdirSync(privateDir,{recursive:true,mode:0o700});
    writeFileSync(patchFile + '.tmp',patch,{mode:0o600});
    renameSync(patchFile + '.tmp',patchFile);
  }
  const salon = saved?.salon ?? {scenario, flow:readJson(join(CREW_ROOT,scenario.flow)), tickMs, tickSeconds, shortened:tickSeconds !== null, patchHash, ...(pair && {pair,patchPath,patchStatus})};
  const run = new Run(id,{...config,limits:{...config.limits,maxMinutes:minutes}},{salon});
  if (patchHash && digest(readFileSync(patchFile)) !== patchHash) throw Error('Saved patch does not match');
  run.config = {...config,limits:run.state.limits,target:run.state.target};
  console.log(`Run: ${id}${run.state.salon.shortened ? `\n${SHORTENED_LABEL}` : ''}`);
  const { openHarness } = await import('./pronto-cases.mjs');
  const { runSalonWorkflow } = await import('./salon-workflow.mjs');
  return supervised(run, signal => runSalonWorkflow({run,openHarness,signal}));
}
