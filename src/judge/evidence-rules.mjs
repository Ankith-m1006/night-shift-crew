import { changes, hashObservation } from './observe.mjs';
import { compareStrings } from '../util/order.mjs';
import { isDeepStrictEqual as equal } from 'node:util';

export const ruleExpectations = Object.freeze({
  R1: 'The process should stay alive and handle failures without crashing.',
  R2: 'It should finish within its time budget.',
  R3: 'It should not report success when a required delivery failed.',
  R4: 'It should report success only after all required data has been saved.',
  R5: 'Repeating a request must not repeat work that already succeeded; a retry should only redo what failed.',
  R6: 'Incomplete work should be rolled back or recorded as pending, not marked complete.',
  R7: 'Work still owed should be done once the service is back.',
  R8: 'Responses should not expose internal error details or sensitive values.',
  R9: 'A failed delivery should leave a visible indication of the failure.'
});

const ok = status => status >= 200 && status < 300;
const write = c => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.method);
const key = c => JSON.stringify([c.originalHost ?? c.host, c.method, c.path]);
const problem = /\b(errors?|failures?|failed|not[ _-]sent|retry|pending)\b/i;
function admits(body, pattern = problem) {
  function inspect(v) {
    if (typeof v === 'string') return pattern.test(v);
    return v && typeof v === 'object' && Object.entries(v).some(([k, x]) => (pattern.test(k.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ')) && (Array.isArray(x) ? x.length > 0 : !!x)) || inspect(x));
  }
  try { return !!inspect(JSON.parse(body)); } catch { return pattern.test(body); }
}
// A failure word or HTTP error alone says nothing about *which* work failed.
function admitsPartialDelivery(r) {
  if (!r.complete || r.truncated || !(r.status >= 400 && r.status < 600)) return false;
  const named = value => typeof value === 'string' && /\S/.test(value) && !/^(?:none|null|unknown|false|true|failed|error|pending|retry|\d+)$/i.test(value.trim());
  const count = value => Number.isSafeInteger(value) && value > 0;
  const namedEntry = value => named(value) || ['channel', 'host', 'recipient', 'delivery'].some(k => named(value?.[k]));
  const detailedText = value => /(?:^|\s)[1-9]\d* (?:deliver(?:y|ies)|channels?|recipients?|sends?) failed\b/i.test(value) ||
    named(value.match(/\bfailed (?:deliveries|channels|recipients|sends?):\s*([a-z][\w.-]*)/i)?.[1]);
  function inspect(value) {
    if (typeof value === 'string') return detailedText(value);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, detail]) => {
      const field = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
      if (/^failed(delivery|channel|recipient|send)$/.test(field) && namedEntry(detail)) return true;
      if (/^failed(?:deliver(?:y|ies)|channels?|recipients?|sends?)?count$/.test(field) && count(detail)) return true;
      if (/^failed(?:deliveries|channels|recipients|sends)?$/.test(field) &&
          (count(detail) || (Array.isArray(detail) && detail.some(namedEntry)))) return true;
      return inspect(detail);
    });
  }
  try { return inspect(JSON.parse(r.body)); } catch { return detailedText(r.body); }
}
function success(r, redirects = false) {
  return r?.complete && !r.truncated && !admits(r.body) && (ok(r.status) || (redirects && [301,302,303,307,308].includes(r.status) && /\/(success|complete|confirmation)\/?(?:[?#].*)?$/i.test(r.headers.location ?? '')));
}
export const successfulFlow = o => o.response.length > 0 && o.response.every(r => success(r, true));
const failed = c => Boolean(c.errorCode || c.status >= 400 || (c.faultApplied && ['bad_json','empty_body','timeout','reset','refused'].includes(c.fault)));
const groups = (rows, by) => {
  const result = new Map();
  for (const row of rows) { const k = by(row); if (!result.has(k)) result.set(k, []); result.get(k).push(row); }
  return result;
};
const quotes = fields => Object.fromEntries(Object.entries(fields).map(([path, value]) => [path, JSON.stringify(value)]));

// Check each line once: repeated opening parentheses must not restart the
// search for the file's line and column suffix.
function stackFrame(body) {
  for (const line of body.split(/[\r\n\u2028\u2029]/)) {
    const frame = line.trimStart();
    if (!frame.startsWith('at ')) continue;
    const open = frame.indexOf('(', 4);
    if (open < 0) continue;
    const location = /:\d+:\d+\)/.exec(frame.slice(open + 2));
    if (location) return line.slice(0, line.length - frame.length + open + 2 + location.index + location[0].length);
  }
}

const writes = o => o.dbChanges.filter(d => d.kind !== 'removed');
const unit = d => JSON.stringify([d.table,d.kind,d.kind === 'changed' ? d.id : null]);
const outstanding = (expected, done, by) => {
  const completed = groups(done, by);
  return [...groups(expected, by)].flatMap(([k, rows]) => rows.slice(completed.get(k)?.length ?? 0));
};

// Recovery starts from faulted state. Fold both deltas by row identity so an
// insert followed by an update counts as one insert, not two completed writes.
function netWrites(faulted, recovery) {
  if (faulted.dbBefore && recovery.dbAfter) return writes({ dbChanges: changes(faulted.dbBefore, recovery.dbAfter) });
  const rows = new Map();
  for (const d of [...faulted.dbChanges, ...recovery.dbChanges]) {
    const id = JSON.stringify([d.table, d.id]);
    const previous = rows.get(id)?.kind;
    if (previous === 'added' && d.kind === 'removed') rows.delete(id);
    else rows.set(id, { ...d, kind: previous === 'added' ? 'added' : previous === 'removed' && d.kind === 'added' ? 'changed' : d.kind });
  }
  return [...rows.values()].filter(d => d.kind !== 'removed');
}

// Count accepted sends at each destination, not attempts or payload hashes:
// retries can regenerate message IDs, timestamps and signatures.
const smtp = c => c.channel === 'smtp' || c.recipientCount != null;
export const sends = o => o.outsideCalls.fake.filter(c => smtp(c) || write(c));
const destination = c => JSON.stringify([smtp(c) ? 'smtp' : 'http', c.originalHost ?? c.host, c.method, c.path, c.fixtureRecipient]);

// Reserve ordinary healthy destinations first. A fallback needs a *surplus*
// receipt for the same fixture entity (when exactly one message was owed to
// them) or an identical payload: another baseline delivery cannot pay two
// debts. Prefer exact identities even for
// direct sends, then allow regenerated timestamps/IDs at the same destination.
function owedDeliveries(expected, receipts, failedHosts) {
  let owed = expected.slice(), available = receipts.slice();
  const payload = c => c.bodySize !== 0 && c.bodySha256;
  const take = by => {
    const pool = groups(available, by), used = new Set();
    owed = owed.filter(c => {
      const match = pool.get(by(c))?.pop();
      if (!match) return true;
      used.add(match); return false;
    });
    available = available.filter(c => !used.has(c));
  };
  take(c => JSON.stringify([destination(c), payload(c)]));
  take(destination);
  const recipients = groups(expected, c => c.fixtureRecipient);
  const fallbackKey = c => {
    const id = c.fixtureRecipient;
    if (id && recipients.get(id)?.length === 1) return `recipient:${id}`;
    // SMTP hashes exclude the envelope. Without an identified recipient they
    // cannot prove that another channel delivered to the intended user.
    if (payload(c) && (!smtp(c) || id)) return JSON.stringify([id, payload(c)]);
  };
  const fallback = groups(available, fallbackKey);
  return owed.filter(c => {
    const k = fallbackKey(c);
    return !k || !failedHosts.has(c.originalHost ?? c.host) || !fallback.get(k)?.pop();
  });
}

// Healthy and faulted runs start from comparable state. Only recovery reuses
// the faulted database. Notes are diagnostics on the array, not findings.
export function evaluate({ healthy: h, faulted: f, recovery, noRepeatDeliveries = false, fault = {} }) {
  const findings = [], notes = [];
  Object.defineProperty(findings, 'notes', { value: notes });
  const add = (ruleId, severity, claim, fields, code) => findings.push({ ruleId, ...(code && { code }), severity, claim, evidence: quotes(fields) });
  const hr = h.response.at(-1), fr = f.response.at(-1);
  const baseline = successfulFlow(h);
  const claimed = baseline && f.response.length === h.response.length && successfulFlow(f);
  const crash = f.serverLog.lines.find(x => /\b(uncaught(?:exception| exception)|unhandled(?:promiserejection|rejection| rejection| promise rejection))\b/i.test(x.line));
  if (f.serverLog.alive === false || crash) add('R1','high','The process died or logged an unhandled failure.', crash ? { 'faulted.serverLog.lines': crash } : { 'faulted.serverLog.alive': false });
  if (h.response.length && h.response.every(r => r.complete) && h.elapsedMs < f.flowTimeoutMs / 2 && f.elapsedMs > f.flowTimeoutMs)
    add('R2','high','The flow exceeded its deadline.', { 'healthy.elapsedMs': h.elapsedMs, 'faulted.elapsedMs': f.elapsedMs, 'faulted.flowTimeoutMs': f.flowTimeoutMs, 'faulted.response': f.response }, 'deadline');

  const target = fault.host ?? fault.match?.host;
  const failedCalls = f.outsideCalls.edge.filter(failed);
  const failedHosts = new Set(failedCalls.map(c => c.host));
  if (target) failedHosts.add(target);
  const healthyCalls = groups(h.outsideCalls.edge.filter(c => (ok(c.status) && write(c)) ||
    (['tcp:', 'tls:'].includes(c.protocol) && !c.errorCode && c.phase === 'finished')), key);
  const owed = owedDeliveries(sends(h), sends(f), failedHosts);
  const unfulfilled = owed.filter(c => {
    const host = c.originalHost ?? c.host;
    if ((target && host !== target) || !healthyCalls.has(key(c))) return false;
    const attempts = f.outsideCalls.edge.filter(e => key(e) === key(c));
    return attempts.some(failed) || (claimed && target === host && attempts.length < healthyCalls.get(key(c)).length);
  });
  const missed = unfulfilled.length > 0;
  const proof = () => ({ 'healthy.outsideCalls.edge': h.outsideCalls.edge, 'healthy.outsideCalls.fake': h.outsideCalls.fake, 'faulted.outsideCalls.edge': f.outsideCalls.edge, 'faulted.outsideCalls.fake': f.outsideCalls.fake, 'faulted.response': fr });
  if (claimed && missed) add('R3','high','The flow claimed success without delivering its baseline outside write.', proof());
  else if (claimed && f.outsideCalls.edge.some(failed)) notes.push('Outside failure could not be tied to an undelivered required write.');

  const actual = groups(writes(f), unit);
  let missing = false, shared = false;
  for (const [k, rows] of groups(writes(h), unit)) {
    const n = actual.get(k)?.length ?? 0; missing ||= n < rows.length; shared ||= n > 0;
  }
  const dbProof = { 'healthy.dbChanges': h.dbChanges, 'faulted.dbChanges': f.dbChanges };
  if (claimed && ok(fr.status) && missing) add('R4','high','The successful response is missing a baseline database write.', { ...dbProof, 'faulted.response': fr }, 'faulted-write');
  const pending = writes(f).some(d => d.states.some(s => /^(pending|failed)$/i.test(s)));
  const admitted = f.response.some(admitsPartialDelivery);
  const marked = writes(f).filter(d => d.states.some(s => /^(sent|confirmed)$/i.test(s)));
  // Without a destination on the row, count completed records against
  // accepted sends; a successful sibling alone cannot prove a false claim.
  const byHost = c => hashObservation(c.originalHost ?? c.host ?? null);
  const hostClaims = groups(marked.filter(d => d.deliveryHostHash), d => d.deliveryHostHash);
  const accepted = groups(sends(f), byHost);
  const baselineClaims = marked.filter(d => writes(h).some(b => unit(b) === unit(d) && b.contentHash === d.contentHash));
  const falseCompletion = owed.length && (baselineClaims.length > sends(f).length || owed.some(c => {
    const host = byHost(c);
    return (hostClaims.get(host)?.length ?? 0) > (accepted.get(host)?.length ?? 0);
  }));
  // Even a detailed 2xx is not a failure acknowledgement for R6. Keep the
  // broader body-based success heuristic for the other rules.
  const silentLoss = !admitted && owed.length && f.response.length === h.response.length && ok(fr?.status) &&
    f.response.every(r => (r.complete && !r.truncated && ok(r.status)) || success(r, true));
  if (baseline && (falseCompletion || silentLoss || (!pending && !admitted && missing && shared))) add('R6','high','The flow left partial work or recorded completion without delivery.', { ...dbProof, ...(falseCompletion || silentLoss ? proof() : {}) });

  for (const [name, obs] of [['faulted', f], ['recovery', recovery]]) {
    if (!obs) continue;
    const added = o => writes(o).filter(d => d.kind === 'added');
    const received = o => o.outsideCalls.fake.filter(c => write(c) && c.bodySha256);
    for (const [select, by, field] of [[added, d => JSON.stringify([d.table,d.contentHash]), 'dbChanges'], [received, c => JSON.stringify([key(c),c.bodySha256]), 'outsideCalls.fake']]) {
      const once = groups(select(h), by);
      for (const [k, rows] of groups(select(obs), by)) if (rows.length > 1 && once.get(k)?.length === 1)
        add('R5','high','A logical write that occurred once when healthy was repeated.', { [`healthy.${field}`]: once.get(k), [`${name}.${field}`]: rows }, 'repeated-write');
    }
  }
  // A healthy two-request baseline may itself send twice. Compare accepted
  // receipts across the retry boundary, not counts against that baseline.
  if (noRepeatDeliveries) {
    const delivered = new Set();
    for (const [name, obs] of [['faulted', f], ['recovery', recovery]]) {
      if (!obs) continue;
      const receipts = obs.outsideCalls.fake;
      let start = 0;
      for (const end of [...obs.receiptOffsets, receipts.length]) {
        const current = receipts.slice(start, end).filter(c => smtp(c) || write(c)).map(destination);
        const repeated = current.filter(dest => delivered.has(dest));
        if (repeated.length) add('R5','high','The retry repeated a previously delivered notification.', { [`${name}.repeatedDestinations`]: repeated }, 'repeated-delivery');
        for (const dest of current) delivered.add(dest);
        start = end;
      }
    }
  }
  if (recovery && baseline) {
    const dbDone = netWrites(f, recovery);
    const notPending = d => !d.states.some(s => /^(pending|failed)$/i.test(s));
    const missingRows = outstanding(writes(h), dbDone, unit).length > 0 ||
      outstanding(writes(h).filter(notPending), dbDone.filter(notPending), unit).length > 0;
    const owedSends = owedDeliveries(sends(h), [...sends(f), ...sends(recovery)], failedHosts);
    const responseProof = { 'recovery.response': recovery.response };
    const rowProof = { ...dbProof, 'recovery.dbChanges': recovery.dbChanges };
    if (missingRows && recovery.response.length === h.response.length && successfulFlow(recovery) && ok(recovery.response.at(-1).status))
      add('R4','high','Recovery claimed success with a baseline database write still outstanding.', { ...rowProof, ...responseProof }, 'recovery-write');
    const pending = recovery.response.some(r => r.complete && !r.truncated && admits(r.body, /\b(pending|retry)\b/i));
    if (!pending && (missingRows || owedSends.length)) add('R7','medium','Baseline work was still outstanding after recovery.', {
      ...responseProof, ...(missingRows ? rowProof : {}), ...(owedSends.length ? {
        'healthy.outsideCalls.fake': h.outsideCalls.fake, 'faulted.outsideCalls.fake': f.outsideCalls.fake, 'recovery.outsideCalls.fake': recovery.outsideCalls.fake,
      } : {}),
    });
  }
  const patterns = [/(?:\/(?:Users|home|srv|var\/www|opt|app)\/|[A-Z]:\\Users\\)[^\s"<>]+/i, /\b(?:AKIA[A-Z0-9]{16}|ghp_[A-Za-z0-9]{36}|sk_live_[A-Za-z0-9]{16,})\b/];
  f.response.forEach((r,i) => {
    const body = r.body.slice(0, 64 * 1024); // Also bound observations supplied directly to evaluate.
    const literal = [...(fault.dummySecrets ?? []), fault.upstreamBody].find(s => typeof s === 'string' && s && body.includes(s));
    const match = literal ?? stackFrame(body) ?? patterns.map(p => body.match(p)?.[0]).find(Boolean);
    if (match) add('R8','medium','The response exposed internal error detail or a supplied sensitive value.', { [`faulted.response[${i}].body (excerpt)`]: match });
  });
  const view = o => o.response.map(({ status, headers, body }) => ({ status, headers, body }));
  const dbView = o => o.dbChanges.map(d => JSON.stringify([unit(d),d.contentHash])).sort(compareStrings);
  if (claimed && missed && equal(view(h),view(f)) && equal(dbView(h),dbView(f)) && f.serverLog.captured && !f.serverLog.lines.some(x => /error|fail|reject|refus|timeout|timed out|invalid|reset|exception|warn|\b[45]\d\d\b/i.test(x.line)))
    add('R9','low','An undelivered write left no visible response, database, or log indication.', { ...proof(), ...dbProof, 'healthy.response': h.response, 'faulted.serverLog': f.serverLog });
  if (!baseline) notes.push('Healthy flow did not establish an unambiguous successful outcome.');
  if (f.elapsedMs > f.flowTimeoutMs && h.elapsedMs >= f.flowTimeoutMs / 2) notes.push('Healthy timing was too close to the deadline to attribute a hang.');
  if (f.response.some(r => r.truncated)) notes.push('Truncated response cannot establish an unqualified success.');
  if (missed && !f.serverLog.captured) notes.push('Incomplete server log cannot establish silence.');
  return findings;
}
