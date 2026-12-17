import { createHash } from 'node:crypto';
import { compareStrings } from '../util/order.mjs';

export const SHORTENED_LABEL = 'SHORTENED TICKS: test, not a real night';
const channels = ['telegram', 'whatsapp', 'viber', 'email'];
const httpChannels = new Map([
  ['api.telegram.org', 'telegram'], ['graph.facebook.com', 'whatsapp'],
  ['chatapi.viber.com', 'viber'], ['api.resend.com', 'email'],
]);
const fixtureId = n => `97437524-98ac-4bf3-b842-${String(n).padStart(12, '0')}`;
const iso = time => new Date(time).toISOString();
const receiptTime = row => row.receivedAt ?? row.timestamp;
const key = row => `${row.recipient}/${row.type}/${row.channel}`;

function receiptChannel(receipt) {
  if (receipt.channel === 'smtp' && receipt.originalHost === 'smtp.night-shift.test') return 'email';
  return receipt.method === 'POST' && httpChannels.get(receipt.originalHost);
}

// Keep the maximum multiplicity of each timestamp, not a set: two accepted
// messages can share the same millisecond. Re-reading a cumulative log must
// not double-count either of them.
function mergeTimes(previous, current) {
  const remaining = new Map();
  for (const t of previous) remaining.set(t, (remaining.get(t) ?? 0) + 1);
  const result = [...previous];
  for (const t of current) {
    if (remaining.get(t)) remaining.set(t, remaining.get(t) - 1);
    else result.push(t);
  }
  return result.sort(compareStrings);
}

// Each enrolled client has exactly one confirmed fixture appointment and all
// four contacts. Only its 24h reminder comes due during this 6.5h scenario.
// The target's notification_log is written BEFORE the sends, so it proves no
// delivery. Never copy raw DB rows, request paths or addresses to the ledger.
export function buildLedger({ startedAt, fixture, db, receipts = [], previous = [], asOf = Date.now() }) {
  const prior = new Map(previous.map(row => [key(row), row]));
  const appointments = [...db['public.appointments'].values()];
  const result = new Map(prior);
  for (let n = 1; n <= fixture.dueRecipients; n++) {
    const appointment = appointments.find(a => a.id === fixtureId(40 + n) && a.client_id === fixtureId(30 + n)
      && a.business_id === fixtureId(2) && a.status === 'confirmed');
    if (!appointment) continue;
    const due = Math.max(startedAt, Date.parse(appointment.starts_at) - 25 * 3600_000);
    if (!Number.isFinite(due) || due > asOf) continue;
    const recipient = `client-${n}`, type = 'reminder_24h';
    // fixtureRecipientProfiles numbers the owner first, then each client.
    const digest = createHash('sha256').update(`fixture-recipient:${n + 1}`).digest('hex');
    const own = receipts.filter(r => r.fixtureRecipient === digest && Date.parse(receiptTime(r)) >= due && Date.parse(receiptTime(r)) <= asOf);
    for (const channel of channels) {
      const identity = { recipient, type, channel }, id = key(identity);
      const times = own.filter(r => receiptChannel(r) === channel).map(r => iso(receiptTime(r)));
      const deliveries = mergeTimes(prior.get(id)?.deliveries ?? [], times);
      result.set(id, { ...identity, owedAt: iso(due), deliveredAt: deliveries[0] ?? null, deliveryCount: deliveries.length, deliveries });
    }
  }
  return [...result.values()];
}

export function renderPairReport({sides, patchPath, patchStatus, shortened, startedAt, endedAt}) {
  const [original,patched] = sides.map(({ledger}) => new Map(ledger.map(row => [key(row),row])));
  const lines = [`# Salon comparison: ${patchPath} — ${patchStatus}${shortened ? ' — '+SHORTENED_LABEL : ''}`, '',
    `Started: ${iso(startedAt)}  `, `Observed through: ${iso(endedAt)}`, '',
    '| Recipient / notification / channel | Original: receipts (first UTC) | Patched: receipts (first UTC) |', '| --- | --- | --- |'];
  const cell = row => row ? `${row.deliveryCount} (${row.deliveredAt ?? 'still owed'})` : 'not observed as owed';
  for (const id of new Set([...original.keys(),...patched.keys()])) lines.push(`| ${id} | ${cell(original.get(id))} | ${cell(patched.get(id))} |`);
  return lines.join('\n') + '\n';
}

function receiptsBetween(ledger, from, until, endedAt) {
  const items = [];
  for (const row of ledger) {
    const count = row.deliveries.filter(t => Date.parse(t) >= from && Date.parse(t) < until && Date.parse(t) <= endedAt).length;
    if (count) items.push(`${key(row)} ×${count}`);
  }
  return items.join(', ') || 'none';
}

export function renderReport({ ledger, scenario, startedAt, tickMs, shortened, endedAt }) {
  const lines = ['# Salon night report', '', ...(shortened ? [SHORTENED_LABEL, ''] : []),
    `Started: ${iso(startedAt)}  `, `Observed through: ${iso(endedAt)}`, '',
    '| Recipient | Notification | Channel | Owed (UTC) | First receipt (UTC) | Delay (ms) | Deliveries | Duplicates |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: |'];
  for (const row of ledger) {
    const delay = row.deliveredAt ? Date.parse(row.deliveredAt) - Date.parse(row.owedAt) : '—';
    lines.push(`| ${row.recipient} | ${row.type} | ${row.channel} | ${row.owedAt} | ${row.deliveredAt ?? 'still owed'} | ${delay} | ${row.deliveryCount} | ${Math.max(0, row.deliveryCount - 1)} |`);
  }
  lines.push('', '## Still owed', '', ledger.filter(row => !row.deliveryCount).map(row => `- ${key(row)}`).join('\n') || 'None.',
    '', '## Outage windows', '', 'All channels are included. “After” counts receipts from the end of that window through the observation cutoff.');
  for (const window of scenario.outages) {
    const minute = tickMs / scenario.tickMinutes;
    const start = startedAt + window.startMinute * minute, end = startedAt + window.endMinute * minute;
    lines.push('', `### ${window.id} (${window.dependency}: ${window.fault})`, '', `${iso(start)} to ${iso(end)} (end exclusive)`, '',
      `- During: ${endedAt < start ? 'not observed' : receiptsBetween(ledger, start, end, endedAt)}`,
      `- After: ${endedAt < end ? 'not observed' : receiptsBetween(ledger, end, Infinity, endedAt)}`);
  }
  return lines.join('\n') + '\n';
}
