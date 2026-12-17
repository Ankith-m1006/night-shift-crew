import { compareStrings } from '../util/order.mjs';
import { basename } from 'node:path';

const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

// Only collect exported names; don't mistake an inner function for an action.
function exportsOf(tokens) {
  const names = new Set();
  const id = i => tokens[i]?.type === 'id' ? tokens[i].value : undefined;
  for (let i = 0; i < tokens.length; i++) {
    if (id(i) !== 'export') continue;
    let j = i + 1;
    const isDefault = id(j) === 'default';
    if (isDefault) j++;
    if (id(j) === 'async') j++;
    if (['function', 'const', 'let', 'var'].includes(id(j))) {
      if (id(j + 1)) names.add(id(j + 1));
      else if (isDefault) names.add('default');
    } else if (tokens[j]?.value === '{') {
      for (j++; tokens[j] && tokens[j].value !== '}'; j++) {
        if (id(j) && [',', '}'].includes(tokens[j + 1]?.value)) names.add(id(j));
      }
    } else if (isDefault) names.add('default');
  }
  return [...names].sort(compareStrings);
}

export function entryPointsOf(file, tokens) {
  const entries = [];
  const route = /(?:^|\/)app\/(.*?)route\.[jt]s$/.exec(file);
  const api = /(?:^|\/)pages\/(api\/.+)\.[cm]?[jt]sx?$/.exec(file);
  const pathEntry = entry => {
    entries.push(entry);
    if (entry.path.split('/').includes('cron')) entries.push({file, kind: 'cron', path: entry.path});
  };
  if (route && basename(file).startsWith('route.')) {
    const path = '/' + route[1].split('/').filter(s => s && !/^\(.+\)$|^@/.test(s)).join('/');
    pathEntry({file, kind: 'route', path, methods: exportsOf(tokens).filter(n => methods.has(n))});
  }
  if (api) pathEntry({file, kind: 'api', path: '/' + api[1].replace(/\/index$/, '')});
  // A file directive applies to the module. An inline directive applies only to its enclosing action.
  for (let i = 0; tokens[i]?.type === 'string';) {
    if (tokens[i].value === 'use server') {
      entries.push({file, kind: 'server-action', functions: exportsOf(tokens)});
      break;
    }
    i++;
    if (tokens[i]?.value === ';') i++;
  }
  for (let i = 0; i + 4 < tokens.length; i++) {
    const receiver = tokens[i];
    if (receiver.type !== 'id' || !['app', 'router'].includes(receiver.value)) continue;
    const [, dot, method, open, path] = tokens.slice(i, i + 5);
    if (dot.value !== '.' ||
        method.type !== 'id' || !['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all', 'use'].includes(method.value) ||
        open.value !== '(' || path.type !== 'string') continue;
    pathEntry({file, line: receiver.line, kind: 'express', method: method.value.toUpperCase(), path: path.value});
  }
  return entries;
}
