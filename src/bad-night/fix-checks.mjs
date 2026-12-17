import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_FILE } from '../crew.mjs';
import { LimitReached, StopRequested } from '../run.mjs';
import { applyPatch, discoverChecks, makeWorkspace, runChecks, runLocked, snapshotRepo } from '../target.mjs';
import { fixedEnv, tools } from '../tools.mjs';

const fail = reason => ({ pass: false, reason });
const blocked = reason => ({ a: fail(reason), b: fail(reason), c: fail(reason) });
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const reporter = fileURLToPath(new URL('./node-proof-reporter.mjs', import.meta.url));
const git = (cwd, ...args) => execFileSync(tools.git, ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd, encoding: 'utf8', env: fixedEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20
});
const protectedPath = /(?:^|\/)(?:\.[^/]+|node_modules|__snapshots__|scripts|package(?:-lock)?\.json|(?:tsconfig|jsconfig)[^/]*\.json|[^/]*\.config\.[^/]+)(?:\/|$)/i;
const testName = /\.(?:spec|test)\.[cm]?[jt]sx?$/;

// Inspect Git's actual staged changes (including deletions, type changes and both ends of
// renames). Never infer filenames by splitting untrusted diff headers on whitespace.
function inspectChanges(app, baseline) {
  const fields = git(app, 'diff', '--cached', '--raw', '--no-renames', '-z', baseline).split('\0');
  const added = [];
  let productChange = false;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i + 1], [, mode,,, status] = fields[i].split(' ');
    if (!/^[\w@()[\]. /+-]+$/.test(file) || protectedPath.test(file) ||
        !['100644', '100755', '000000'].includes(mode)) return { error: 'patch changes protected check infrastructure or an unsupported path' };
    if (!TEST_FILE.test(file)) { productChange = true; continue; }
    if (status !== 'A') return { error: 'patch changes an existing test or test fixture' };
    added.push(file);
  }
  if (!productChange) return { error: 'patch contains no non-test change' };
  return { added };
}

function prepare(app, patch, testPatch, basePatch) {
  snapshotRepo(app, 'original');
  let baseline = 'HEAD';
  if (basePatch) {
    git(app, 'apply', '--index', '--whitespace=nowarn', resolve(basePatch));
    const base = inspectChanges(app, 'HEAD');
    if (base.error) return base;
    baseline = git(app, 'write-tree').trim();
    git(app, 'reset', '--hard', 'HEAD');
  }
  git(app, 'apply', '--index', '--whitespace=nowarn', patch);
  const { added, error } = inspectChanges(app, baseline);
  if (error) return { error };
  if (added.length) writeFileSync(testPatch, git(app, '--literal-pathspecs', 'diff', '--cached', '--binary', '--no-renames', baseline, '--', ...added));
  rmSync(join(app, '.git'), { recursive: true });
  return { tests: added.filter(file => testName.test(file)) };
}

function reportText(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 8 << 20) throw Error('invalid report');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

