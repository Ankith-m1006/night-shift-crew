// Construct fetch options for observe(); never persist the returned service headers.
const services = new Set(['CRON_SECRET', 'INTERNAL_API_SECRET']);

export function requestsForFlow(flow, env) {
  if (!Array.isArray(flow?.steps) || !flow.steps.length) throw Error('Expected nonempty flow steps');
  return flow.steps.map(({ method, path, headers = {}, auth = 'none', json, form }) => {
    // observe resolves path with new URL(path, baseURL). Keep credentials on the app origin.
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(path)) {
      throw Error('Expected origin-relative flow path');
    }
    if (typeof method !== 'string' || !/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/i.test(method)) throw Error('Unsupported flow method');
    const h = new Headers(headers);
    if (['authorization', 'cookie', 'proxy-authorization', 'host'].some(key => h.has(key))) throw Error('Disallowed literal flow header');
    if (auth !== 'none') {
      const name = typeof auth === 'string' && auth.startsWith('service:') && auth.slice(8);
      if (!services.has(name)) throw Error('Unsupported case auth marker');
      const value = env?.[name];
      if (typeof value !== 'string' || !/^nsdummy-[\w-]+$/.test(value)) throw Error('Expected a harness dummy service credential');
      h.set('authorization', `Bearer ${value}`);
    }
    const request = { method: method.toUpperCase(), path };
    if (json !== undefined && form !== undefined) throw Error('Choose json or form, not both');
    if (json !== undefined || form !== undefined) {
      if (['GET', 'HEAD'].includes(request.method)) throw Error('Request method cannot carry a body');
      if (json !== undefined) {
        h.set('content-type', 'application/json');
        request.body = JSON.stringify(json);
      } else {
        h.set('content-type', 'application/x-www-form-urlencoded');
        request.body = new URLSearchParams(form).toString();
      }
    }
    return { ...request, headers: Object.fromEntries(h) };
  });
}
