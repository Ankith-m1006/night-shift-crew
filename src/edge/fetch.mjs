import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const decoders = new Map([['gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress]]);
const redirects = [301, 302, 303, 307, 308];

// Use the instrumented HTTP transport: neither a caller-supplied dispatcher nor
// an automatic redirect may dial a second destination outside the policy.
function send(url, method, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { method, headers: Object.fromEntries(headers), signal }, res => {
      const h = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        for (const item of [].concat(value)) h.append(name, item);
      }
      let stream = res;
      if (method === 'HEAD' || [204, 205, 304].includes(res.statusCode)) { res.resume(); stream = null; }
      else if (decoders.has(h.get('content-encoding'))) {
        stream = res.pipe(decoders.get(h.get('content-encoding'))());
        res.on('error', err => stream.destroy(err));
      }
      resolve(new Response(stream && Readable.toWeb(stream), {
        status: res.statusCode, statusText: res.statusMessage, headers: h,
      }));
    });
    req.on('error', reject);
    if (body instanceof ReadableStream) {
      const upload = Readable.fromWeb(body);
      upload.on('error', err => req.destroy(err));
      req.once('close', () => upload.destroy());
      upload.pipe(req);
    } else req.end(body);
  });
}

export function installFetch() {
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async function fetch(input, init) {
    const req = new Request(input, init);
    let url = new URL(req.url), method = req.method;
    if (!['http:', 'https:'].includes(url.protocol)) return nativeFetch(req);
    const headers = new Headers(req.headers);
    // Don't consume a streaming upload before opening its abortable request.
    const streaming = init?.body?.[Symbol.asyncIterator] || (input instanceof Request && !init?.body);
    let body = !req.body || streaming ? req.body : Buffer.from(await req.arrayBuffer());
    for (let hop = 0; ; hop++) {
      const res = await send(url, method, headers, body, req.signal);
      const location = res.headers.get('location');
      if (!redirects.includes(res.status) || location === null || req.redirect === 'manual') {
        Object.defineProperties(res, { url: { value: url.href }, redirected: { value: hop > 0 } });
        return res;
      }
      await res.body?.cancel();
      if (req.redirect === 'error' || hop >= 20) throw new TypeError('fetch redirect refused');
      const next = new URL(location, url);
      if (!['http:', 'https:'].includes(next.protocol)) throw new TypeError('invalid redirect protocol');
      if (url.origin !== next.origin) for (const h of ['authorization', 'cookie', 'proxy-authorization', 'host']) headers.delete(h);
      if ((res.status === 303 && method !== 'HEAD') || ([301, 302].includes(res.status) && method === 'POST')) {
        method = 'GET'; body = undefined;
        for (const h of ['content-length', 'content-type', 'content-encoding', 'transfer-encoding']) headers.delete(h);
      }
      if (body instanceof ReadableStream) throw new TypeError('cannot replay streaming upload');
      url = next;
    }
  };
}
