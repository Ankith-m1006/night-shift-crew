import assert from 'node:assert/strict';
import test from 'node:test';
import { redactAssignments } from '../src/bad-night/case-fixer.mjs';

test('redacts assignment values without changing keys, separators or unrelated text', () => {
  const input = `"X.Api_Key-id" : 'two words', token=abc&other=ok; cookie=, password="unclosed tail`;
  assert.equal(redactAssignments(input), `"X.Api_Key-id" : "[removed]", token="[removed]"&other=ok; cookie=, password="[removed]" tail`);
});

test('scans long near-miss keys in under 200 ms', () => {
  const prefix = 'secret'.repeat(20_000) + ' ';
  const input = prefix + 'authorization: abc';
  const start = performance.now();
  const result = redactAssignments(input);
  const elapsed = performance.now() - start;
  assert.equal(result, prefix + 'authorization: "[removed]"');
  assert.ok(elapsed < 200, `redaction took ${elapsed} ms`);
});
