#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CREW_ROOT } from '../src/run.mjs';

if (process.argv.length === 3 && process.argv[2] === 'stop') {
  writeFileSync(join(CREW_ROOT, 'STOP'), `stop requested ${new Date().toISOString()}\n`);
  console.log('Stop requested; runs halt at their next checkpoint.');
} else if (process.argv.length === 4 && process.argv[2] === 'record' && /^--out=.+\.json$/.test(process.argv[3])) {
  try {
    const { startRecorder } = await import('../src/bad-night/recorder.mjs');
    const server = startRecorder(process.argv[3].slice(6));
    server.once('listening', () => console.log('Recording at http://127.0.0.1:3131; press Ctrl-C to stop.'));
    server.once('error', () => { console.error('Recorder could not listen.'); process.exitCode = 1; });
  } catch { console.error('Cannot create recording; choose a new output file.'); process.exitCode = 1; }
} else {
  console.error('usage: bad-night stop | record --out=flows/<target>/<name>.json');
  process.exitCode = 2;
}
