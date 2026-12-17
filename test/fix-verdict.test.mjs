import test from 'node:test';
import assert from 'node:assert/strict';
import { verdict } from '../src/bad-night/fix.mjs';

const green = () => Object.fromEntries(Array.from('abcde', key => [key, { pass: true }]));
test('requires independent proof for every part of the Judge verdict', () => {
  assert.equal(verdict(green()), 'fixed and proven');
  for (const key of 'abcde') {
    for (const missing of [undefined, { pass: false }, { pass: 'true' }]) {
      assert.equal(verdict({ ...green(), [key]: missing }), 'not proven', key);
    }
  }
});
