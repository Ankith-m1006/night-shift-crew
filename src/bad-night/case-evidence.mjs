// Outbound calls retain only metadata; route responses retain a bounded redacted excerpt.
export function caseEvidence({ response, outsideCalls, dbChanges = [], serverLog = {} }, redact = value => value, phaseStartedAt) {
  const startOffsetMs = c => {
    const offset = Date.parse(c.timestamp) - phaseStartedAt;
    return Number.isFinite(offset) ? offset : null;
  };
  const text = value => typeof value === 'string' ? redact(value) : null;
  const fake = outsideCalls.fake.map(c => ({
    startOffsetMs: startOffsetMs(c), channel: c.channel ?? 'http', host: text(c.originalHost ?? c.host),
    method: text(c.method), path: text(c.path), bodySha256: text(c.bodySha256),
    ...((Number.isSafeInteger(c.fixtureRecipient) || (typeof c.fixtureRecipient === 'string' && /^[0-9a-f]{64}$/.test(c.fixtureRecipient))) && { fixtureRecipient: c.fixtureRecipient }),
  }));
  const edge = outsideCalls.edge.map(c => ({
    startOffsetMs: startOffsetMs(c), host: text(c.host), protocol: text(c.protocol), port: c.port ?? null,
    method: text(c.method), path: text(c.path), faultApplied: c.faultApplied === true,
    fault: text(c.fault), ruleId: text(c.ruleId), phase: text(c.phase),
    status: c.status ?? null, errorCode: text(c.errorCode),
  }));
  const hosts = [...new Set([...edge, ...fake].map(c => c.host).filter(Boolean))];
  const clean = value => JSON.parse(JSON.stringify(value, (_, v) => typeof v === 'string' ? redact(v) : v));
  const lines = (serverLog.lines ?? []).slice(-40).map(({ stream, line }) => ({ stream, line: redact(line).slice(0, 1024) }));
  const responses = response.map(({ status, body }) => {
    const excerpt = Buffer.alloc(4096);
    const length = excerpt.write(redact(body)); // UTF-8 write never splits a code point.
    return { status, body: excerpt.toString('utf8', 0, length) };
  });
  return { response: responses, hosts, fake, edge, dbChanges: clean(dbChanges), serverLog: { alive: serverLog.alive ?? null, captured: serverLog.captured === true, lines } };
}
