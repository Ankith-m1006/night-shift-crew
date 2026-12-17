// Project only call metadata into the public report, never bodies or headers.
export function caseEvidence({ outsideCalls }, redact = value => value) {
  const text = value => typeof value === 'string' ? redact(value) : null;
  const fake = outsideCalls.fake.map(c => ({
    channel: c.channel ?? 'http', host: text(c.originalHost ?? c.host),
    method: text(c.method), path: text(c.path), bodySha256: text(c.bodySha256),
  }));
  const edge = outsideCalls.edge.map(c => ({
    host: text(c.host), protocol: text(c.protocol), port: c.port ?? null,
    method: text(c.method), path: text(c.path), faultApplied: c.faultApplied === true,
    fault: text(c.fault), ruleId: text(c.ruleId), phase: text(c.phase),
    status: c.status ?? null, errorCode: text(c.errorCode),
  }));
  const hosts = [...new Set([...edge, ...fake].map(c => c.host).filter(Boolean))];
  return { hosts, fake, edge };
}
