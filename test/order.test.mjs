import test from 'node:test';
import assert from 'node:assert/strict';
import { compareStrings } from '../src/util/order.mjs';

test('compareStrings orders prefixes, case and surrogate pairs by UTF-16 code unit', () => {
  const ordered = ['', 'Z', 'a', 'aa', 'é', '😀', '\uE000'];
  assert.deepEqual([...ordered].reverse().sort(compareStrings), ordered);
  assert.equal(compareStrings('same', 'same'), 0);
});
