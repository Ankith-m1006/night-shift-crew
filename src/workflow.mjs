// The crew as an Omega workflow: Scout -> Breaker -> Fixer -> Judge -> Reporter, one superstep
// each. Omega saves a checkpoint after every superstep; a restarted run resumes from it. Each
// step is also idempotent on its own (Run.step), so a step that was cut off part-way simply runs
// again from a clean working folder.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { breaker, fixer, judge, reporter, scout } from "./crew.mjs";
import { readJson } from "./run.mjs";

const NO_LIMIT = { timeoutMs: 6 * 60 * 60 * 1000 };

function crewTools(run) {
  const prior = (name) => readJson(run.path("steps", `${name}.json`));
  const privateBreaker = () => readJson(run.path("private", "breaker.json"));
  const member = (name, description, body) => tool({
    name, description, inputSchema: { runId: "string" }, annotations: NO_LIMIT,
    execute: async () => run.step(name, (ctx) => body(ctx))
  });
  return [
    member("scout", "Map the target app and its checks.", (ctx) => scout(run, ctx)),
    member("breaker", "Inject one fault the target's tests catch.", (ctx) => breaker(run, ctx, prior("scout"))),
    member("fixer", "Have Tirion fix the failing checks and add a test.", (ctx) => fixer(run, ctx, prior("scout"), prior("breaker"))),
    member("judge", "Rebuild, replay the fault and check the fix.", (ctx) => judge(run, ctx, prior("scout"), privateBreaker(), prior("fixer"))),
    member("reporter", "Write the morning report.", (ctx) => reporter(run, ctx, prior("scout"), privateBreaker(), prior("fixer"), prior("judge")))
  ];
}

export function crewWorkflow() {
  const args = { arguments: { runId: "{{input.runId}}" } };
  return defineWorkflow({
    id: "night-shift-crew",
    name: "Night Shift crew",
    steps: [
      inputStep(),
      toolStep("scout", "scout", args),
      toolStep("breaker", "breaker", args),
      toolStep("fixer", "fixer", args),
      toolStep("judge", "judge", args),
      toolStep("reporter", "reporter", args),
      outputStep("final", { inputFrom: "nodes.reporter.content" })
    ]
  }).workflow;
}

export function createRunner(run) {
  const tools = new ToolRegistry();
  for (const t of crewTools(run)) tools.register(t);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const checkpointFile = run.path("checkpoint.json");
  const onEvent = (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeFileSync(`${checkpointFile}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    renameSync(`${checkpointFile}.tmp`, checkpointFile);
    run.log.append("workflow.checkpoint", { superstep: event.checkpoint.superstep, phase: event.checkpoint.phase, next: event.checkpoint.nextNodeIds });
  };
  return { runner: new AgentWorkflowRunner({ runtime, agents: [], onEvent }), checkpointFile };
}

export async function runCrew(run) {
  const { runner, checkpointFile } = createRunner(run);
  const workflow = crewWorkflow();
  if (existsSync(checkpointFile)) {
    const { checkpoint } = JSON.parse(readFileSync(checkpointFile, "utf8"));
    run.log.append("workflow.resumed", { fromSuperstep: checkpoint.superstep, next: checkpoint.nextNodeIds });
    return runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint });
  }
  run.log.append("workflow.started", {});
  return runner.run(workflow, { input: { runId: run.id } });
}
