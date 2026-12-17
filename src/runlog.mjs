// Append-only run log. One JSON object per line, each with a real wall-clock timestamp and a
// SHA-256 hash chained to the line before it, so any later edit, deletion or reordering of a line
// breaks the chain and `night-shift verify-log` reports where.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const GENESIS = "0".repeat(64);
const hashOf = (prev, body) => createHash("sha256").update(prev + "\n" + body).digest("hex");

function readLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

export class RunLog {
  constructor(file) {
    this.file = file;
    const lines = readLines(file);
    const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    this.seq = last ? last.seq : 0;
    this.prev = last ? last.hash : GENESIS;
  }

  append(event, data = {}) {
    const entry = { seq: this.seq + 1, ts: new Date().toISOString(), event, data };
    const body = JSON.stringify(entry);
    const hash = hashOf(this.prev, body);
    // One write call per line, opened in append mode: earlier lines are never rewritten.
    appendFileSync(this.file, JSON.stringify({ ...entry, prev: this.prev, hash }) + "\n", { flag: "a" });
    this.seq = entry.seq;
    this.prev = hash;
    return entry;
  }

  entries() {
    return readLines(this.file).map((line) => JSON.parse(line));
  }
}

// Recomputes the chain. Returns { ok, count, problems[] }.
export function verifyLog(file) {
  const problems = [];
  let prev = GENESIS;
  let lastTs = "";
  const lines = readLines(file);
  lines.forEach((line, i) => {
    let row;
    try { row = JSON.parse(line); } catch { problems.push(`line ${i + 1}: not JSON`); return; }
    const { prev: rowPrev, hash, ...entry } = row;
    const body = JSON.stringify({ seq: entry.seq, ts: entry.ts, event: entry.event, data: entry.data });
    if (entry.seq !== i + 1) problems.push(`line ${i + 1}: seq ${entry.seq}, expected ${i + 1}`);
    if (rowPrev !== prev) problems.push(`line ${i + 1}: prev hash does not match line ${i}`);
    if (hashOf(prev, body) !== hash) problems.push(`line ${i + 1}: hash does not match its content`);
    if (entry.ts < lastTs) problems.push(`line ${i + 1}: timestamp goes backwards`);
    lastTs = entry.ts;
    prev = hash;
  });
  return { ok: problems.length === 0, count: lines.length, problems };
}
