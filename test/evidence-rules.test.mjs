import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeServices } from '../src/edge/fake-services.mjs';
import { healthyPlan, oneRulePlan, writePlan } from '../src/edge/plan.mjs';
import { observe, snapshot, changes } from '../src/judge/observe.mjs';
import { evaluate } from '../src/judge/evidence-rules.mjs';

const app = `
import { createServer } from 'node:http';
const notes = new Map();
process.on('message', msg => { if (msg === 'reset') notes.clear(); process.send({notes:[...notes.values()]}); });
createServer(async (req,res) => {
  if (req.url.startsWith('/dedup') || req.url === '/lost') {
    for (const [id, host] of [[1,'archive.invalid'],[2,'notify.invalid']]) {
      if (notes.get(id)?.status === 'sent') continue;
      const row = {id,status:'pending'}; notes.set(id,row);
      try {
        const result = await fetch('http://'+host+'/event',{method:'POST',body:'hello'});
        if (!result.ok) throw Error('send failed');
        row.status = 'sent';
      } catch {
        if (req.url === '/lost') row.status = 'sent';
        res.writeHead(503).end('pending'); return;
      }
    }
    res.end('done'); return;
  }
  const broken = req.url === '/broken';
  const retry = notes.has(1);
  const row = {id:1, text:'hello', status:broken?'sent':'pending'};
  notes.set(1,row);
  const signal = AbortSignal.timeout(150);
  try {
    for(let i=0;i<(retry && broken ? 2 : 1);i++) {
      const r = await fetch('http://notify.invalid/event',{ method:'POST',body:row.text,signal });
      if(!r.ok) throw Error('upstream failed');
      await r.json();
    }
    row.status='sent';
  } catch(e) {
    if(!broken) { res.writeHead(502,{'content-type':'application/json'}).end(JSON.stringify({error:'not sent'})); return; }
    if(signal.aborted) return;
  }
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true}));
}).listen(0,'127.0.0.1',function(){process.send(this.address().port)});`;

test('judge isolated healthy, faulted and retry flows through the edge preload', async t => {
  const dir = await mkdtemp(join(tmpdir(),'judge-')); t.after(() => rm(dir,{recursive:true,force:true}));
  const callLog = join(dir,'edge'), fakeServiceLog = join(dir,'received'), plan = join(dir,'plan');
  const fake = await startFakeServices({port:0,logFile:fakeServiceLog,recordBodies:true}); t.after(() => fake.close());
  const options = {redirects:{'notify.invalid':fake.url,'archive.invalid':fake.url}};
  const install = mode => writePlan(plan,mode ? oneRulePlan({id:mode,match:{host:'notify.invalid'},fault:mode},options) : healthyPlan(options));
  await install(null);
  const preload = fileURLToPath(new URL('../src/edge/preload.mjs',import.meta.url));
  const child = fork('--eval',[app],{silent:true,execArgv:['--import',preload,'--input-type=module'],env:{...process.env,NIGHT_SHIFT_CALL_LOG:callLog,NIGHT_SHIFT_FAULT_PLAN:plan}});
  const exit = once(child,'exit'); t.after(async () => { child.kill(); await exit; });
  const [port] = await Promise.race([once(child,'message'),exit.then(() => { throw Error('app exited'); })]);
  const rpc = async msg => { const reply = once(child,'message'); child.send(msg); return (await reply)[0]; };
  for (const handler of ['dedup','lost']) {
    const run = () => observe({baseURL:`http://127.0.0.1:${port}`,requests:[{path:`/${handler}`,method:'POST'}],dbSnapshot:() => rpc('snapshot'),callLog,fakeServiceLog,appProcess:child});
    await install(null); await rpc('reset'); const healthy = await run();
    await install('http500'); await rpc('reset'); const faulted = await run();
    await install(null); const recovery = await run(); // do not reset the database
    const phases = {healthy,faulted,recovery};
    const hosts = o => o.outsideCalls.fake.map(c => c.originalHost);
    assert.deepEqual(hosts(healthy),['archive.invalid','notify.invalid']);
    assert.deepEqual(hosts(faulted),['archive.invalid']);
    assert.deepEqual(hosts(recovery),handler === 'lost' ? [] : ['notify.invalid']);
    const findings = evaluate({...phases, fault:{host:'notify.invalid'}});
    assert.deepEqual(findings.map(f => f.ruleId), handler === 'lost' ? ['R7'] : []);
    if (handler === 'lost') {
      for (const [name,o] of Object.entries(phases))
        assert.deepEqual(JSON.parse(findings[0].evidence[`${name}.outsideCalls.fake`]),o.outsideCalls.fake);
      assert.deepEqual(JSON.parse(findings[0].evidence['recovery.response']),recovery.response);
    }
  }
  for (const handler of ['correct','broken']) {
    const run = () => observe({baseURL:`http://127.0.0.1:${port}`,requests:[{path:`/${handler}`,method:'POST'}],dbSnapshot:() => rpc('snapshot'),callLog,fakeServiceLog,appProcess:child,flowTimeoutMs:750});
    await install(null); await rpc('reset'); const healthy = await run();
    assert.equal(healthy.response[0].status,200); assert.equal(healthy.outsideCalls.fake.length,1);
    await rpc('reset'); assert.deepEqual(evaluate({healthy,faulted:await run()}),[]);
    for (const mode of ['http500','refused','timeout','bad_json']) {
      await rpc('reset'); await install(mode); const faulted = await run();
      assert.equal(faulted.outsideCalls.edge[0].fault,mode);
      const fault = {host:'notify.invalid'};
      const findings = evaluate({healthy,faulted,fault});
      if (handler === 'correct') { assert.equal(faulted.response[0].status,502); assert.deepEqual(findings,[]); }
      else {
        const ids = findings.map(f => f.ruleId).sort();
        assert.deepEqual(ids,mode === 'timeout' ? ['R2','R6'] : ['R3','R6','R9']);
        await install(null); const recovery = await run();
        const retry = evaluate({healthy,faulted,recovery,fault});
        assert.ok(retry.some(f => f.ruleId === 'R5' && f.evidence['recovery.outsideCalls.fake']));
        assert.ok(!retry.some(f => f.ruleId === 'R7')); // duplicate delivery is R5, not still owed
        for (const f of retry) { assert.ok(Object.keys(f.evidence).length); for (const v of Object.values(f.evidence)) JSON.parse(v); }
      }
    }
  }
});

