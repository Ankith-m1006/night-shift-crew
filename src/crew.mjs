// The five crew members. Each is a plain async function of a Run; Run.step() makes each one safe
// to repeat. None of them carries knowledge of the target app: the Scout reads what the repo
// offers, and the Breaker searches for a fault the target's own checks notice.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { CommandSubagentRunner, createShellSubagentProfile } from "@future-agi/omega-core";
import { writeJsonAtomic } from "./run.mjs";
import { fixedEnv, tools } from "./tools.mjs";
import { applyPatch, diffSinceSnapshot, discoverChecks, ensureDeps, ensureSource, fixerSandbox, makeWorkspace, runChecks, snapshotRepo } from "./target.mjs";

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
export const TEST_FILE = /(?:(?:^|\/)(?:tests?|__tests__)\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/;
const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const NOT_SOURCE = /(^|\/)(node_modules|public|dist|build|\.next|scripts|docs)\/|\.d\.ts$|\.config\.[cm]?[jt]s$|^[^/]+\.config\./;

// Scan JSON with comments without interpreting punctuation inside quoted strings.
export function cleanTsconfig(text) {
  const out = [];
  let comma = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (text.startsWith("//", i)) {
      while (i + 1 < text.length && !"\r\n".includes(text[i + 1])) i++;
      out.push(" ");
    } else if (text.startsWith("/*", i)) {
      i = text.indexOf("*/", i + 2);
      if (i < 0) throw new SyntaxError("Unterminated tsconfig comment");
      i++;
      out.push(" ");
    } else if (c === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
      }
      out.push(text.slice(start, i + 1));
      comma = -1;
    } else {
      if (comma >= 0 && (c === "}" || c === "]")) out[comma] = "";
      if (!" \t\r\n".includes(c)) comma = c === "," ? out.length : -1;
      out.push(c);
    }
  }
  return out.join("");
}

