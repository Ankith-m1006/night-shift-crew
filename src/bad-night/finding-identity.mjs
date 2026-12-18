import { compareStrings } from '../util/order.mjs';
import { deliveryExpectations } from './delivery-expectations.mjs';

const applicationRules = new Set(['maxStatus', 'recovery', 'retry', ...Object.keys(deliveryExpectations)]);
export const isApplicationFinding = ({ ruleId }) => /^R[1-9]$/.test(ruleId) || applicationRules.has(ruleId);

// Older records lack a code. Field names distinguish these branches without
// using the quoted values or the wording of their claims.
function legacyCode({ ruleId, evidence = {} }) {
  if (ruleId === 'R2' && Object.hasOwn(evidence, 'faulted.flowTimeoutMs')) return 'deadline';
  if (ruleId === 'R4') return Object.hasOwn(evidence, 'recovery.dbChanges') ? 'recovery-write' : 'faulted-write';
  if (ruleId === 'R5') return Object.keys(evidence).some(k => k.endsWith('.repeatedDestinations')) ? 'repeated-delivery' : 'repeated-write';
}

export const findingIds = attempt => (attempt.findings ?? []).map(f =>
  JSON.stringify([f.ruleId, f.kind, f.code ?? (f.kind == null ? legacyCode(f) : null)])).sort(compareStrings);
