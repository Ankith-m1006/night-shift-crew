import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunLog, verifyLog } from '../src/runlog.mjs';
import { readJson } from '../src/run.mjs';
import { outageAt, runSalon, salonOptions, validateScenario } from '../src/bad-night/salon.mjs';

const scenario = readJson(new URL('../scenarios/pronto/salon-night.json',import.meta.url));
test('authored half-open windows return to healthy and a tick can straddle the SMTP end', () => {
  validateScenario(scenario);
  for (const window of scenario.outages) {
    assert.equal(outageAt(scenario,window.startMinute-0.01),null);
    assert.deepEqual(outageAt(scenario,window.startMinute),window);
    assert.equal(outageAt(scenario,window.endMinute),null);
  }
  assert.equal(outageAt(scenario,255).fault,'reset');
  assert.equal(outageAt(scenario,270),null);
  assert.throws(() => validateScenario({...scenario,outages:[...scenario.outages].reverse()}));
  assert.deepEqual(salonOptions(['--scenario=a','--tick-seconds=2','abc','--patch=b']),{file:'a',tickSeconds:2,id:'abc',patch:'b'});
  for (const bad of ['0','-1','1.5','abc','Infinity']) assert.throws(() => salonOptions(['--scenario=a',`--tick-seconds=${bad}`]));
});

test('night reminders cover every outage and at least five distinct healthy ticks', () => {
  const { dueMinutes } = validateScenario(scenario).fixture;
  assert.ok(dueMinutes.every(m => m % scenario.tickMinutes === 0));
  for (const window of scenario.outages) {
    assert.ok(dueMinutes.filter(m => outageAt(scenario, m) === window).length >= 2, window.id);
  }
  assert.ok(new Set(dueMinutes.filter(m => !outageAt(scenario, m))).size >= 5);
});

