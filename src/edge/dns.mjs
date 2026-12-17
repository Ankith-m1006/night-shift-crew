import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

export function installDns(answer) {
  function lookup(host, options = {}) {
    const requested = options?.family ?? options;
    const ipv6 = requested === 6 || requested === 'IPv6' || host === '::1';
    const address = answer(host, ipv6 ? 6 : 4);
    const record = { address, family: address.includes(':') ? 6 : 4 };
    return options?.all ? [record] : record;
  }

  dns.promises.lookup = async (host, options) => lookup(host, options);
  dns.lookup = (host, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    process.nextTick(() => {
      let result;
      try { result = lookup(host, options); } catch (err) { cb(err); return; }
      if (Array.isArray(result)) cb(null, result);
      else cb(null, result.address, result.family);
    });
  };
  for (const family of [4, 6]) {
    const method = `resolve${family}`;
    const resolve = (host, options) => {
      const address = answer(host, family);
      return [options?.ttl ? { address, ttl: 0 } : address];
    };
    dns.promises[method] = async (host, options) => resolve(host, options);
    dns[method] = (host, options, cb) => {
      if (typeof options === 'function') { cb = options; options = {}; }
      process.nextTick(() => {
        let result;
        try { result = resolve(host, options); } catch (err) { cb(err); return; }
        cb(null, result);
      });
    };
  }
  syncBuiltinESMExports();
}