// Run only a specific new file. Require a runner-owned assertion result (not a nonzero
// suite exit due to an unresolved import, a CLI error, a timeout, or a skipped test).
async function targeted(app, file, scripts, run, timeoutMs) {
  const body = readFileSync(join(app, file), 'utf8');
  const node = /['"]node:test['"]/.test(body) && scripts.some(s => /^node --test\b/.test(s));
  const vitest = /['"]vitest['"]/.test(body) && scripts.some(s => /^vitest run\b/.test(s));
  if (node === vitest) return { passed: false, failures: [], names: [] };
  const report = join(app, `.proof-${randomUUID()}`);
  const argv = node ? [tools.node, '--test', `--test-reporter=${reporter}`, `--test-reporter-destination=${report}`, `./${file}`]
    : [tools.node, join(app, 'node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', `--outputFile=${report}`, `./${file}`];
  const { status, exitCode } = await run(app, argv.map(quote).join(' '), { timeoutMs });
  const rows = [];
  if ((exitCode === 0 && status === 'succeeded') || (exitCode === 1 && status === 'failed')) {
    const actual = realpathSync(join(app, file));
    const same = f => typeof f === 'string' && resolve(app, f) === actual;
    const text = reportText(report);
    if (node) {
      for (const row of text.trim().split('\n').filter(Boolean).map(s => JSON.parse(s))) {
        if (same(row.file)) rows.push({ ...row, id: JSON.stringify([row.name, row.line]) });
      }
    } else {
      const suites = JSON.parse(text).testResults;
      if (suites.length === 1 && same(suites[0].name)) {
        for (const row of suites[0].assertionResults) rows.push({ id: row.fullName, status: row.status,
          assertion: row.failureMessages?.some(msg => /(?:^|\n)(?:AssertionError|AssertionError \[ERR_ASSERTION\])\b/.test(msg)) });
      }
    }
  }
  const names = rows.filter(r => r.status === 'passed').map(r => r.id);
  return { passed: exitCode === 0 && rows.length > 0 && rows.every(r => r.status === 'passed'), names,
    failures: exitCode === 1 ? rows.filter(r => r.status === 'failed' && r.assertion).map(r => r.id) : [] };
}

const defaultRunners = () => ({ runChecks, runLocked });

export async function checkProof({ ctx, source, deps, patchFile, basePatch }, runners = defaultRunners()) {
  const root = realpathSync(mkdtempSync(ctx.path('work', 'judge-')));
  const fresh = name => makeWorkspace(source, ctx.state.target.commit, join(root, name), deps);
  const patch = resolve(patchFile), testPatch = join(root, 'new-tests.patch');
  try {
    ctx.checkpointGuard('judge a');
    const aRoot = fresh('a');
    const pkg = JSON.parse(readFileSync(join(aRoot, 'package.json'), 'utf8'));
    const checks = discoverChecks(pkg, readdirSync(aRoot));
    const scripts = checks.filter(c => /^(test|test:)/.test(c.id)).map(c => pkg.scripts[c.id]);
    const { tests, error } = prepare(aRoot, patch, testPatch, basePatch);
    if (error) return blocked(error);
    const results = [];
    for (const check of checks) {
      ctx.checkpointGuard(`judge a: ${check.id}`);
      const [r] = await runners.runChecks(aRoot, [check]);
      results.push({ id: check.id, status: r.status, exitCode: r.exitCode });
    }
    const pass = results.length > 0 && results.every(r => r.status === 'succeeded' && r.exitCode === 0);
    const a = { pass, reason: pass ? 'all discovered checks passed' : 'missing or failing discovered checks', checks: results };
    if (!tests.length) return { a, b: fail('no new regression test file'), c: fail('no new regression test file') };
    const observe = async (phase, p) => {
      ctx.checkpointGuard(`judge ${phase}`);
      const app = fresh(phase);
      if (phase === 'b' && basePatch) applyPatch(app, resolve(basePatch));
      applyPatch(app, p);
      const rows = [];
      for (const file of tests) {
        ctx.checkpointGuard(`judge ${phase}: test`);
        try { rows.push(await targeted(app, file, scripts, runners.runLocked, Math.max(1, ctx.secondsLeft() * 1000))); }
        catch { rows.push({ passed: false, failures: [], names: [] }); }
      }
      return rows;
    };
    const red = await observe('b', testPatch), green = await observe('c', patch);
    const bPass = red.every(r => r.failures.length > 0);
    const cPass = green.every((g, i) => g.passed && red[i].failures.every(id => g.names.includes(id)));
    return { a, b: { pass: bPass, reason: bPass ? 'new assertions failed on original' : 'no verified failing assertion in one or more new test files', tests, failedAssertions: red.map(r => r.failures.length) },
      c: { pass: cPass, reason: cPass ? 'new tests passed on fixed code' : 'missing or nonpassing new tests on fixed code', tests, passedAssertions: green.map(r => r.names.length) } };
  } catch (err) {
    if (err instanceof StopRequested || err instanceof LimitReached) throw err;
    return blocked('could not prepare or execute judge workspaces');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