function suite(t) {
  const dir = mkdtempSync(join(tmpdir(),'salon-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const start = Date.parse('2026-01-01T00:00:00Z'), tickMs = 1000;
  let clock = start, closed = 0;
  const plans = [], flow = {steps:[]};
  const run = { dir, path:(...parts) => join(dir,...parts), log:new RunLog(join(dir,'log.jsonl')),
    state:{startedAt:new Date(start).toISOString(),salon:{scenario,flow,tickMs,shortened:true}}, config:{} };
  const h = { setPlan:p => plans.push(p?.fault ?? null), run:f => {
    assert.deepEqual(f,flow); return {response:[{status:200,body:'ok'}],outsideCalls:{edge:[],fake:[]}};
  }, salonEvidence:() => ({db:{'public.appointments':new Map()},edge:[],receipts:[]}), redact:v=>v, quiesce:()=>{}, close:()=>{closed++;} };
  const execute = extra => runSalon({run,openHarness:({salon})=>{assert.deepEqual(salon.fixture.dueMinutes,scenario.fixture.dueMinutes.map(m => m / scenario.tickMinutes / 60));return h;},now:()=>clock,sleep:ms=>{clock+=ms;},...extra});
  return {run,h,plans,execute,closed:()=>closed, jump:offset=>{clock=start+offset;}};
}

test('resume logs each elapsed slot, reconciles an interrupted attempt, and waits for the next wall-clock boundary', async t => {
  const s = suite(t);
  const first = s.h.run;
  s.h.run = () => { throw Error('connection lost'); };
  await assert.rejects(s.execute(),/connection lost/);
  s.jump(3250);
  s.h.run = first;
  await s.execute();
  assert.deepEqual(s.run.log.entries().filter(x=>x.event==='tick.missed').map(x=>[x.data.index,x.data.gapMs]),[[1,2250],[2,1250],[3,250]]);
  const started = s.run.log.entries().filter(x=>x.event==='tick.started');
  assert.deepEqual(started.slice(0,2).map(x=>x.data.index),[0,4]);
  assert.ok(started.every(x=>x.data.at === x.data.scheduledAt));
  assert.equal(s.plans[1],'http500');
  assert.equal(readJson(s.run.path('ticks','0.json')).outcome,'interrupted; response unknown');
  assert.deepEqual(readJson(s.run.path('ticks','4.json')).response,[{status:200,body:'ok'}]);
  assert.equal(s.closed(),2);
  assert.equal(verifyLog(s.run.path('log.jsonl')).ok,true);
  const report = readFileSync(s.run.path('SALON-REPORT.md'),'utf8');
  assert.match(report,/SHORTENED TICKS: test, not a real night/);
  await s.execute({openHarness:()=>assert.fail('complete night must not reopen')});
});

test('kill after reserving a slot never reissues the uncertain request', async t => {
  const s = suite(t);
  const at = Date.parse(s.run.state.startedAt);
  s.run.log.append('salon.open',{});
  s.run.log.append('tick.started',{index:0,at,scheduledAt:at,plan:'healthy'});
  s.jump(2000);
  await s.execute();
  const events = s.run.log.entries();
  assert.deepEqual(events.filter(e=>e.event==='tick.started').slice(0,2).map(e=>e.data.index),[0,2]);
  assert.equal(events.find(e=>e.event==='tick.missed').data.index,1);
  assert.equal(events.find(e=>e.event==='tick.finished').data.outcome,'interrupted; response unknown');
});

test('CLI persists and reuses the short-test interval and patch without a live run', t => {
  const root = mkdtempSync(join(tmpdir(),'salon-cli-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const path of ['bin','src','scenarios','flows','crew.config.json']) cpSync(new URL(`../${path}`,import.meta.url),join(root,path),{recursive:true});
  symlinkSync(fileURLToPath(new URL('../node_modules',import.meta.url)),join(root,'node_modules')); // the salon now imports Omega
  writeFileSync(join(root,'src/bad-night/pronto-cases.mjs'),`import {writeFileSync} from 'node:fs';
    export function openHarness({runDir}) {
      writeFileSync(runDir+'/STOP','stop');
      return {salonEvidence:()=>({db:{'public.appointments':[]},edge:[],receipts:[]}),quiesce(){},close(){}};
    }`);
  writeFileSync(join(root,'fix.patch'),'test patch');
  const command = extra => spawnSync(process.execPath,['bin/bad-night.mjs','salon','--scenario=scenarios/pronto/salon-night.json','test-night',...extra],{cwd:root,encoding:'utf8'});
  const dir = join(root,'runs','test-night');
  for (const extra of [['--tick-seconds=2','--patch=fix.patch'],[]]) {
    const answer = command(extra);
    assert.match(answer.stderr,/Salon stopped/);
    assert.match(answer.stdout,/SHORTENED TICKS: test, not a real night/);
    const {salon} = readJson(join(dir,'state.json'));
    assert.equal(salon.tickSeconds,2);
    assert.equal(salon.tickMs,2000);
    assert.equal(salon.shortened,true);
    assert.equal(readFileSync(join(dir,'private','salon.patch'),'utf8'),'test patch');
    assert.match(readFileSync(join(dir,'SALON-REPORT.md'),'utf8'),/SHORTENED TICKS/);
  }
  assert.equal(command(['--tick-seconds=3']).status,1);
  const pair = extra => spawnSync(process.execPath,['bin/bad-night.mjs','salon','--scenario=scenarios/pronto/salon-night.json','pair-night',...extra],{cwd:root,encoding:'utf8'});
  assert.equal(pair(['--pair','--patch=fix.patch']).status,1);
  for (const flags of [['--pair','--patch=fix.patch','--patch-status=NOT PROVEN','--tick-seconds=2'],[]]) {
    assert.match(pair(flags).stderr,/Salon stopped/);
    const title = readFileSync(join(root,'runs/pair-night/SALON-REPORT.md'),'utf8').split('\n')[0];
    assert.match(title,/fix\.patch.*NOT PROVEN.*SHORTENED TICKS/);
  }
  assert.doesNotMatch(pair(['--patch-status=changed']).stderr,/Salon stopped/);
});

test('pair dispatches shared slots and plans, retaining separate receipts and resource samples', async t => {
  const s = suite(t), {salon} = s.run.state, at = Date.parse(s.run.state.startedAt);
  Object.assign(salon, {pair:true,patchPath:'fix.patch',patchStatus:'NOT PROVEN',patchHash:'fixture'});
  const id = n => `97437524-98ac-4bf3-b842-${String(n).padStart(12,'0')}`;
  const appointment = {id:id(41),client_id:id(31),business_id:id(2),status:'confirmed',starts_at:new Date(at+25*3600000).toISOString()};
  const calls = {original:[],patched:[]}, ready = new Set();
  await s.execute({openHarness:({instance,patchFile}) => {
    assert.equal(patchFile,instance === 'patched' ? s.run.path('private','salon.patch') : undefined);
    let plan;
    const receipts = [];
    return {...s.h,ready:()=>ready.add(instance),setPlan:p=>{plan=p?.id;},run:f=>{
      assert.equal(ready.size,2);
      calls[instance].push(plan);
      if (instance === 'patched' && !receipts.length) receipts.push({fixtureRecipient:createHash('sha256').update('fixture-recipient:2').digest('hex'),
        originalHost:'api.telegram.org',method:'POST',timestamp:s.run.state.startedAt});
      return s.h.run(f);
    }, salonEvidence:()=>({db:{'public.appointments':new Map([[appointment.id,appointment]])},edge:[],receipts}),resources:()=>({rssBytes:instance === 'original' ? 3 : 4})};
  }});
  assert.deepEqual(calls.original,calls.patched);
  assert.equal(calls.original.length,26);
  for (const [side,count] of [['original',0],['patched',1]]) {
    const ledger = readJson(s.run.path(`ledger-${side}.json`));
    assert.equal(ledger.find(row=>row.channel==='telegram').deliveryCount,count);
  }
  const samples = s.run.log.entries().filter(e=>e.event==='tick.resources');
  assert.deepEqual(samples.map(e=>e.data.index),Array.from({length:26},(_,i)=>i));
  assert.deepEqual(samples[0].data,{index:0,original:{rssBytes:3},patched:{rssBytes:4}});
  const report = readFileSync(s.run.path('SALON-REPORT.md'),'utf8');
  assert.match(report,/^# [^\n]*fix\.patch[^\n]*NOT PROVEN[^\n]*SHORTENED TICKS/);
  assert.match(report,/client-1\/reminder_24h\/telegram \| 0 \(still owed\) \| 1 \(/);
});

test('a suspended process skips slots rather than firing a catch-up burst', async t => {
  const s = suite(t);
  let elapsed = 0;
  await s.execute({sleep:ms=>{elapsed += elapsed === 0 ? 4600 : ms; s.jump(elapsed);}});
  assert.deepEqual(s.run.log.entries().filter(x=>x.event==='tick.missed').map(x=>x.data.index),[1,2,3,4]);
  assert.equal(s.plans.length,22);
});
