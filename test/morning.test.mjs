import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyRunLog, renderMorning } from '../src/bad-night/morning.mjs';
import { createHash } from 'node:crypto';
const hash = (p, body) => createHash('sha256').update(p + '\n' + body).digest('hex');
function make(seq, prev, event, data) { const entry = { seq, ts: `2026-01-01T00:00:0${seq}Z`, event, data }; return { ...entry, prev, hash: hash(prev, JSON.stringify(entry)) }; }
test('morning report checks chain and derives values from files', () => {
  const first = make(1, '0'.repeat(64), 'tick.started', {}), second = make(2, first.hash, 'tick.finished', {});
  second.data.changed = true;
  assert.equal(verifyRunLog(JSON.stringify(first) + '\n' + JSON.stringify(second)).ok, false);
  const report = renderMorning({ id: 'stub', state: { startedAt: '2026-01-01T00:00:00Z', salon: { patchStatus: 'NOT PROVEN (rejudge-abc)', tickMs: 60000, scenario: { durationMinutes: 60, tickMinutes: 15, outages: [{ id: 'one', startMinute: 0, endMinute: 15 }] } } }, logText: '', ledgers: { original: [{ recipient: 'client-1', deliveryCount: 0 }], patched: [{ recipient: 'client-1', channel: 'email', deliveryCount: 1 }] } });
  assert.match(report, /1 delivered \/ 1 owed/); assert.match(report, /not recorded/); assert.match(report, /NOT PROVEN \(rejudge-abc\)/);
});
