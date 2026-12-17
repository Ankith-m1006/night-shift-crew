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
import { fixtureRecipientProfiles } from '../targets/pronto/adapter.mjs';
import { evaluate } from '../src/judge/evidence-rules.mjs';

const app = `
import { createServer } from 'node:http';
const notes = new Map();
process.on('message', msg => { if (msg === 'reset') notes.clear(); process.send({notes:[...notes.values()]}); });
createServer(async (req,res) => {
  if (req.url.startsWith('/channels/')) {
    if (!notes.has(1)) {
      const send = (host, body) => fetch('http://'+host+'/event',{method:'POST',body:JSON.stringify(body)});
      const message = {chat_id:9000000001, text:'hello'};
      await send('archive.invalid',message);
      const result = await send('notify.invalid',message);
      if (!result.ok && req.url !== '/channels/dropped') await send('backup.invalid', {
        receiver:req.url === '/channels/wrong' ? 'fixture-client-viber-2' : 'fixture-client-viber-1', type:'text', text:'hello'});

      notes.set(1,{id:1,status:'sent'});
    }
    res.end('done'); return;
  }
  if (req.url.startsWith('/partial/')) {
    const failedDeliveries = [];
    for (const host of ['archive.invalid','notify.invalid']) {
      const sent = (await fetch('http://'+host+'/event',{method:'POST',body:'hello'})).ok;
      if (!sent) failedDeliveries.push(host);
      if (sent || req.url === '/partial/lie') notes.set(host,{id:host,host,status:'sent'});
    }
    const admit = failedDeliveries.length && req.url !== '/partial/silent';
    res.writeHead(admit && req.url !== '/partial/body' ? 503 : 200).end(JSON.stringify(admit ? {failedDeliveries} : {ok:true})); return;
  }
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
  const fake = await startFakeServices({port:0,logFile:fakeServiceLog,recordBodies:true,planPath:plan}); t.after(() => fake.close());
  const profiles = fixtureRecipientProfiles('smtp.invalid');
  const options = {redirects:{'notify.invalid':fake.url,'archive.invalid':fake.url,'backup.invalid':fake.url},
    recipientProfiles:{'notify.invalid':profiles['api.telegram.org'],'backup.invalid':profiles['chatapi.viber.com']}};
  const install = mode => writePlan(plan,mode ? oneRulePlan({id:mode,match:{host:'notify.invalid'},fault:mode},options) : healthyPlan(options));
  await install(null);
  const preload = fileURLToPath(new URL('../src/edge/preload.mjs',import.meta.url));
  const child = fork('--eval',[app],{silent:true,execArgv:['--import',preload,'--input-type=module'],env:{...process.env,NIGHT_SHIFT_CALL_LOG:callLog,NIGHT_SHIFT_FAULT_PLAN:plan}});
  const exit = once(child,'exit'); t.after(async () => { child.kill(); await exit; });
  const [port] = await Promise.race([once(child,'message'),exit.then(() => { throw Error('app exited'); })]);
  const rpc = async msg => { const reply = once(child,'message'); child.send(msg); return (await reply)[0]; };
  for (const variant of ['fallback','wrong','dropped']) {
    const run = () => observe({baseURL:`http://127.0.0.1:${port}`,requests:[{path:`/channels/${variant}`,method:'POST'}],dbSnapshot:() => rpc('snapshot'),callLog,fakeServiceLog,appProcess:child});
    await install(null); await rpc('reset'); const healthy = await run();
    await install('http500'); await rpc('reset'); const faulted = await run();
    await install(null); const recovery = await run();
    assert.deepEqual(recovery.outsideCalls.fake, []);
    const primary = healthy.outsideCalls.fake.at(-1), backup = faulted.outsideCalls.fake.at(-1);
    assert.match(primary.fixtureRecipient, /^[0-9a-f]{64}$/);
    if (variant !== 'dropped') {
      assert.match(backup.fixtureRecipient, /^[0-9a-f]{64}$/);
      assert.equal(primary.fixtureRecipient === backup.fixtureRecipient, variant === 'fallback');
      assert.notEqual(primary.bodySha256, backup.bodySha256);
    }
    assert.doesNotMatch(JSON.stringify([...healthy.outsideCalls.fake, ...faulted.outsideCalls.fake]), /9000000001|fixture-client-viber/);
    const ids = evaluate({healthy,faulted,recovery,fault:{host:'notify.invalid'}}).map(f => f.ruleId);
    assert.deepEqual(ids, variant === 'fallback' ? [] : ['R3','R6','R7','R9']);
  }
  for (const handler of ['admitted','body','lie','silent']) {
    const run = () => observe({baseURL:`http://127.0.0.1:${port}`,requests:[{path:`/partial/${handler}`}],dbSnapshot:() => rpc('snapshot'),callLog,fakeServiceLog,appProcess:child});
    await install(null); await rpc('reset'); const healthy = await run();
    await install('http500'); await rpc('reset'); const faulted = await run();
    assert.deepEqual(faulted.outsideCalls.fake.map(c => c.originalHost), ['archive.invalid']);
    assert.equal(evaluate({healthy,faulted}).some(f => f.ruleId === 'R6'), ['body','lie','silent'].includes(handler), handler);
  }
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
    assert.deepEqual(findings.map(f => f.ruleId), handler === 'lost' ? ['R6','R7'] : []);
    if (handler === 'lost') {
      for (const [name,o] of Object.entries(phases))
        assert.deepEqual(JSON.parse(findings.at(-1).evidence[`${name}.outsideCalls.fake`]),o.outsideCalls.fake);
      assert.deepEqual(JSON.parse(findings.at(-1).evidence['recovery.response']),recovery.response);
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

test('R6 requires named or counted failed deliveries on an error response to excuse partial writes', () => {
  const phase = (status, body, tables) => ({ response:[{complete:true,status,body}], outsideCalls:{fake:[],edge:[]},
    dbChanges:tables.map(table => ({table,kind:'added',states:[]})), serverLog:{lines:[]} });
  const healthy = phase(200,'ok',['a','b']);
  for (const [status, body, admitted] of [
    [503, {failedChannels:['notify']}, true], [422, {result:{failed_count:1}}, true],
    [502, '1 delivery failed', true], [500, '', false], [400, {error:'failed'}, false],
    [503, {failed:true,pending:true}, false], [503, {failedCount:0}, false], [503, {failedChannels:[]}, false],
    [200, {failedChannels:['notify']}, false], [207, {failedCount:1}, false],
  ]) {
    const faulted = phase(status,typeof body === 'string' ? body : JSON.stringify(body),['a']);
    assert.equal(evaluate({healthy,faulted}).some(f => f.ruleId === 'R6'), !admitted, JSON.stringify([status,body]));
  }
});

test('R6 does not excuse a missing delivery on a detailed 2xx even without database writes', () => {
  const phase = (body,fake) => ({response:[{complete:true,status:200,body}],outsideCalls:{edge:[],fake},dbChanges:[],serverLog:{lines:[]}});
  const healthy = phase('ok',[{method:'POST',originalHost:'notify.invalid'}]);
  assert.ok(evaluate({healthy,faulted:phase('{"failedCount":1}',[])}).some(f => f.ruleId === 'R6'));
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
  assert.deepEqual(ids({...smtp,originalHost:'b.invalid'}),['R6','R7']);
  assert.deepEqual(ids({originalHost:smtp.originalHost,method:'POST',path:'/'}),['R6','R7']);
  assert.deepEqual(ids({...smtp,bodySha256:'regenerated'}),['R6']);
});

test('same-destination sends to different fixture users cannot pay each other’s debt', () => {
  const phase = fake => ({response:[{complete:true,status:200,body:'done'}],outsideCalls:{fake,edge:[]},dbChanges:[],serverLog:{lines:[]}});
  const send = (originalHost, fixtureRecipient) => ({ originalHost, method:'POST', path:'/send', fixtureRecipient, bodySha256:'same' });
  const a = send('primary.invalid',1), b = send('primary.invalid',2);
  const healthy = phase([a,b]), recovery = phase([]);
  const ids = id => evaluate({healthy,recovery,faulted:phase([b,send('backup.invalid',id)]),fault:{host:'primary.invalid'}}).map(f => f.ruleId);
  assert.deepEqual(ids(1), []);
  assert.deepEqual(ids(2), ['R6','R7']);
});

test('retry R5 detects accepted HTTP and SMTP repeats even if healthy also sent twice', () => {
  const phase = fake => ({ response:[{complete:true,status:200,body:'ok'}], dbChanges:[], serverLog:{lines:[]}, outsideCalls:{fake,edge:[]}, receiptOffsets:[1] });
  for (const receipt of [{ method:'POST', path:'/send' }, { channel:'smtp' }]) {
    const first = { ...receipt, originalHost:'archive.invalid', fixtureRecipient:1, bodySha256:'a' };
    const second = { ...first, bodySha256:'b' };
    const run = retry => evaluate({ healthy:phase([first,second]), faulted:phase([first,...retry]), noRepeatDeliveries:true }).map(f => f.ruleId);
    assert.deepEqual(run([second]), ['R5']);
    assert.deepEqual(run([{ ...second, fixtureRecipient:2 }]), ['R6']); // no duplicate, but one healthy delivery is missing
    assert.deepEqual(run([]), ['R6']);
  }
});

test('R2 does not call an incomplete response a hang before the budget expires', () => {
  const healthy = { response: [{complete:true, status:200, body:'done'}], dbChanges: [], outsideCalls: { edge: [], fake: [] }, serverLog: { lines: [] }, elapsedMs:10 };
  const faulted = { ...healthy, flowTimeoutMs:100, elapsedMs:15, response:[{complete:false, error:'ECONNRESET', body:''}] };
  assert.deepEqual(evaluate({healthy,faulted}), []);
  assert.deepEqual(evaluate({healthy,faulted:{...faulted,elapsedMs:101}}).map(f => f.ruleId), ['R2']);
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
