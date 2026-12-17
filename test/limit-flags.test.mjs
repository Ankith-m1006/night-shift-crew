import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLimits } from '../src/limit-flags.mjs';
import { loadConfig } from '../src/run.mjs';

const defaults = loadConfig().limits;
test('limit overrides are per-run and preserve unrelated limits', () => {
  assert.deepEqual(parseLimits(defaults, []), defaults);
  assert.deepEqual(parseLimits(defaults, ['--max-minutes=450', '--max-usd=0.25', '--max-model-runs=0', '--confirm-runs=1', '--flow-timeout-ms=400', '--faults=http500,slow']), {
    ...defaults, maxMinutes: 450, maxUsd: 0.25, maxModelRuns: 0, confirmRuns: 1, flowTimeoutMs: 400, faultKinds: ['http500', 'slow']
  });
  assert.equal(defaults.maxMinutes, 45);
});
test('invalid limit flags cannot silently disable a guard', () => {
  for (const arg of ['--max-usd=', '--max-minutes=Infinity', '--max-model-runs=-1', '--confirm-runs=0', '--confirm-runs=1.5', '--faults=unknown', '--other=2']) assert.throws(() => parseLimits(defaults, [arg]));
});
