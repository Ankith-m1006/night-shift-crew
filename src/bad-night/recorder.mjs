import http from 'node:http';
import { basename, dirname } from 'node:path';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';

const upstream = '127.0.0.1:3130';
const sensitive = /password|secret|token|authorization|cookie|api[-_]?key/i;
const dummy = /nsdummy-[\w-]+/i;
const clean = (key, value) => sensitive.test(key) || (typeof value === 'string' && dummy.test(value)) ? '[removed]' : value;

export function recordedStep({ method, path, headers, body }) {
  const url = new URL(path, `http://${upstream}`);
  const type = (headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const form = type === 'application/x-www-form-urlencoded';
  if (!url.pathname.startsWith('/api/') && !form) return null;
  if (dummy.test(decodeURIComponent(url.pathname))) return null;
  const params = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (!dummy.test(k)) params.append(k, clean(k, v));
  const step = { method, path: url.pathname + (params.size ? `?${params}` : ''), headers: {}, auth: headers.cookie || headers.authorization ? 'owner' : 'none' };
  if (body.length) {
    if (type === 'application/json') {
      step.json = JSON.parse(body, (k, v) => dummy.test(k) ? undefined : clean(k, v));
    } else if (form) {
      step.form = Object.fromEntries([...new URLSearchParams(body)].filter(([k]) => !dummy.test(k)).map(([k, v]) => [k, clean(k, v)]));
    } else return null;
  }
  return step;
}

export function startRecorder(out) {
  const flow = { id: basename(out, '.json'), description: 'Recorded local session', steps: [] };
  mkdirSync(dirname(out), { recursive: true });
  const save = () => JSON.stringify(flow, null, 2) + '\n';
  writeFileSync(out, save(), { flag: 'wx', mode: 0o600 });
  const server = http.createServer(async (req, res) => {
    const origin = 'http://127.0.0.1:3131';
    if (req.headers.host !== '127.0.0.1:3131' || (req.headers.origin && req.headers.origin !== origin) || req.headers['sec-fetch-site'] === 'cross-site' || !/^\/(?!\/)/.test(req.url)) {
      res.writeHead(403).end(); return;
    }
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const step = recordedStep({ method: req.method, path: req.url, headers: req.headers, body: body.toString() });
      if (step) {
        flow.steps.push(step);
        const tmp = `${out}.${process.pid}.tmp`;
        writeFileSync(tmp, save(), { flag: 'wx', mode: 0o600 }); renameSync(tmp, out);
      }
      const headers = { ...req.headers, host: upstream };
      if (headers.origin) headers.origin = `http://${upstream}`;
      const proxy = http.request({ hostname: '127.0.0.1', port: 3130, path: req.url, method: req.method, headers }, reply => {
        res.writeHead(reply.statusCode, reply.headers); reply.on('error', () => res.destroy()); reply.pipe(res);
      });
      proxy.on('error', () => res.writeHead(502).end()); proxy.end(body);
    } catch { res.writeHead(400).end(); }
  });
  return server.listen(3131, '127.0.0.1');
}
