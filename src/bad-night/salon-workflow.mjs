// The salon night as an Omega workflow: one tool step per tick slot, then `close`. Omega saves a
// checkpoint after every step; a restart with the same run id resumes from the last one, so
// finished ticks are not run again. runSalon still owns the timing rules: a slot that passed while
// the crew was down is logged as tick.missed, and an interrupted request is reconciled, never re-sent.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, defineWorkflow, inputStep, outputStep, tool, toolStep } from '@future-agi/omega-core';
import { runSalon } from './salon.mjs';

const TIMEOUT = { timeoutMs: 8 * 60 * 60 * 1000 };

export function salonWorkflow(slots) {
  const args = { arguments: { runId: '{{input.runId}}' } };
  return defineWorkflow({
    id: 'omega-salon', name: 'Omega salon night',
    steps: [inputStep(), ...Array.from({length:slots}, (_, i) => toolStep(`tick-${i}`, `tick-${i}`, args)),
      toolStep('close', 'close', args), outputStep('final', {inputFrom:'nodes.close.content'})]
  }).workflow;
}

export async function runSalonWorkflow({run, openHarness, signal, now, sleep}) {
  const harnessCache = new Map(), timing = {...(now && {now}), ...(sleep && {sleep})};
  if (run.log.entries().some(entry => entry.event === 'salon.finished'))
    return runSalon({run, openHarness, signal, harnessCache, ...timing});
  const { scenario } = run.state.salon, slots = Math.ceil(scenario.durationMinutes / scenario.tickMinutes);
  // Omega reports a failed tool step as a failed run with the error as text. Keep the original
  // error (a stop, a limit, an abort) and throw it, so callers see exactly what happened.
  let failure = null;
  const tools = new ToolRegistry();
  const register = (name, untilSlot) => tools.register(tool({
    name, description: `Run salon ${name}.`, inputSchema: {runId:'string'}, annotations: TIMEOUT,
    execute: async () => {
      try { return await runSalon({run, openHarness, signal, harnessCache, ...timing, ...(untilSlot === undefined ? {} : {untilSlot})}); }
      catch (error) { failure = error; throw error; }
    }
  }));
  for (let i = 0; i < slots; i++) register(`tick-${i}`, i + 1);
  register('close');
  const checkpointFile = run.path('checkpoint.json');
  const onEvent = event => {
    if (event.kind !== 'workflow.checkpointed') return;
    writeFileSync(`${checkpointFile}.tmp`, JSON.stringify({workflowRunId:event.workflowRunId, checkpoint:event.checkpoint}));
    renameSync(`${checkpointFile}.tmp`, checkpointFile);
    run.log.append('workflow.checkpoint', {superstep:event.checkpoint.superstep, next:event.checkpoint.nextNodeIds});
  };
  const runner = new AgentWorkflowRunner({runtime:new OmegaRuntime({tools, providers:new ProviderRegistry()}), agents:[], onEvent});
  const workflow = salonWorkflow(slots);
  let result;
  if (existsSync(checkpointFile)) {
    const {checkpoint} = JSON.parse(readFileSync(checkpointFile, 'utf8'));
    run.log.append('workflow.resumed', {fromSuperstep:checkpoint.superstep, next:checkpoint.nextNodeIds});
    result = await runner.resume(workflow, {input:checkpoint.state.input}, {checkpoint});
  } else {
    run.log.append('workflow.started', {});
    result = await runner.run(workflow, {input:{runId:run.id}});
  }
  if (result.status !== 'succeeded') throw failure ?? new Error(`Salon workflow ${result.status}: ${JSON.stringify(result.output)}`);
  return result;
}
