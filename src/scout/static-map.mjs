import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { compareStrings } from '../util/order.mjs';
import { cleanTsconfig } from './tsconfig.mjs';
import { scanModule } from './scan-module.mjs';
import { entryPointsOf } from './entry-points.mjs';

const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const skipDirs = new Set(['node_modules', 'dist', 'build', 'coverage', 'test', 'tests', '__tests__', '__mocks__']);
const serviceName = /(?:URL|URI|HOST|KEY|TOKEN|SECRET|PASSWORD|DSN|ENDPOINT)(?:_|$)/i;
const sorted = values => [...new Set(values)].sort(compareStrings);

function inventory(root, dir = '', files = []) {
  for (const item of readdirSync(join(root, dir), {withFileTypes: true})) {
    const file = join(dir, item.name);
    if (item.isDirectory() && !item.name.startsWith('.') && !skipDirs.has(item.name)) inventory(root, file, files);
    else if (item.isFile()) files.push(file);
  }
  return files;
}

function importResolver(files, options) {
  const aliases = Object.entries(options.paths ?? {}).sort(([a], [b]) => b.split('*')[0].length - a.split('*')[0].length);
  const probe = base => {
    for (const stem of [base, base.replace(/\.(?:js|jsx|mjs|cjs)$/, '')]) {
      for (const suffix of ['', ...extensions, ...extensions.map(ext => '/index' + ext)]) {
        const file = normalize(stem + suffix);
        if (files.has(file)) return file;
      }
    }
  };
  return (from, spec) => {
    if (spec.startsWith('.')) return probe(join(dirname(from), spec));
    for (const [pattern, targets] of aliases) {
      const [prefix, suffix] = pattern.split('*');
      if (suffix === undefined ? spec !== prefix : !spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
      const middle = spec.slice(prefix.length, spec.length - (suffix?.length ?? 0));
      for (const target of targets) {
        const found = probe(join(options.baseUrl ?? '.', target.replace('*', () => middle)));
        if (found) return found;
      }
    }
    if (options.baseUrl) return probe(join(options.baseUrl, spec));
  };
}

// Reach is module-level potential reach, not a function-level call graph. Indexes
// refer to the entryPoints and outsideCalls arrays in this same report.
export function staticMap(root) {
  const files = inventory(root).sort(compareStrings);
  const read = file => readFileSync(join(root, file), 'utf8');
  const options = files.includes('tsconfig.json') ? JSON.parse(cleanTsconfig(read('tsconfig.json'))).compilerOptions ?? {} : {};
  const outsideCalls = [], entryPoints = [], env = new Set(), hosts = new Set(), modules = new Map();
  for (const file of files) {
    if (!extensions.some(ext => file.endsWith(ext)) || /\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
    const { tokens, imports, calls, env: names } = scanModule(file, read(file));
    const indices = [];
    for (const call of calls) {
      indices.push(outsideCalls.length);
      outsideCalls.push(call);
      if (call.kind === 'url' && call.host && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i.test(call.host)) hosts.add(call.host);
    }
    for (const name of names) if (serviceName.test(name)) env.add(name);
    modules.set(file, {imports, indices});
    entryPoints.push(...entryPointsOf(file, tokens));
  }
  if (existsSync(join(root, '.env.example'))) {
    for (const match of read('.env.example').matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=/gm)) {
      if (serviceName.test(match[1])) env.add(match[1]);
    }
  }
  const scheduledTargets = new Map();
  for (const file of files) {
    if (file === 'vercel.json') {
      for (const job of JSON.parse(read(file)).crons ?? []) {
        if (typeof job.path !== 'string') continue;
        const target = entryPoints.find(e => e.kind !== 'cron' && e.path === job.path);
        const entry = {file, kind: 'cron', path: job.path, schedule: job.schedule};
        entryPoints.push(entry);
        if (target) scheduledTargets.set(entry, target.file);
      }
    } else if (/(?:^|\/)(?:crontab|cron\.(?:json|ya?ml|config\.[cm]?[jt]s))$/i.test(file)) {
      entryPoints.push({file, kind: 'cron'});
    }
  }
  const resolve = importResolver(modules, options);
  for (const [file, mod] of modules) mod.deps = sorted(mod.imports.map(spec => resolve(file, spec)).filter(Boolean));
  const reach = entryPoints.map((entry, entryPoint) => {
    const seen = new Set(), indices = [];
    let frontier = [scheduledTargets.get(entry) ?? entry.file];
    for (let depth = 0; depth <= 4 && frontier.length; depth++) {
      const next = [];
      for (const file of frontier) {
        if (seen.has(file) || !modules.has(file)) continue;
        seen.add(file);
        const mod = modules.get(file);
        indices.push(...mod.indices);
        next.push(...mod.deps);
      }
      frontier = next;
    }
    return {entryPoint, outsideCalls: indices.sort((a, b) => a - b)};
  });
  return {outsideCalls, hosts: {external: sorted(hosts), env: sorted(env)}, entryPoints, reach};
}
