import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLedger, renderReport } from '../src/bad-night/salon-ledger.mjs';

const startedAt = Date.UTC(2026, 4, 1), minute = 60_000;
const iso = minutes => new Date(startedAt + minutes * minute).toISOString();
const fixture = { dueRecipients: 3, dueMinutes: [45, 120, 240] };
const id = n => `97437524-98ac-4bf3-b842-${String(n).padStart(12, '0')}`;
const appointment = (n, due) => ({ status: 'confirmed', starts_at: iso(25 * 60 + due),
  business_id: id(2), client_id: id(30 + n), id: id(40 + n) });
const db = {
  'public.appointments': new Map(fixture.dueMinutes.map((due, i) => [JSON.stringify([id(41 + i)]), appointment(i + 1, due)])),
  'public.notification_log': new Map([['claimed', { business_id: id(2), ref_id: id(41), type: 'reminder_24h', channel: 'email' }]]),
};
const receipt = (n, host, minutes, fields = {}) => ({ fixtureRecipient: createHash('sha256').update(`fixture-recipient:${1 + n}`).digest('hex'),
  originalHost: host, timestamp: iso(minutes), method: 'POST', path: '/hidden-path', ...fields });
const build = (minutes, receipts, previous) => buildLedger({ startedAt, fixture, db, asOf: startedAt + minute * minutes, receipts, previous });
const telegram = 'api.telegram.org';

test('ledger derives eligibility from confirmed appointment times; only matching client receipts prove delivery', () => {
  assert.deepEqual(build(44, []), []);
  const receipts = [receipt(0, telegram, 46), receipt(2, telegram, 46), receipt(1, telegram, 44), receipt(1, telegram, 48),
    receipt(1, telegram, 46, { method: 'GET' }), receipt(1, telegram, 46), receipt(1, 'unknown.test', 47)];
  const rows = build(47, receipts);
  assert.equal(rows.length, 4);
  assert.ok(rows.every(row => row.recipient === 'client-1' && row.type === 'reminder_24h' && row.owedAt === iso(45)));
  assert.deepEqual(rows.find(row => row.channel === 'telegram'), { recipient: 'client-1', type: 'reminder_24h', channel: 'telegram',
    owedAt: iso(45), deliveredAt: iso(46), deliveryCount: 1, deliveries: [iso(46)] });
  assert.ok(rows.filter(row => row.channel !== 'telegram').every(row => row.deliveredAt === null && row.deliveryCount === 0));
  assert.doesNotMatch(JSON.stringify(rows), /hidden-path|97437524|fixtureRecipient/);
  assert.equal(build(120, receipts).length, 8);
  assert.equal(build(240, receipts).length, 12);
});

test('cumulative evidence is idempotent on resume, retaining duplicate and SMTP receipts', () => {
  const first = receipt(1, telegram, 44, {receivedAt: iso(45)}), retry = receipt(1, telegram, 121);
  const mail = receipt(2, 'smtp.night-shift.test', 120, { channel: 'smtp', method: undefined });
  const rows = build(120, [first, first, mail]);
  const repeated = build(121, [first, first, retry, mail], JSON.parse(JSON.stringify(rows)));
  assert.deepEqual(repeated, build(121, [first, first, retry, mail], repeated));
  assert.deepEqual(repeated.find(row => row.recipient === 'client-1' && row.channel === 'telegram').deliveries, [iso(45), iso(45), iso(121)]);
  assert.equal(repeated.find(row => row.recipient === 'client-2' && row.channel === 'email').deliveryCount, 1);
  assert.deepEqual(build(121, [retry], rows), repeated);
});

test('report labels shortened ticks and partitions during/after by scaled half-open receipt times', () => {
  const scenario = { tickMinutes: 15, outages: [{ id: 'telegram-window', dependency: telegram, fault: 'http500', startMinute: 90, endMinute: 120 }] };
  const ledger = build(61, [receipt(1, telegram, 45), receipt(1, telegram, 60), receipt(1, 'graph.facebook.com', 61)]);
  const options = { scenario, ledger, startedAt, endedAt: startedAt + 61 * minute, tickMs: 7.5 * minute };
  const report = renderReport({ ...options, shortened: true });
  assert.match(report, /SHORTENED TICKS: test, not a real night/);
  assert.match(report, /- During: client-1\/reminder_24h\/telegram ×1\n/);
  assert.match(report, /- After: client-1\/reminder_24h\/telegram ×1, client-1\/reminder_24h\/whatsapp ×1/);
  assert.match(report, /\| 0 \| 2 \| 1 \|/);
  assert.match(report, /## Still owed\n\n- client-1\/reminder_24h\/viber/);
  assert.doesNotMatch(renderReport({ ...options, shortened: false }), /SHORTENED TICKS/);
});
