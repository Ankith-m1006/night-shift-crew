// A run's folder, state, limits and idempotent steps.
//
// Every step writes its result to steps/<name>.json only after it has finished. Run again (for
// example after a crash or a restart), a step whose result file exists is skipped and its saved
// result is returned; a step without one starts over from a clean working folder of its own.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { RunLog } from "./runlog.mjs";

export const CREW_ROOT = resolve(new URL("..", import.meta.url).pathname);
export const expandHome = (p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export function loadConfig() {
  return JSON.parse(readFileSync(join(CREW_ROOT, "crew.config.json"), "utf8"));
}

export function writeJsonAtomic(file, value) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}
export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

export class StopRequested extends Error {}
export class LimitReached extends Error {}

export class Run {
  constructor(runId, config = loadConfig(), initialState = {}) {
    this.id = runId;
    this.config = config;
    this.dir = join(CREW_ROOT, "runs", runId);
    for (const d of ["", "steps", "work", "scratch", "private"]) mkdirSync(join(this.dir, d), { recursive: true });
    this.log = new RunLog(join(this.dir, "log.jsonl"));
    const stateFile = join(this.dir, "state.json");
    if (!existsSync(stateFile)) {
      // The deadline is fixed when the run is first created, so a restart cannot extend it.
      const startedAt = new Date();
      writeJsonAtomic(stateFile, {
        ...initialState,
        runId,
        startedAt: startedAt.toISOString(),
        deadline: new Date(startedAt.getTime() + config.limits.maxMinutes * 60_000).toISOString(),
        limits: config.limits,
        target: config.target
      });
      this.log.append("run.created", { limits: config.limits, target: config.target });
    }
    this.state = readJson(stateFile);
  }

  path(...parts) { return join(this.dir, ...parts); }

  // Spend so far, from the model-run entries in this run's own log.
  spend() {
    const runs = this.log.entries().filter((e) => e.event === "model.run");
    return { modelRuns: runs.length, usd: runs.reduce((sum, e) => sum + (e.data.estimatedUsd ?? 0), 0) };
  }

  secondsLeft() { return Math.floor((Date.parse(this.state.deadline) - Date.now()) / 1000); }

  // Called before every step and inside long loops. A STOP file in the crew folder or the run
  // folder stops the run cleanly; so does the time limit or the spend limit.
  checkpointGuard(where) {
    for (const stop of [join(CREW_ROOT, "STOP"), this.path("STOP")]) {
      if (existsSync(stop)) {
        this.log.append("run.stop_file", { where, file: stop.replace(homedir(), "~") });
        throw new StopRequested(`stop file present: ${stop}`);
      }
    }
    if (this.secondsLeft() <= 0) {
      this.log.append("run.limit", { where, limit: "time", deadline: this.state.deadline });
      throw new LimitReached("time limit reached");
    }
    const { modelRuns, usd } = this.spend();
    const { maxUsd, maxModelRuns } = this.state.limits;
    if (usd >= maxUsd || modelRuns >= maxModelRuns) {
      this.log.append("run.limit", { where, limit: "spend", usd, modelRuns, maxUsd, maxModelRuns });
      throw new LimitReached(`spend limit reached (${modelRuns} model runs, $${usd.toFixed(2)})`);
    }
  }

  // Run fn once per run. Its working folder work/<name> is wiped before each attempt.
  async step(name, fn) {
    const resultFile = this.path("steps", `${name}.json`);
    if (existsSync(resultFile)) {
      this.log.append("step.reused", { step: name, reason: "finished in an earlier attempt" });
      return readJson(resultFile);
    }
    this.checkpointGuard(`before ${name}`);
    const work = this.path("work", name);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    const attempt = this.log.entries().filter((e) => e.event === "step.started" && e.data.step === name).length + 1;
    this.log.append("step.started", { step: name, attempt });
    const started = Date.now();
    try {
      const result = await fn({ work });
      writeJsonAtomic(resultFile, result);
      this.log.append("step.finished", { step: name, attempt, seconds: Math.round((Date.now() - started) / 1000), summary: result.summary ?? null });
      return result;
    } catch (error) {
      this.log.append("step.failed", { step: name, attempt, seconds: Math.round((Date.now() - started) / 1000), error: String(error.message ?? error).slice(0, 500) });
      throw error;
    }
  }
}
