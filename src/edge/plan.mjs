import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function healthyPlan({ redirects = {}, allowHosts = ["127.0.0.1", "localhost"] } = {}) {
  return { redirects: { ...redirects }, allowHosts: [...allowHosts], rules: [] };
}

export function oneRulePlan(rule, options) {
  return { ...healthyPlan(options), rules: [rule] };
}

export function writePlan(path, plan) {
  // A sibling temp file keeps rename atomic on the plan's filesystem.
  const temp = join(dirname(path), `.night-shift-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(plan) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
