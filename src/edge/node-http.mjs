import { httpPeer } from './sockets.mjs';
import http from 'node:http';
import https from 'node:https';
import { Duplex } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { urlToHttpOptions } from 'node:url';
import { errorMonitor } from 'node:events';

const replies = {
  http500: [500, '{"error":"unavailable"}'], bad_json: [200, '{'],
  empty_body: [200, ''], rate_limit: [429, '{"error":"rate limited"}'],
};

export function syntheticReply(fault) {
  if (!Object.hasOwn(replies, fault)) return null;
  const [status, body] = replies[fault];
  const headers = { 'content-type': 'application/json' };
  if (status === 429) headers['retry-after'] = '1';
  return { status, body, headers };
}

// A memory-only socket lets Node supply the real ClientRequest, IncomingMessage,
// header handling, buffering and AbortSignal semantics even for injected faults.
function fakeAgent(fault, timeout) {
  const agent = new http.Agent();
  agent.addRequest = req => {
    if (req.destroyed) { req.onSocket(null); return; }
    let timer;
    // Like a real outstanding socket, keep the loop alive for an unref'ed
    // AbortSignal.timeout() even in a CLI with no other active handles.
    const pending = fault === 'timeout' ? setInterval(() => {}, 2 ** 30) : null;
    const socket = new Duplex({
      read() {}, write(_data, _encoding, done) { done(); },
      destroy(err, done) { clearTimeout(timer); clearInterval(pending); done(err); },
    });
    socket.setTimeout = (ms, cb) => {
      clearTimeout(timer);
      if (cb) socket.once('timeout', cb);
      if (ms) timer = setTimeout(() => socket.emit('timeout'), ms);
      return socket;
    };
    socket.setNoDelay = socket.setKeepAlive = () => socket;
    req.once('close', () => socket.destroy());
    // addRequest bypasses the native Agent's socket timeout setup. Use the
    // ClientRequest API so the event is advisory: only the app may abort it.
    if (fault === 'timeout' && timeout) req.setTimeout(timeout);
    req.onSocket(socket);
    if (fault === 'timeout') return;
    const reply = syntheticReply(fault);
    if (!reply) {
      const code = fault === 'reset' ? 'ECONNRESET' : 'ECONNREFUSED';
      process.nextTick(() => req.destroy(Object.assign(new Error(code), { code })));
      return;
    }
    req.once('finish', () => {
      if (req.destroyed) return;
      const { status, body } = reply;
      const fields = Object.entries(reply.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      const headers = `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${fields}` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`;
      socket.push(headers + (req.method === 'HEAD' ? '' : body));
      socket.push(null);
    });
  };
  return agent;
}

function delayedAgent(transport, ms) {
  const agent = new transport.Agent();
  const add = agent.addRequest.bind(agent);
  agent.addRequest = (req, options) => {
    if (req.destroyed) { req.onSocket(null); return; }
    // Gate socket allocation, not the response event: aborts during the delay
    // must not reach the upstream or leave a buffered response behind.
    const destroy = req.destroy;
    const timer = setTimeout(() => {
      req.destroy = destroy;
      add(req, options);
    }, ms);
    req.destroy = function (err) {
      clearTimeout(timer);
      req.destroy = destroy;
      destroy.call(req, err);
      req.onSocket(null);
      return req;
    };
  };
  return agent;
}

function requestUrl(opts, protocol) {
  if (opts.protocol && opts.protocol !== protocol) throw new TypeError('Unexpected request protocol');
  const hostname = opts.hostname || opts.host || 'localhost';
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  const url = new URL(`${protocol}//${host}${opts.port != null && opts.port !== '' ? ':' + opts.port : ''}`);
  const path = String(opts.path || '/');
  const q = path.indexOf('?');
  url.pathname = q < 0 ? path : path.slice(0, q);
  url.search = q < 0 ? '' : path.slice(q);
  return url;
}

function headersForRedirect(headers, originalHost) {
  const clean = Object.create(null);
  const entries = Array.isArray(headers)
    ? Array.from({ length: headers.length / 2 }, (_, i) => [headers[2*i], headers[2*i+1]])
    : Object.entries(headers ?? {});
  for (const [key, value] of entries) {
    if (!['host', 'x-night-shift-original-host'].includes(key.toLowerCase())) clean[key] = value;
  }
  clean['x-night-shift-original-host'] = originalHost;
  return clean;
}

function observe(req, finish) {
  let bodySize = 0, finished = false;
  for (const name of ['write', 'end']) {
    const original = req[name];
    req[name] = function (chunk, encoding, ...rest) {
      if (typeof chunk === 'string') bodySize += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : undefined);
      else if (ArrayBuffer.isView(chunk)) bodySize += chunk.byteLength;
      return original.call(this, chunk, encoding, ...rest);
    };
  }
  const done = (status, errorCode) => {
    if (!finished) { finished = true; finish({ status, errorCode, bodySize }); }
  };
  // A listener would disable Node's automatic draining of unobserved replies.
  const emit = req.emit;
  req.emit = function (event, ...args) {
    if (event === 'response' || event === 'upgrade' || event === 'connect') done(args[0].statusCode, null);
    return emit.call(this, event, ...args);
  };
  req.once(errorMonitor, err => done(null, err.code || err.name));
  req.once('close', () => done(req.res?.statusCode ?? null, req.res ? null : 'ECONNRESET'));
  return req;
}

export function installHttp(begin) {
  const originals = new Map([[http, http.request], [https, https.request]]);
  for (const source of [http, https]) {
    source.request = function (...args) {
      const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined;
      const [input, overrides] = args;
      const opts = typeof input === 'string' || input instanceof URL
        ? { ...urlToHttpOptions(new URL(input)), ...overrides } : { ...input };
      const url = requestUrl(opts, source === http ? 'http:' : 'https:');
      const method = (opts.method || 'GET').toUpperCase();
      const { target, redirected, fault, delayMs, finish } = begin(url, method);
      const fake = fault && fault !== 'slow';
      const transport = !fake && target.protocol === 'https:' ? https : http;
      // Construct from an allowlist. Options that can change the destination
      // (agent, socketPath, lookup, createConnection, etc.) never reach Node.
      const safe = Object.create(null);
      for (const key of ['signal', 'timeout', 'auth', 'headers', 'rejectUnauthorized', 'ca', 'cert', 'key']) {
        if (opts[key] !== undefined) safe[key] = opts[key];
      }
      if (redirected) safe.headers = headersForRedirect(safe.headers, url.host);
      safe.method = method;
      safe.hostname = fake ? '127.0.0.1' : target.hostname.replace(/^\[|\]$/g, '');
      safe.port = fake ? 80 : target.port || (transport === https ? 443 : 80);
      safe[httpPeer] = `${safe.hostname}:${safe.port}`;
      safe.path = fake ? url.pathname + url.search : target.pathname + target.search;
      safe.agent = fake ? fakeAgent(fault, safe.timeout) : fault === 'slow' && delayMs > 0
        ? delayedAgent(transport, delayMs) : new transport.Agent();
      try { return observe(originals.get(transport)(safe, callback), finish); }
      catch (err) { finish({ status: null, errorCode: err.code || err.name, bodySize: 0 }); throw err; }
    };
    source.get = (...args) => { const req = source.request(...args); req.end(); return req; };
  }
  syncBuiltinESMExports();
}
