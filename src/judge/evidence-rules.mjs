import { compareStrings } from '../util/order.mjs';
import { isDeepStrictEqual as equal } from 'node:util';

const ok = status => status >= 200 && status < 300;
const write = c => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.method);
const key = c => JSON.stringify([c.originalHost ?? c.host, c.method, c.path]);
const problem = /\b(errors?|failed|not[ _-]sent|retry|pending)\b/i;
function admits(body) {
  function inspect(v) {
    if (typeof v === 'string') return problem.test(v);
    return v && typeof v === 'object' && Object.entries(v).some(([k, x]) => (problem.test(k) && !!x) || inspect(x));
  }
  try { return !!inspect(JSON.parse(body)); } catch { return problem.test(body); }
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

// Notes are diagnostics on the returned array, not findings. Observations must
// describe isolated executions of the same flow from comparable starting state.
export function evaluate({ healthy: h, faulted: f, recovery, fault = {} }) {
  const findings = [], notes = [];
  Object.defineProperty(findings, 'notes', { value: notes });
  const add = (ruleId, severity, claim, fields) => findings.push({ ruleId, severity, claim, evidence: quotes(fields) });
  const hr = h.response.at(-1), fr = f.response.at(-1);
  const baseline = successfulFlow(h);
  const claimed = baseline && f.response.length === h.response.length && successfulFlow(f);
  const crash = f.serverLog.lines.find(x => /\b(uncaught(?:exception| exception)|unhandled(?:promiserejection|rejection| rejection| promise rejection))\b/i.test(x.line));
  if (f.serverLog.alive === false || crash) add('R1','high','The process died or logged an unhandled failure.', crash ? { 'faulted.serverLog.lines': crash } : { 'faulted.serverLog.alive': false });
  if (h.response.length && h.response.every(r => r.complete) && h.elapsedMs < f.flowTimeoutMs / 2 && (f.elapsedMs > f.flowTimeoutMs || !fr?.complete))
    add('R2','high','The flow exceeded its deadline or never returned a complete response.', { 'healthy.elapsedMs': h.elapsedMs, 'faulted.elapsedMs': f.elapsedMs, 'faulted.flowTimeoutMs': f.flowTimeoutMs, 'faulted.response': f.response });

  // Without an application contract, infer purpose only for a single distinct
  // mutating destination, reached once and corroborated by the receiving end.
  const hw = h.outsideCalls.edge.filter(write);
  const hc = hw.length === 1 && hw[0];
  const target = fault.host ?? fault.match?.host;
  const needed = hc && ok(hc.status) && (!target || hc.host === target) && h.outsideCalls.fake.some(c => key(c) === key(hc));
  const fc = needed ? f.outsideCalls.edge.filter(c => key(c) === key(hc)) : [];
  const missed = needed && !f.outsideCalls.fake.some(c => key(c) === key(hc)) && (fc.length ? fc.every(failed) : claimed && target === hc.host);
  const proof = () => ({ 'healthy.outsideCalls.edge': hc, 'healthy.outsideCalls.fake': h.outsideCalls.fake, 'faulted.outsideCalls.edge': f.outsideCalls.edge, 'faulted.outsideCalls.fake': f.outsideCalls.fake, 'faulted.response': fr });
  if (claimed && missed) add('R3','high','The flow claimed success without delivering its baseline outside write.', proof());
  else if (claimed && f.outsideCalls.edge.some(failed)) notes.push('Outside failure could not be tied to an undelivered required write.');

  const writes = o => o.dbChanges.filter(d => d.kind !== 'removed');
  const unit = d => JSON.stringify([d.table,d.kind,d.kind === 'changed' ? d.id : null]);
  const actual = groups(writes(f), unit);
  let missing = false, shared = false;
  for (const [k, rows] of groups(writes(h), unit)) {
    const n = actual.get(k)?.length ?? 0; missing ||= n < rows.length; shared ||= n > 0;
  }
  const dbProof = { 'healthy.dbChanges': h.dbChanges, 'faulted.dbChanges': f.dbChanges };
  if (claimed && ok(fr.status) && missing) add('R4','high','The successful response is missing a baseline database write.', { ...dbProof, 'faulted.response': fr });
  const pending = writes(f).some(d => d.states.some(s => /^(pending|failed)$/i.test(s)));
  const marked = writes(f).some(d => d.states.some(s => /^(sent|confirmed)$/i.test(s)) && writes(h).some(b => unit(b) === unit(d) && b.contentHash === d.contentHash));
  if (baseline && !pending && ((missing && shared) || (missed && marked))) add('R6','high','The flow left partial work or recorded completion without delivery.', { ...dbProof, ...(missed && marked ? proof() : {}) });

  for (const [name, obs] of [['faulted', f], ['recovery', recovery]]) {
    if (!obs) continue;
    const added = o => writes(o).filter(d => d.kind === 'added');
    const received = o => o.outsideCalls.fake.filter(c => write(c) && c.bodySha256);
    for (const [select, by, field] of [[added, d => JSON.stringify([d.table,d.contentHash]), 'dbChanges'], [received, c => JSON.stringify([key(c),c.bodySha256]), 'outsideCalls.fake']]) {
      const once = groups(select(h), by);
      for (const [k, rows] of groups(select(obs), by)) if (rows.length > 1 && once.get(k)?.length === 1)
        add('R5','high','A logical write that occurred once when healthy was repeated.', { [`healthy.${field}`]: once.get(k), [`${name}.${field}`]: rows });
    }
  }
  if (recovery && baseline) {
    const repeat = evaluate({ healthy: h, faulted: recovery, fault });
    const bad = recovery.response.some(r => r.status >= 400 || admits(r.body));
    if (bad || repeat.length) add('R7','medium','The restored-service run still failed or exhibited an evidenced problem.', { 'healthy.response': hr, 'recovery.response': recovery.response, 'recovery.findings': repeat });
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
  if ((!fr?.complete || f.elapsedMs > f.flowTimeoutMs) && h.elapsedMs >= f.flowTimeoutMs / 2) notes.push('Healthy timing was too close to the deadline to attribute a hang.');
  if (f.response.some(r => r.truncated)) notes.push('Truncated response cannot establish an unqualified success.');
  if (missed && !f.serverLog.captured) notes.push('Incomplete server log cannot establish silence.');
  return findings;
}
