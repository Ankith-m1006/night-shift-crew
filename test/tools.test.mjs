import { test } from "node:test";
import assert from "node:assert/strict";
import { accessSync, constants, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { fixedEnv, tools } from "../src/tools.mjs";

test("resolved tools are absolute, usable regular files", () => {
  for (const name of ["node", "git", "sh", "tar", "npm", "npx", "tirion"]) {
    const path = tools[name];
    assert.ok(isAbsolute(path) && statSync(path).isFile(), name);
    accessSync(path, ["npm", "npx"].includes(name) ? constants.R_OK : constants.X_OK);
  }
});

test("child PATH cannot be overridden by a supplied environment", () => {
  assert.deepEqual(fixedEnv({ PATH: ".", CI: "1" }), { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, CI: "1" });
});
