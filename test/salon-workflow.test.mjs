import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunLog } from '../src/runlog.mjs';
import { StopRequested } from '../src/run.mjs';
import { runSalon } from '../src/bad-night/salon.mjs';
import { runSalonWorkflow } from '../src/bad-night/salon-workflow.mjs';

const scenario = {
  id:'workflow-test', flow:'flows/pronto/scheduled-notifications.json', durationMinutes:4, tickMinutes:1,
  fixture:{dueRecipients:1,dueMinutes:[0]}, outages:[]
};

function suite(t, id = 'workflow-night') {
  const dir = mkdtempSync(join(tmpdir(),'salon-workflow-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const start = Date.parse('2026-01-01T00:00:00Z'), tickMs = 1000;
  let clock = start, opens = 0, closes = 0;
  const flow = {steps:[]};
  const run = {id,dir,path:(...parts)=>join(dir,...parts),log:new RunLog(join(dir,'log.jsonl')),
    state:{startedAt:new Date(start).toISOString(),salon:{scenario,flow,tickMs,shortened:true}},config:{}};
  const runs = [];
  const harness = onRun => ({
    setPlan(){}, run:async () => { const index = runs.length; runs.push(index); if (onRun) await onRun(index); return {response:[],outsideCalls:{edge:[],fake:[]}}; },
    salonEvidence:()=>({db:{'public.appointments':new Map()},edge:[],receipts:[]}), redact:value=>value,
    quiesce(){}, close(){closes++;}
  });
  const openHarness = options => { opens++; return harness(options.onRun); };
  return {run,runs,openHarness,clock:()=>clock,jump:ms=>{clock=start+ms;},advance:ms=>{clock+=ms;},opens:()=>opens,closes:()=>closes};
}

test('short workflow checkpoints every tick and close, then finishes once', async t => {
  const s = suite(t);
  await runSalonWorkflow({run:s.run,openHarness:s.openHarness,now:s.clock,sleep:ms=>s.advance(ms)});
  const entries = s.run.log.entries();
  assert.ok(entries.filter(e=>e.event==='workflow.checkpoint').length >= 5);
  assert.equal(entries.filter(e=>e.event==='salon.finished').length,1);
  assert.equal(entries.filter(e=>e.event==='tick.finished').length,4);
  assert.equal(s.opens(),1); assert.equal(s.closes(),1);
});

test('workflow resumes after an interrupted slot without rerunning completed slots', async t => {
  const s = suite(t);
  const stop = new Error('slot interrupted');
  const firstHarness = options => {
    s.opens(); // opening is recorded by wrapper below
    return {
      setPlan(){}, run:async()=>{const index=s.runs.length;s.runs.push(index);if(index===2)throw stop;return {response:[],outsideCalls:{edge:[],fake:[]}};},
      salonEvidence:()=>({db:{'public.appointments':new Map()},edge:[],receipts:[]}),redact:value=>value,quiesce(){},close(){s.closes();}
    };
  };
  const open = () => firstHarness();
  await assert.rejects(runSalonWorkflow({run:s.run,openHarness:open,now:s.clock,sleep:ms=>s.advance(ms)}), error=>error===stop);
  s.jump(4000);
  await runSalonWorkflow({run:s.run,openHarness:()=>{
    return {setPlan(){},run:async()=>{const index=s.runs.length;s.runs.push(index);return {response:[],outsideCalls:{edge:[],fake:[]}};},
      salonEvidence:()=>({db:{'public.appointments':new Map()},edge:[],receipts:[]}),redact:value=>value,quiesce(){},close(){s.closes();}};
  },now:s.clock,sleep:ms=>s.advance(ms)});
  const entries=s.run.log.entries();
  assert.ok(entries.some(e=>e.event==='workflow.resumed'));
  assert.deepEqual(s.runs,[0,1,2]);
  assert.ok(entries.some(e=>e.event==='tick.missed'&&e.data.index===3));
  assert.ok(entries.some(e=>e.event==='salon.finished'));
});

test('workflow rethrows the original StopRequested instance', async t => {
  const s=suite(t), stop=new StopRequested('stop');
  const openHarness=()=>({setPlan(){},run:async()=>{throw stop;},salonEvidence:()=>({db:{'public.appointments':new Map()},edge:[],receipts:[]}),redact:value=>value,quiesce(){},close(){}});
  await assert.rejects(runSalonWorkflow({run:s.run,openHarness,now:s.clock,sleep:ms=>s.advance(ms)}),error=>error===stop);
});

test('untilSlot returns early without closing the harness', async t => {
  const s=suite(t);
  const cache=new Map();
  const result=await runSalon({run:s.run,openHarness:s.openHarness,now:s.clock,sleep:ms=>s.advance(ms),untilSlot:1,harnessCache:cache});
  assert.deepEqual(result,{done:false});
  assert.equal(s.closes(),0);
});
