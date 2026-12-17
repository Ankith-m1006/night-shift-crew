import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixerSandbox } from "../src/target.mjs";
import { fixedEnv, tools } from "../src/tools.mjs";

test("Fixer children can read workspace files but not the private Breaker record", async (t) => {
  const run = mkdtempSync(join(tmpdir(), "crew-isolation-"));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const root = join(run, "work", "fixer", "app"), privateDir = join(run, "private");
  mkdirSync(root, { recursive: true });
  mkdirSync(privateDir);
  const probe = join(privateDir, "probe"), canary = randomUUID();
  writeFileSync(probe, canary);
  writeFileSync(join(root, "normal"), "visible");
  if (process.platform !== "darwin") {
    assert.throws(() => fixerSandbox(root, privateDir), /requires macOS/);
    return;
  }
  const sandbox = fixerSandbox(root, privateDir);
  t.after(() => sandbox.dispose?.());
  const shell = (script) => sandbox.run({ command: tools.sh, args: ["-c", script], env: fixedEnv({ PROBE: probe }) });
  const normal = await shell("cat normal");
  assert.equal(normal.exitCode, 0, normal.stderr);
  assert.equal(normal.stdout, "visible");
  await assert.rejects(sandbox.readFile(probe));
  // Supply the path at runtime: a command-string filter is not proof of kernel confinement.
  for (const command of ['cat "$PROBE"', `node -e 'process.stdout.write(require("fs").readFileSync(process.env.PROBE))'`, 'cp "$PROBE" ./x']) {
    writeFileSync(join(root, "probe.sh"), command);
    const result = await shell("/bin/sh ./probe.sh");
    assert.ok(result.exitCode > 0, command);
    assert.match(result.stderr, /operation not permitted|permission denied|EPERM|EACCES/i);
    assert.ok(!(result.stdout + result.stderr).includes(canary));
  }
  assert.equal(existsSync(join(root, "x")), false);
});
