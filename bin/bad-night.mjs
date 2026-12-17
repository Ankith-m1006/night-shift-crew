#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CREW_ROOT } from '../src/run.mjs';

if (process.argv.length === 3 && process.argv[2] === 'stop') {
  writeFileSync(join(CREW_ROOT, 'STOP'), `stop requested ${new Date().toISOString()}\n`);
  console.log('Stop requested; runs halt at their next checkpoint.');
} else {
  console.error('usage: bad-night stop');
  process.exitCode = 2;
}
