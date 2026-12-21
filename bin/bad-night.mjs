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
} else if (['replay', 'rejudge'].includes(process.argv[2]) && /^--fix-run=.+$/.test(process.argv[3]) &&
    (process.argv.length === 4 || (process.argv.length === 5 && /^--from=.+$/.test(process.argv[4])))) {
  try {
    const { replayCommand, rejudgeCommand } = await import('../src/bad-night/fix.mjs');
    const command = process.argv[2] === 'rejudge' ? rejudgeCommand : replayCommand;
    const result = await command(process.argv[3].slice(10), process.argv[4]?.slice(7));
    console.log(result.verdict);
    if (result.verdict !== 'fixed and proven') process.exitCode = 1;
  } catch { console.error(`${process.argv[2]} failed: check the source fix run, evidence path and pinned target.`); process.exitCode = 1; }
} else if ((process.argv.length === 5 || (process.argv.length === 6 && /^--base-patch=.+$/.test(process.argv[5]))) && process.argv[2] === 'fix' && /^--case=[a-z0-9][a-z0-9-]*$/.test(process.argv[3]) && process.argv[4].startsWith('--from=')) {
  try {
    const { fixCommand } = await import('../src/bad-night/fix.mjs');
    const result = await fixCommand(process.argv[3].slice(7), process.argv[4].slice(7), process.argv[5]?.slice(13));
    console.log(result.verdict);
    if (result.verdict !== 'fixed and proven') process.exitCode = 1;
  } catch { console.error('Fix run failed: check the case ID, evidence path and pinned target.'); process.exitCode = 1; }
} else if (process.argv.length === 4 && process.argv[2] === 'morning') {
  try {
    const { morningCommand } = await import('../src/bad-night/morning.mjs');
    console.log(morningCommand(process.argv[3]));
  } catch (error) {
    console.error(`Morning report failed: ${error.message}`);
    process.exitCode = 1;
  }
} else if (process.argv[2] === 'salon') {
  try {
    const { salonCommand } = await import('../src/bad-night/salon.mjs');
    await salonCommand(process.argv.slice(3));
  } catch (error) {
    console.error(error.constructor.name === 'StopRequested' ? 'Salon stopped.' : 'Salon failed; check the scenario, run state and local Pronto harness.');
    process.exitCode = 1;
  }
} else if (process.argv[2] === 'cases') {
  try {
    const { casesCommand } = await import('../src/bad-night/cases.mjs');
    await casesCommand(process.argv.slice(3));
  } catch (error) {
    console.error(['LimitReached', 'StopRequested'].includes(error.constructor.name) ? 'Case run stopped by guard.' : 'Case run failed; check case files and run log.');
    process.exitCode = 1;
  }
} else {
  console.error('usage: bad-night stop | salon --scenario=<file> [--pair --patch-status="<text>"] [--patch=<fix.patch>] [--tick-seconds=N] [run-id] | record --out=flows/<target>/<name>.json | cases [run-id] --dir=cases/pronto [--only=<id>] [--patch=<fix.patch>] [--max-minutes=<n>] | fix --case=<id> --from=<case-evidence.json> [--base-patch=<fix.patch>] | replay --fix-run=<runs/fix-id> [--from=<case-evidence.json>] | rejudge --fix-run=<runs/fix-id> [--from=<case-evidence.json>]');
  process.exitCode = 2;
}
