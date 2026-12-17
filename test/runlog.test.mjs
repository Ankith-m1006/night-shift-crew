import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunLog, verifyLog } from "../src/runlog.mjs";

const fresh = () => join(mkdtempSync(join(tmpdir(), "ns-log-")), "log.jsonl");

test("a log written only by append verifies", () => {
  const file = fresh();
  const log = new RunLog(file);
  log.append("a", { n: 1 });
  log.append("b", { n: 2 });
  new RunLog(file).append("c", {}); // reopening continues the chain
  assert.deepEqual(verifyLog(file), { ok: true, count: 3, problems: [] });
});

test("editing, deleting or reordering a line is detected", () => {
  const file = fresh();
  const log = new RunLog(file);
  for (const e of ["a", "b", "c"]) log.append(e, { e });
  const lines = readFileSync(file, "utf8").trim().split("\n");

  writeFileSync(file, [lines[0], lines[1].replace('"e":"b"', '"e":"x"'), lines[2]].join("\n") + "\n");
  assert.equal(verifyLog(file).ok, false, "edited content");

  writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
  assert.equal(verifyLog(file).ok, false, "deleted line");

  writeFileSync(file, [lines[1], lines[0], lines[2]].join("\n") + "\n");
  assert.equal(verifyLog(file).ok, false, "reordered lines");
});
