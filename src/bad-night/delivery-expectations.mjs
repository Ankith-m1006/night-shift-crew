import { compareStrings } from '../util/order.mjs';
import { sends } from '../judge/evidence-rules.mjs';

export const deliveryExpectations = {
  otherDestinationsDuringFault: 'During the fault, every healthy destination outside the faulted dependency must still receive a delivery for the same recipient, host, method and path.',
  everyRecipientDuringFault: 'During the fault, every recipient reached when healthy must receive at least one delivery on a working channel.'
};

export function deliveryFindings({ expect, dependency }, healthy, faulted) {
  const findings = [];
  const host = c => c.originalHost ?? c.host;
  const working = c => host(c) !== dependency;
  const destination = c => [host(c), c.method ?? null, c.path ?? null, c.fixtureRecipient ?? null];
  const recipient = c => c.fixtureRecipient ?? null;
  // Compare sets, not counts: an additional send is allowed, but cannot
  // replace a missing destination. Unknown identities cannot prove a match.
  function compare(ruleId, field, baseline, actual, project) {
    const list = rows => [...new Set(rows.map(c => JSON.stringify(project(c))))].sort(compareStrings).map(s => JSON.parse(s));
    const expected = list(baseline), delivered = list(actual);
    const known = new Set(actual.filter(c => recipient(c) !== null).map(c => JSON.stringify(project(c))));
    if (expected.some(item => !known.has(JSON.stringify(item)))) findings.push({ ruleId, evidence: {
      [`healthy.${field}`]: JSON.stringify(expected), [`faulted.${field}`]: JSON.stringify(delivered)
    } });
  }
  if (expect.otherDestinationsDuringFault) compare('otherDestinationsDuringFault', 'destinations', sends(healthy).filter(working), sends(faulted).filter(working), destination);
  if (expect.everyRecipientDuringFault) compare('everyRecipientDuringFault', 'recipients', sends(healthy), sends(faulted).filter(working), recipient);
  return findings;
}
