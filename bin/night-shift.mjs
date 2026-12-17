#!/usr/bin/env node
// night-shift run [<run-id>]      start a run, or resume it if <run-id> already has a checkpoint
// night-shift verify-log <run-id> check that a run's log is intact
// night-shift stop [<run-id>]     ask a run (or every run) to stop at its next step boundary
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREW_ROOT, LimitReached, Run, StopRequested } from "../src/run.mjs";
import { verifyLog } from "../src/runlog.mjs";
import { runCrew } from "../src/workflow.mjs";

const [command, arg] = process.argv.slice(2);
const newRunId = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");

if (command === "run") {
  const run = new Run(arg ?? newRunId());
  console.log(`run ${run.id}: ${run.dir}`);
  process.on("SIGINT", () => { run.log.append("run.interrupted", { signal: "SIGINT" }); process.exit(130); });
  try {
    const result = await runCrew(run);
    const failed = result.status !== "completed" && result.status !== "succeeded";
    run.log.append(failed ? "run.failed" : "run.finished", { status: result.status, ...(result.error ? { error: String(result.error.message ?? result.error).slice(0, 500) } : {}) });
    for (const s of result.steps ?? []) console.log(`  ${s.nodeId}: ${s.status}`);
    console.log(failed ? `run ${result.status}` : `report: ${join(run.dir, "REPORT.md")}`);
    process.exit(failed ? 1 : 0);
  } catch (error) {
    const kind = error instanceof StopRequested ? "stopped" : error instanceof LimitReached ? "limit" : "error";
    run.log.append("run.halted", { kind, message: String(error.message ?? error).slice(0, 500) });
    console.error(`run ${kind}: ${error.message ?? error}`);
    process.exit(kind === "error" ? 1 : 0);
  }
} else if (command === "verify-log" && arg) {
  const file = join(CREW_ROOT, "runs", arg, "log.jsonl");
  if (!existsSync(file)) { console.error(`no log at ${file}`); process.exit(2); }
  const { ok, count, problems } = verifyLog(file);
  console.log(ok ? `log intact: ${count} entries` : `log BROKEN:\n${problems.join("\n")}`);
  process.exit(ok ? 0 : 1);
} else if (command === "stop") {
  const file = arg ? join(CREW_ROOT, "runs", arg, "STOP") : join(CREW_ROOT, "STOP");
  writeFileSync(file, `stop requested ${new Date().toISOString()}\n`);
  console.log(`wrote ${file}; the run stops before its next step`);
} else {
  console.log("usage: night-shift run [run-id] | verify-log <run-id> | stop [run-id]");
  process.exit(2);
}
