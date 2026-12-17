// The target app: fetched once at the pinned commit, never modified in place. Every step works on
// its own fresh copy (a "workspace") and runs commands inside Omega's LocalSandbox with OS-level
// shell confinement required, so a command can only write inside that workspace.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";
import { CREW_ROOT, expandHome } from "./run.mjs";

import { fixedEnv, tools } from "./tools.mjs";

const git = (cwd, args, extraEnv = {}) => execFileSync(tools.git, ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20, env: fixedEnv({ ...process.env, ...extraEnv }) });

// A bare-ish source clone at .cache/target/<commit>. NIGHT_SHIFT_TARGET_MIRROR may point at a local
// clone to avoid the network; either way the commit hash is checked.
export function ensureSource(target) {
  const dir = join(CREW_ROOT, ".cache", "target", target.commit);
  if (!existsSync(join(dir, ".git"))) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(CREW_ROOT, ".cache", "target"), { recursive: true });
    const from = process.env.NIGHT_SHIFT_TARGET_MIRROR ? expandHome(process.env.NIGHT_SHIFT_TARGET_MIRROR) : target.repo;
    git(CREW_ROOT, ["clone", "--quiet", "--no-checkout", from, dir]);
    git(dir, ["checkout", "--quiet", "--detach", target.commit]);
  }
  const head = git(dir, ["rev-parse", "HEAD"]).trim();
  if (head !== target.commit) throw new Error(`target source is at ${head}, expected ${target.commit}`);
  return dir;
}

// One dependency install per commit, made with install scripts off, shared read-only by workspaces.
export function ensureDeps(target, sourceDir) {
  const dir = join(CREW_ROOT, ".cache", "deps", target.commit);
  if (!existsSync(join(dir, "node_modules", ".package-lock.json"))) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const f of ["package.json", "package-lock.json"]) writeFileSync(join(dir, f), git(sourceDir, ["show", `${target.commit}:${f}`]));
    execFileSync(tools.node, [tools.npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: dir, env: fixedEnv(process.env), stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
  }
  return join(dir, "node_modules");
}

// A fresh copy of the pinned tree. Its node_modules is a real folder of links into the shared
// install, so tools that write caches there (vitest) write inside the workspace, while the
// packages themselves stay outside it and cannot be edited by anything running in the sandbox.
export function makeWorkspace(sourceDir, commit, dest, depsDir) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  execFileSync(tools.sh, ["-c", '"$1" -C "$2" archive "$3" | "$4" -x -C "$5"', "sh", tools.git, sourceDir, commit, tools.tar, dest], { env: fixedEnv(process.env) });
  mkdirSync(join(dest, "node_modules"));
  for (const entry of readdirSync(depsDir)) symlinkSync(join(depsDir, entry), join(dest, "node_modules", basename(entry)));
  return dest;
}

// Make the workspace a git repo of its own, with the current files as one commit and no history,
// so an agent working in it sees the code as it is, not how it got that way.
export function snapshotRepo(dir, message) {
  rmSync(join(dir, ".git"), { recursive: true, force: true });
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=night-shift", "-c", "user.email=night-shift@localhost", "commit", "--quiet", "--no-gpg-sign", "-m", message]);
}

// Everything changed since that commit, new files included, as one patch.
export function diffSinceSnapshot(dir) {
  git(dir, ["add", "-A", "--intent-to-add"]);
  return git(dir, ["diff", "--binary", "HEAD"]);
}

// Workspaces live inside the crew's own repo, and `git apply` run inside a repo silently skips
// paths outside the current folder. Stopping git from looking above the workspace makes it apply
// relative to the workspace; the reverse check then proves the patch really landed.
export function applyPatch(dir, patchFile) {
  const env = { GIT_CEILING_DIRECTORIES: dirname(dir) };
  git(dir, ["apply", "--whitespace=nowarn", patchFile], env);
  try {
    git(dir, ["apply", "--reverse", "--check", patchFile], env);
  } catch {
    throw new Error(`patch ${basename(patchFile)} did not apply in ${dir}`);
  }
}

export function lockedSandbox(root, extraWritablePaths = []) {
  return new LocalSandbox({ mode: "local", root, inheritEnv: false, confineShell: "required", extraWritablePaths: extraWritablePaths.map(expandHome) });
}

// Omega 1.4.2 passes absolute forbiddenPaths (including external paths) to the
// macOS Seatbelt secret rules. These deny file data reads and writes, not all
// metadata. kernelReadableProtectedPaths would reopen reads; do not set it.
export function fixerSandbox(root, privateDir, extraWritablePaths = []) {
  if (process.platform !== "darwin") throw new Error("Fixer requires macOS private-path confinement");
  return new LocalSandbox({ mode: "local", root, inheritEnv: false, confineShell: "required",
    extraWritablePaths: extraWritablePaths.map(expandHome), antiLeak: { forbiddenPaths: [privateDir] } });
}

const runner = new CommandSubagentRunner();

// Run one shell command inside a locked sandbox. Returns status, exit code, seconds and output tails.
export async function runLocked(root, command, { timeoutMs = 300_000, env } = {}) {
  const sandbox = lockedSandbox(root);
  const started = Date.now();
  try {
    const r = await runner.run({ task: "", stdin: "", sandbox, profile: createShellSubagentProfile({ id: "check", name: "check", command: tools.sh, args: ["-c", command], timeoutMs, env: fixedEnv(env) }) });
    return { command, status: r.status, exitCode: r.exitCode, seconds: Math.round((Date.now() - started) / 1000), stdoutTail: String(r.stdout ?? "").slice(-4000), stderrTail: String(r.stderr ?? "").slice(-4000) };
  } finally {
    await sandbox.dispose?.();
  }
}

// The checks a target offers, found from its package.json scripts and config files; no knowledge
// of the target app itself is built in.
const shellQuote = (path) => `'${path.replaceAll("'", "'\\''")}'`;
const cliCommand = (cli) => `${shellQuote(tools.node)} ${shellQuote(cli)}`;

export function discoverChecks(pkg, files) {
  const checks = [];
  const scripts = pkg.scripts ?? {};
  for (const name of Object.keys(scripts)) {
    if (/^(test|test:unit|test:node|lint|typecheck|type-check)$/.test(name)) checks.push({ id: name, command: `${cliCommand(tools.npm)} run --silent ${name}` });
  }
  if (!checks.some((c) => /type/.test(c.id)) && files.includes("tsconfig.json")) checks.push({ id: "tsc", command: `${cliCommand(tools.npx)} --no-install tsc --noEmit` });
  return checks;
}

export async function runChecks(root, checks, { only } = {}) {
  const results = [];
  for (const check of checks) {
    if (only && !only.includes(check.id)) continue;
    results.push({ id: check.id, ...(await runLocked(root, check.command)) });
  }
  return results;
}
