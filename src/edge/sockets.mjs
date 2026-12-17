import net from 'node:net';
import tls from 'node:tls';
import { errorMonitor } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

// The HTTP transport already evaluated its rule. Recognize only the exact
// numeric loopback peer it approved, not a general exemption for nested calls.
export const httpPeer = Symbol('HTTP loopback peer');

export function installSockets(begin) {
  const dial = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    // Core's net factories pass an already normalized [options, callback].
    if (Array.isArray(args[0])) args = args[0];
    const [first, second] = args;
    const cb = typeof args.at(-1) === 'function' ? args.at(-1) : undefined;
    const options = typeof first === 'object' && first !== null ? { ...first }
      : typeof first === 'string' && !/^\d+$/.test(first) ? { path: first }
      : { port: first, host: typeof second === 'string' ? second : undefined };
    const host = String(options.host ?? 'localhost').toLowerCase(), port = Number(options.port);
    if (!options.path && (host === '::1' || (net.isIPv4(host) && host.startsWith('127.'))) &&
        options[httpPeer] === `${host}:${port}`) return dial.call(this, options, cb);

    const d = begin(host, port, this instanceof tls.TLSSocket ? 'tls:' : 'tcp:', options.path != null);
    const connect = () => dial.call(this, { ...options, host: d.ip, port: d.port, path: undefined, lookup: undefined }, cb);
    const onConnect = () => d.finish({ errorCode: null });
    const onError = err => d.finish({ errorCode: err.code || err.name });
    this.once('connect', onConnect);
    this.once(errorMonitor, onError);
    let timer;
    this.once('close', () => {
      clearTimeout(timer);
      this.removeListener('connect', onConnect);
      this.removeListener(errorMonitor, onError);
      d.finish({ errorCode: 'ECONNRESET' });
    });
    if (!d.fault) return connect();
    // Buffer early writes like a connecting native Socket, but allocate no
    // transport until allowed. close cancels even a still-pending slow dial.
    this.connecting = true;
    if (d.fault === 'timeout') {
      d.finish({ errorCode: 'ETIMEDOUT' });
      timer = setInterval(() => {}, 2 ** 30);
    } else if (d.fault === 'slow') {
      timer = setTimeout(() => {
        if (this.destroyed) return;
        this.connecting = false;
        try { connect(); } catch (err) { this.destroy(err); }
      }, d.delayMs);
    } else {
      const code = d.fault === 'reset' ? 'ECONNRESET' : 'ECONNREFUSED';
      process.nextTick(() => this.destroy(Object.assign(new Error(`connect ${code}`), { code })));
    }
    return this;
  };

  // Keep native factory overloads, option handling and TLS handshakes. All
  // three create their Socket and route new dials through the guard above;
  // tls.connect({socket}) merely upgrades an already established stream.
  const nativeNet = net.connect, nativeTls = tls.connect;
  net.connect = net.createConnection = (...args) => nativeNet(...args);
  tls.connect = (...args) => nativeTls(...args);
  syncBuiltinESMExports();
}
