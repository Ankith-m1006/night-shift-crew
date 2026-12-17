const options = new Map([
  ['max-minutes', 'maxMinutes'], ['max-usd', 'maxUsd'], ['max-model-runs', 'maxModelRuns'],
  ['confirm-runs', 'confirmRuns'], ['flow-timeout-ms', 'flowTimeoutMs'],
  ['faults', 'faultKinds'], ['fault-kinds', 'faultKinds'],
]);
const faults = new Set(['timeout', 'http500', 'refused', 'bad_json', 'rate_limit', 'slow', 'empty_body', 'reset']);

export function parseLimits(defaults, args) {
  const limits = { ...defaults };
  for (const arg of args) {
    const match = /^--([a-z-]+)=(.+)$/.exec(arg);
    const key = match && options.get(match[1]);
    if (!key) throw new Error('expected a known --limit=value option');
    const raw = match[2];
    if (key === 'faultKinds') {
      const kinds = raw.split(',');
      if (!kinds.every(kind => faults.has(kind))) throw new Error('unknown fault kind');
      limits[key] = [...new Set(kinds)];
    } else {
      const value = Number(raw);
      const fractional = key === 'maxUsd' || key === 'maxMinutes';
      if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(value) || (!fractional && !Number.isSafeInteger(value)) ||
          ((key === 'confirmRuns' || key === 'flowTimeoutMs') && value < 1)) throw new Error(`invalid --${match[1]}`);
      limits[key] = value;
    }
  }
  return limits;
}
