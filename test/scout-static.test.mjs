import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { staticMap } from '../src/scout/static-map.mjs';

function fixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'night-scout-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), {recursive: true});
    writeFileSync(join(dir, file), text);
  }
  return staticMap(dir);
}

test('maps calls, hosts, entries and their import reach without recording values', t => {
  const map = fixture(t, {
    'tsconfig.json': '{/* aliases */ "compilerOptions": {"paths": {"@/*": ["./src/*"],},},}',
    '.env.example': 'MAIL_TOKEN=not-for-the-map\nDEBUG=false',
    'src/app/actions.ts': '"use server";\nimport {mail} from "@/lib/email";\nexport async function send() { return mail(); }',
    'src/app/api/send/route.ts': 'import {send} from "../../actions";\nimport "@/lib/request";\nexport const POST = send;',
    'src/app/api/status/route.js': 'import "@/lib/empty";\nexport function GET() {}',
    'src/lib/email.ts': 'import mailer from "nodemailer";\nexport const mail = () => mailer.createTransport({auth: process.env.MAIL_AUTH_KEY});',
    'src/lib/request.ts': 'const token = process.env.API_TOKEN;\nfetch("https://api.example-service.test/v1/send");',
    'src/lib/empty.ts': '// import "./request"\nconst ignored = "require(\'./email\')";',
  });
  assert.deepEqual(map, {
    outsideCalls: [
      {file: 'src/lib/email.ts', line: 2, kind: 'sdk', package: 'nodemailer', env: ['MAIL_AUTH_KEY']},
      {file: 'src/lib/request.ts', line: 2, kind: 'fetch', host: 'api.example-service.test', env: ['API_TOKEN']},
      {file: 'src/lib/request.ts', line: 2, kind: 'url', host: 'api.example-service.test', env: ['API_TOKEN']},
    ],
    hosts: {external: ['api.example-service.test'], env: ['API_TOKEN', 'MAIL_AUTH_KEY', 'MAIL_TOKEN']},
    entryPoints: [
      {file: 'src/app/actions.ts', kind: 'server-action', functions: ['send']},
      {file: 'src/app/api/send/route.ts', kind: 'route', path: '/api/send', methods: ['POST']},
      {file: 'src/app/api/status/route.js', kind: 'route', path: '/api/status', methods: ['GET']},
    ],
    reach: [[0], [0, 1, 2], []].map((outsideCalls, entryPoint) => ({entryPoint, outsideCalls})),
  });
});

test('reads indented env assignments without combining separate lines', t => {
  const map = fixture(t, { '.env.example': '\n\t export\tMAIL_KEY = dummy\r\nSPLIT_TOKEN\n=ignored' });
  assert.deepEqual(map.hosts.env, ['MAIL_KEY']);
});

test('follows cycles once, stops at depth four and links scheduled paths to their handlers', t => {
  const map = fixture(t, {
    'pages/api/job.ts': "export {default} from './a';",
    'pages/api/a.ts': "import '../../lib/b'; export default () => {};",
    'lib/b.ts': "import('./c');",
    'lib/c.ts': "require('./b'); require('./d');",
    'lib/d.ts': "import './e'; fetch('http://localhost');",
    'lib/e.ts': "fetch('http://deep.invalid')",
    'worker.js': "router.post('/cron/send', run);",
    'vercel.json': '{"crons":[{"path":"/api/job","schedule":"0 1 * * *"}]}',
  });
  const reached = entry => map.reach[map.entryPoints.indexOf(entry)].outsideCalls.map(i => map.outsideCalls[i].file);
  for (const entry of map.entryPoints.filter(e => e.path === '/api/job')) assert.deepEqual(reached(entry), ['lib/d.ts', 'lib/d.ts']);
  assert.deepEqual(map.entryPoints.map(e => [e.kind, e.path]), [
    ['api', '/api/a'], ['api', '/api/job'], ['express', '/cron/send'], ['cron', '/cron/send'], ['cron', '/api/job'],
  ]);
  assert.deepEqual(map.hosts.external, ['deep.invalid']);
});