// ---------------------------------------------------------------------------------------------
// Scout: map the app. Which files are source and which are tests, which checks the repo offers,
// which source files the tests reach, and how the checks do on the untouched code.
// ---------------------------------------------------------------------------------------------
export async function scout(run, { work }) {
  const { target } = run.state;
  const source = ensureSource(target);
  const deps = ensureDeps(target, source);
  const files = execFileSync(tools.git, ["ls-tree", "-r", "--name-only", target.commit], { cwd: source, env: fixedEnv(process.env), encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean);
  const show = (f) => execFileSync(tools.git, ["show", `${target.commit}:${f}`], { cwd: source, env: fixedEnv(process.env), encoding: "utf8", maxBuffer: 64 << 20 });
  const pkg = JSON.parse(show("package.json"));
  const testFiles = files.filter((f) => TEST_FILE.test(f) && SOURCE_FILE.test(f));
  const sourceFiles = files.filter((f) => SOURCE_FILE.test(f) && !TEST_FILE.test(f) && !NOT_SOURCE.test(f));

  // Path aliases from tsconfig (such as "@/*"), so imports in tests can be followed.
  let aliases = [];
  if (files.includes("tsconfig.json")) {
    try {
      const ts = JSON.parse(cleanTsconfig(show("tsconfig.json")));
      aliases = Object.entries(ts.compilerOptions?.paths ?? {}).map(([from, [to]]) => [from.replace(/\*$/, ""), (to ?? "").replace(/^\.\//, "").replace(/\*$/, "")]);
    } catch { aliases = []; }
  }
  const fileSet = new Set(files);
  const resolveImport = (fromFile, spec) => {
    let base = null;
    if (spec.startsWith(".")) base = normalize(join(dirname(fromFile), spec));
    else for (const [a, to] of aliases) if (spec.startsWith(a)) base = normalize(to + spec.slice(a.length));
    if (base === null) return null;
    for (const ext of ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx", "/index.js"]) if (fileSet.has(base + ext)) return base + ext;
    return null;
  };
  const importsOf = (f) => [...show(f).matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => resolveImport(f, m[1])).filter(Boolean);
  const reached = new Map(); // source file -> depth from a test
  let frontier = testFiles;
  for (let depth = 1; depth <= 2 && frontier.length; depth++) {
    const next = [];
    for (const f of frontier) for (const dep of importsOf(f)) {
      if (!TEST_FILE.test(dep) && sourceFiles.includes(dep) && !reached.has(dep)) { reached.set(dep, depth); next.push(dep); }
    }
    frontier = next;
  }

  const checks = discoverChecks(pkg, files);
  const app = makeWorkspace(source, target.commit, join(work, "app"), deps);
  const baseline = await runChecks(app, checks);
  const passing = checks.filter((c) => baseline.find((b) => b.id === c.id)?.exitCode === 0);
  run.log.append("scout.baseline", { checks: baseline.map((b) => ({ id: b.id, exitCode: b.exitCode, seconds: b.seconds })) });
  return {
    summary: `${sourceFiles.length} source files, ${testFiles.length} test files, ${reached.size} source files reached by tests, ${passing.length}/${checks.length} checks pass on the untouched code`,
    commit: target.commit,
    checks: passing,
    failingAtBaseline: checks.filter((c) => !passing.includes(c)).map((c) => c.id),
    testFiles,
    sourceFileCount: sourceFiles.length,
    reachedByTests: [...reached.keys()],
    sourceFiles
  };
}

// ---------------------------------------------------------------------------------------------
// Breaker: pick one small fault and inject it. Candidates are generic operator swaps found by
// scanning the source; the order is shuffled with a seed from the run id, files the tests reach
// come first, and the first fault that makes one of the target's own test checks fail is kept.
// ---------------------------------------------------------------------------------------------
const OPERATORS = [
  { id: "strict-equal-flip", re: /===/g, to: "!==" },
  { id: "strict-not-equal-flip", re: /!==/g, to: "===" },
  { id: "gte-to-gt", re: /(?<![=!<>])>=(?!=)/g, to: ">" },
  { id: "lte-to-lt", re: /(?<![=!<>])<=(?!=)/g, to: "<" },
  { id: "and-to-or", re: /&&/g, to: "||" },
  { id: "plus-one-to-minus-one", re: /\+ 1\b/g, to: "- 1" },
  { id: "return-true-to-false", re: /return true\b/g, to: "return false" }
];

function seededRandom(seedText) {
  let h = createHash("sha256").update(seedText).digest().readUInt32LE(0) || 1;
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 1_000_000) / 1_000_000; };
}
const shuffle = (list, rand) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export async function breaker(run, { work }, scoutResult) {
  const { target } = run.state;
  const source = ensureSource(target);
  const deps = ensureDeps(target, source);
  const rand = seededRandom(`breaker:${run.id}`);
  const show = (f) => execFileSync(tools.git, ["show", `${target.commit}:${f}`], { cwd: source, env: fixedEnv(process.env), encoding: "utf8", maxBuffer: 64 << 20 });

  const ordered = [...shuffle(scoutResult.reachedByTests, rand), ...shuffle(scoutResult.sourceFiles.filter((f) => !scoutResult.reachedByTests.includes(f)), rand)];
  const sites = [];
  for (const file of ordered) {
    const lines = show(file).split("\n");
    const fileSites = [];
    lines.forEach((text, i) => {
      const t = text.trim();
      if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("import ")) return;
      for (const op of OPERATORS) for (const m of text.matchAll(op.re)) fileSites.push({ file, line: i + 1, column: m.index + 1, operator: op.id, before: m[0], after: op.to });
    });
    sites.push(...shuffle(fileSites, rand));
  }

  const testChecks = scoutResult.checks.filter((c) => /test/.test(c.id));
  if (!testChecks.length) throw new Error("the target has no passing test check, so no injected fault can be observed");
  const app = makeWorkspace(source, target.commit, join(work, "app"), deps);
  snapshotRepo(app, "untouched");
  const maxTries = run.state.limits.breakerMaxTries;
  const tried = [];
  for (const site of sites.slice(0, maxTries)) {
    run.checkpointGuard("breaker search");
    const path = join(app, site.file);
    const original = readFileSync(path, "utf8");
    const lines = original.split("\n");
    const text = lines[site.line - 1];
    lines[site.line - 1] = text.slice(0, site.column - 1) + site.after + text.slice(site.column - 1 + site.before.length);
    writeFileSync(path, lines.join("\n"));
    const results = await runChecks(app, testChecks);
    const failing = results.filter((r) => r.exitCode !== 0);
    tried.push({ ...site, caught: failing.map((f) => f.id) });
    if (failing.length) {
      const patch = diffSinceSnapshot(app);
      writeFileSync(run.path("private", "breaker.patch"), patch);
      writeFileSync(path, original);
      run.log.append("breaker.injected", { candidatesTried: tried.length, caughtBy: failing.map((f) => f.id) });
      const result = {
        summary: `fault ${tried.length} of ${sites.length} candidates is caught by ${failing.map((f) => f.id).join(", ")}`,
        // The ground truth. The Fixer is never shown this; the Judge and the Reporter use it.
        injected: { file: site.file, line: site.line, operator: site.operator, before: site.before, after: site.after },
        patchFile: "breaker.patch",
        patchSha256: createHash("sha256").update(patch).digest("hex"),
        // What a person would see: the failing checks and their output, nothing about the cause.
        symptom: failing.map((f) => ({ check: f.id, command: f.command, output: stripAnsi(f.stdoutTail + "\n" + f.stderrTail).slice(-2500) })),
        candidatesTried: tried.length,
        candidatesFound: sites.length
      };
      writeJsonAtomic(run.path("private", "breaker.json"), result);
      return { symptom: result.symptom };
    }
    writeFileSync(path, original);
  }
  throw new Error(`no fault among ${tried.length} candidates was caught by the target's tests`);
}

// ---------------------------------------------------------------------------------------------
// Fixer: Tirion, headless, in a locked sandbox, on a copy of the broken app with no history.
// It sees only the failing checks. Its changes come back as a patch.
// ---------------------------------------------------------------------------------------------
export async function fixer(run, { work }, scoutResult, breakerResult) {
  const { target } = run.state;
  const cfg = run.config.tirion;
  const source = ensureSource(target);
  const deps = ensureDeps(target, source);
  const app = makeWorkspace(source, target.commit, join(work, "app"), deps);
  applyPatch(app, run.path("private", "breaker.patch"));
  snapshotRepo(app, "current code");

  const symptom = breakerResult.symptom.map((s) => `$ ${s.command}\n${s.output}`).join("\n\n");
  const prompt = [
    "Checks in this repository are failing. Here is their output:",
    "",
    symptom,
    "",
    "Find the cause in the application code and fix it. Then add a regression test that fails without your fix and passes with it.",
    "Do not delete, skip or weaken existing tests or assertions, and do not change the test configuration.",
    `Before you finish, run these checks and make sure they pass: ${scoutResult.checks.map((c) => c.command).join("; ")}.`,
    "Finish with a short note: the cause, the fix, and the test you added."
  ].join("\n");
  writeFileSync(run.path("fixer.prompt.txt"), prompt);

  run.checkpointGuard("before model run");
  const timeoutSeconds = Math.max(60, Math.min(cfg.timeoutSeconds, run.secondsLeft() - 120));
  const sandbox = fixerSandbox(app, run.path("private"), cfg.writablePaths);
  const started = Date.now();
  let r;
  try {
    r = await new CommandSubagentRunner().run({
      task: prompt, stdin: "", sandbox, parent: { agentId: "night-shift" },
      profile: createShellSubagentProfile({
        id: "fixer-tirion", name: "Fixer (Tirion)", command: tools.tirion, env: fixedEnv(),
        args: ["--prompt", prompt, "--cd", app, "--prompt-permission-mode", "fail-on-ask", "--timeout", String(timeoutSeconds), "--format", "result-json"],
        timeoutMs: (timeoutSeconds + 30) * 1000
      })
    });
  } finally {
    await sandbox.dispose?.();
  }
  let out = {};
  try { out = JSON.parse(String(r.stdout ?? "").trim().split("\n").pop()); } catch { out = {}; }
  const usd = (out.usage?.turn?.estimated_usd_micros ?? 0) / 1e6;
  run.log.append("model.run", {
    agent: "tirion", status: r.status, exitCode: r.exitCode, seconds: Math.round((Date.now() - started) / 1000),
    sessionId: out.session_id ?? null, model: out.effective_model ?? null, outcome: out.outcome?.status ?? null,
    inputTokens: out.usage?.turn?.input_tokens ?? null, outputTokens: out.usage?.turn?.output_tokens ?? null,
    estimatedUsd: usd, billing: out.usage?.pricing_status?.[0]?.billing ?? null
  });
  writeFileSync(run.path("fixer.stderr.txt"), stripAnsi(r.stderr ?? "").slice(-20000));

  const patch = diffSinceSnapshot(app);
  writeFileSync(run.path("fixer.patch"), patch);
  const changed = [...patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map((m) => m[2]);
  return {
    summary: `Tirion ${r.status} (exit ${r.exitCode}) in ${Math.round((Date.now() - started) / 1000)} s; changed ${changed.length} file(s)`,
    tirion: { status: r.status, exitCode: r.exitCode, sessionId: out.session_id ?? null, outcome: out.outcome?.status ?? null, finalText: out.final_text ?? null, estimatedUsd: usd },
    patchFile: "fixer.patch",
    patchSha256: createHash("sha256").update(patch).digest("hex"),
    changedFiles: changed,
    testFilesChanged: changed.filter((f) => TEST_FILE.test(f)),
    sourceFilesChanged: changed.filter((f) => !TEST_FILE.test(f))
  };
}

// ---------------------------------------------------------------------------------------------
// Judge: trust nothing the Fixer said. Rebuild from the pinned commit and check three things,
// then ask SonarQube for its quality gate.
//   1. broken + fix: every check that passed at baseline passes again.
//   2. untouched + the Fixer's tests: the new tests pass on correct code.
//   3. replay: untouched + the Fixer's tests + the same injected fault: the checks fail again.
// Plus: no lines were removed from tests that existed before.
// ---------------------------------------------------------------------------------------------
async function sonarGate(run) {
  const { host, projectKey } = run.config.sonar;
  if (!projectKey) return { status: "skipped", reason: "no sonar.projectKey in crew.config.json" };
  if (!process.env.SONAR_TOKEN) return { status: "skipped", reason: "SONAR_TOKEN is not set" };
  const res = await fetch(`${host}/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`, { headers: { Authorization: `Bearer ${process.env.SONAR_TOKEN}` } });
  if (!res.ok) return { status: "error", reason: `HTTP ${res.status}` };
  const body = await res.json();
  return { status: body.projectStatus?.status === "OK" ? "passed" : "failed", gate: body.projectStatus?.status ?? null, conditions: (body.projectStatus?.conditions ?? []).map((c) => ({ metric: c.metricKey, status: c.status, actual: c.actualValue, threshold: c.errorThreshold })) };
}

export async function judge(run, { work }, scoutResult, breakerResult, fixerResult) {
  const { target } = run.state;
  const source = ensureSource(target);
  const deps = ensureDeps(target, source);
  const breakerPatch = run.path("private", breakerResult.patchFile);
  const fixerPatch = run.path(fixerResult.patchFile);
  const fixerText = readFileSync(fixerPatch, "utf8");
  const checks = scoutResult.checks;
  const allPass = (rs) => rs.every((r) => r.exitCode === 0);
  const brief = (rs) => rs.map((r) => ({ id: r.id, exitCode: r.exitCode, seconds: r.seconds }));

  if (!fixerText.trim()) {
    return { summary: "FAIL: the Fixer changed nothing", verdict: "fail", reasons: ["empty fix"], sonar: { status: "skipped", reason: "nothing to judge" } };
  }

  // 1. broken + fix
  const fixed = makeWorkspace(source, target.commit, join(work, "fixed"), deps);
  applyPatch(fixed, breakerPatch);
  applyPatch(fixed, fixerPatch);
  run.checkpointGuard("judge 1");
  const fixedResults = await runChecks(fixed, checks);

  // 2. untouched + only the Fixer's test changes
  const testOnly = join(run.path("scratch"), "fixer-tests-only.patch");
  const testChunks = fixerText.split(/^(?=diff --git )/m).filter((chunk) => {
    const m = /^diff --git a\/(\S+) b\/(\S+)/.exec(chunk);
    return m && TEST_FILE.test(m[2]);
  });
  writeFileSync(testOnly, testChunks.join(""));
  const testsOnOriginal = makeWorkspace(source, target.commit, join(work, "tests-on-original"), deps);
  if (testChunks.length) applyPatch(testsOnOriginal, testOnly);
  run.checkpointGuard("judge 2");
  const originalResults = await runChecks(testsOnOriginal, checks);

  // 3. replay the same fault on top of the Fixer's tests
  const replay = makeWorkspace(source, target.commit, join(work, "replay"), deps);
  if (testChunks.length) applyPatch(replay, testOnly);
  applyPatch(replay, breakerPatch);
  run.checkpointGuard("judge 3");
  const replayResults = await runChecks(replay, checks.filter((c) => /test/.test(c.id)));

  // Tests that existed before must not lose lines.
  const removedTestLines = [];
  for (const chunk of testChunks) {
    const file = /^diff --git a\/(\S+)/.exec(chunk)[1];
    if (/^new file mode/m.test(chunk)) continue;
    for (const line of chunk.split("\n")) if (line.startsWith("-") && !line.startsWith("---") && line.slice(1).trim()) removedTestLines.push({ file, line: line.slice(1).trim().slice(0, 200) });
  }

  const sonar = await sonarGate(run);
  const reasons = [];
  if (!allPass(fixedResults)) reasons.push("checks still fail with the fix applied");
  if (!testChunks.length) reasons.push("no regression test was added");
  if (testChunks.length && !allPass(originalResults)) reasons.push("the new tests fail on the untouched code");
  if (allPass(replayResults)) reasons.push("replaying the fault is no longer caught");
  if (removedTestLines.length) reasons.push(`${removedTestLines.length} line(s) removed from existing tests`);
  if (sonar.status === "failed") reasons.push("SonarQube quality gate failed");
  const verdict = reasons.length ? "fail" : "pass";
  run.log.append("judge.verdict", { verdict, reasons, sonar: sonar.status });
  return {
    summary: `${verdict.toUpperCase()}${reasons.length ? ": " + reasons.join("; ") : ""} (SonarQube ${sonar.status})`,
    verdict, reasons,
    fixed: brief(fixedResults), testsOnOriginal: brief(originalResults), replay: brief(replayResults),
    replayCaughtBy: replayResults.filter((r) => r.exitCode !== 0).map((r) => r.id),
    removedTestLines, sonar,
    fixMatchesInjectedFile: fixerResult.sourceFilesChanged.includes(breakerResult.injected.file)
  };
}

// ---------------------------------------------------------------------------------------------
// Reporter: the morning report, written only from the step results and the run log.
// ---------------------------------------------------------------------------------------------
export async function reporter(run, _ctx, scoutResult, breakerResult, fixerResult, judgeResult) {
  const entries = run.log.entries();
  const { modelRuns, usd } = run.spend();
  const first = entries[0]?.ts, last = entries[entries.length - 1]?.ts;
  const rows = (rs) => rs.map((r) => `| ${r.id} | ${r.exitCode === 0 ? "pass" : "fail"} | ${r.seconds} s |`).join("\n");
  const md = `# Night Shift report: ${run.id}

Target: ${run.state.target.name} at \`${run.state.target.commit.slice(0, 12)}\`
Log: ${entries.length} entries, ${first} to ${last} (verify with \`node bin/night-shift.mjs verify-log ${run.id}\`)
Model runs: ${modelRuns}, estimated $${usd.toFixed(2)} (${fixerResult.tirion?.estimatedUsd !== undefined ? "subscription-billed estimate from Tirion" : "n/a"})

## Verdict: ${judgeResult.verdict.toUpperCase()}
${judgeResult.reasons.length ? judgeResult.reasons.map((r) => `- ${r}`).join("\n") : "- Every check passes with the fix, the new test passes on the original code, and replaying the fault is caught."}

## 1. Scout
${scoutResult.summary}.
Checks used: ${scoutResult.checks.map((c) => `\`${c.id}\``).join(", ")}${scoutResult.failingAtBaseline.length ? `; already failing and left out: ${scoutResult.failingAtBaseline.join(", ")}` : ""}.

## 2. Breaker
Injected \`${breakerResult.injected.operator}\` in \`${breakerResult.injected.file}:${breakerResult.injected.line}\` (\`${breakerResult.injected.before}\` to \`${breakerResult.injected.after}\`), candidate ${breakerResult.candidatesTried} of ${breakerResult.candidatesFound}.
Caught by: ${breakerResult.symptom.map((s) => s.check).join(", ")}.

## 3. Fixer (Tirion)
${fixerResult.summary}. Session \`${fixerResult.tirion.sessionId ?? "none"}\`.
Source files changed: ${fixerResult.sourceFilesChanged.map((f) => `\`${f}\``).join(", ") || "none"}${judgeResult.fixMatchesInjectedFile !== undefined ? ` (${judgeResult.fixMatchesInjectedFile ? "includes" : "does not include"} the file the fault was in)` : ""}.
Test files changed: ${fixerResult.testFilesChanged.map((f) => `\`${f}\``).join(", ") || "none"}.

> ${(fixerResult.tirion.finalText ?? "(no note)").replace(/\n/g, "\n> ")}

## 4. Judge
Broken + fix:
| check | result | time |
|---|---|---|
${rows(judgeResult.fixed ?? [])}

Original + new tests:
| check | result | time |
|---|---|---|
${rows(judgeResult.testsOnOriginal ?? [])}

Replay of the same fault: caught by ${judgeResult.replayCaughtBy?.join(", ") || "nothing"}.
Lines removed from existing tests: ${judgeResult.removedTestLines?.length ?? 0}.
SonarQube: ${judgeResult.sonar.status}${judgeResult.sonar.reason ? ` (${judgeResult.sonar.reason})` : ""}${judgeResult.sonar.gate ? `, gate ${judgeResult.sonar.gate}` : ""}.

## Files
\`private/breaker.patch\`, \`fixer.patch\`, \`fixer.prompt.txt\`, \`steps/*.json\`, \`log.jsonl\`
`;
  writeFileSync(run.path("REPORT.md"), md);
  return { summary: `report written: ${judgeResult.verdict}`, report: "REPORT.md" };
}