test('R4 and R7 distinguish a carried pending row, an admitted delay and a completed update', () => {
  const empty = snapshot({jobs:[]});
  const state = status => snapshot({jobs:[{id:1,status}]});
  const phase = (dbBefore,dbAfter,body) => ({dbBefore,dbAfter,dbChanges:changes(dbBefore,dbAfter),outsideCalls:{edge:[],fake:[]},response:[{complete:true,status:200,body}],serverLog:{lines:[]}});
  const healthy = phase(empty,state('sent'),'done'), faulted = phase(empty,state('pending'),'pending');
  const ids = recovery => evaluate({healthy,faulted,recovery}).map(f => f.ruleId);
  assert.deepEqual(ids(phase(state('pending'),state('pending'),'done')),['R4','R7']);
  assert.deepEqual(ids(phase(state('pending'),state('pending'),'{"pending":true}')),[]);
  assert.deepEqual(ids(phase(state('pending'),state('sent'),'done')),[]);
});

test('recovery receipts cannot substitute a different host or channel for an owed SMTP send', () => {
  const phase = fake => ({response:[{complete:true,status:200,body:'done'}],outsideCalls:{fake,edge:[]},dbChanges:[],serverLog:{lines:[]}});
  const smtp = {channel:'smtp',originalHost:'a.invalid',recipientCount:1,bodySha256:'first'};
  const healthy = phase([smtp]), faulted = phase([]);
  const ids = call => evaluate({healthy,faulted,recovery:phase([call])}).map(f => f.ruleId);
  assert.deepEqual(ids({...smtp,originalHost:'b.invalid'}),['R7']);
  assert.deepEqual(ids({originalHost:smtp.originalHost,method:'POST',path:'/'}),['R7']);
  assert.deepEqual(ids({...smtp,bodySha256:'regenerated'}),[]);
});

function exposedDetail(body) {
  const healthy = { response: [], dbChanges: [], outsideCalls: { edge: [], fake: [] }, serverLog: { lines: [] } };
  return evaluate({ healthy, faulted: { ...healthy, response: [{ status: 500, body }] } }).find(f => f.ruleId === 'R8');
}

test('R8 quotes a stack frame but does not join fragments across lines', () => {
  const frame = '  at handler (file(name).js:12:34)';
  assert.equal(exposedDetail(`Error\n${frame} trailing text`).evidence['faulted.response[0].body (excerpt)'], JSON.stringify(frame));
  assert.equal(exposedDetail('  at handler (file.js\n:12:34)'), undefined);
});

test('R8 checks a 200 KiB near-match in under 200 ms and ignores detail beyond the cap', () => {
  const body = 'at f('.padEnd(200 * 1024 - 10, '(') + '/app/token';
  const start = performance.now();
  const finding = exposedDetail(body);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 200, `R8 took ${elapsed} ms`);
  assert.equal(finding, undefined);
});

test('partial and missing writes, duplicate rows, crashes and exposed details quote their evidence', () => {
  const dbBefore = snapshot({a:[],b:[]});
  const run = (a,b) => { const dbAfter = snapshot({a,b}); return {dbBefore,dbAfter,dbChanges:changes(dbBefore,dbAfter),outsideCalls:{edge:[],fake:[]},serverLog:{lines:[],alive:true},elapsedMs:2,flowTimeoutMs:100,response:[{status:200,headers:{},body:'ok',complete:true}]}; };
  const row = {id:1,value:'x'};
  const healthy = run([row],[row]), faulted = run([row,{...row,id:2}],[]);
  faulted.serverLog.lines.push({stream:'stderr',line:'Unhandled rejection'});
  faulted.response[0].body='value=TEST-DUMMY';
  const findings = evaluate({healthy,faulted,fault:{dummySecrets:['TEST-DUMMY']}});
  assert.deepEqual(findings.map(f => f.ruleId).sort(),['R1','R4','R5','R6','R8']);
  assert.equal(findings.at(-1).evidence['faulted.response[0].body (excerpt)'],'"TEST-DUMMY"');
});
