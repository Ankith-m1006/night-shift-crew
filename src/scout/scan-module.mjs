import { compareStrings } from '../util/order.mjs';

// A small lexer, not a JS parser. Keep strings atomic so their contents cannot
// masquerade as imports, calls or environment reads. Never evaluate target code.
function tokenize(source) {
  const text = source.replace(/\r\n?|\u2028|\u2029/g, '\n');
  const tokens = [], templates = [];
  const id = /[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/uy;
  const space = /\s+/y;
  let i = 0, line = 1;
  function emit(type, value, end) {
    if (type) tokens.push({ type, value, line });
    while (i < end) if (text[i++] === '\n') line++;
  }
  function quoted(quote, continuation = false) {
    let j = i + 1, value = '';
    while (j < text.length) {
      const c = text[j++];
      if (c === quote) break;
      if (quote === '`' && c === '$' && text[j] === '{') {
        emit(continuation ? 'template' : 'templateHead', value, j - 1);
        emit('punct', '${', j + 1);
        templates.push(0);
        return;
      }
      if (c !== '\\') { value += c; continue; }
      const escaped = text[j++];
      if (escaped === undefined) { j--; break; }
      const hex = escaped === 'x' ? 2 : escaped === 'u' ? 4 : 0;
      if (hex && new RegExp(`^[0-9a-f]{${hex}}$`, 'i').test(text.slice(j, j + hex))) {
        value += String.fromCharCode(Number.parseInt(text.slice(j, j + hex), 16)); j += hex;
      } else value += ({ n: '\n', r: '\r', t: '\t', '\n': '' })[escaped] ?? escaped;
    }
    emit(continuation ? 'template' : 'string', value, j);
  }
  while (i < text.length) {
    const c = text[i], prev = tokens.at(-1);
    space.lastIndex = i;
    if (space.test(text)) { emit(null, '', space.lastIndex); continue; }
    if (text.startsWith('//', i) || (i === 0 && text.startsWith('#!'))) {
      const j = text.indexOf('\n', i); emit(null, '', j < 0 ? text.length : j); continue;
    }
    if (text.startsWith('/*', i)) {
      const j = text.indexOf('*/', i + 2); emit(null, '', j < 0 ? text.length : j + 2); continue;
    }
    if (c === '"' || c === "'" || c === '`') { quoted(c); continue; }
    if (templates.length) {
      if (c === '{') templates[templates.length - 1]++;
      if (c === '}' && templates[templates.length - 1]-- === 0) {
        templates.pop(); quoted('`', true); continue;
      }
    }
    // Slash after an expression opener usually starts a regex, not division.
    if (c === '/' && (!prev || (prev.type === 'punct' && /^(?:[=([{!,:;?]|=>|\$\{)$/.test(prev.value)) ||
        (prev.type === 'id' && /^(?:return|throw|case|yield)$/.test(prev.value)))) {
      let j = i + 1, inClass = false;
      while (j < text.length && text[j] !== '\n') {
        const r = text[j++];
        if (r === '\\') j++;
        else if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) {
          while (j < text.length && /[a-z]/i.test(text[j])) j++;
          emit('regex', '', j); break;
        }
      }
      if (text[i] !== '/' || i === j) continue;
    }
    id.lastIndex = i;
    const match = id.exec(text);
    if (match) { emit('id', match[0], id.lastIndex); continue; }
    const punct = ['...', '=>', '?.'].find(p => text.startsWith(p, i)) ?? c;
    emit('punct', punct, i + punct.length);
  }
  return tokens;
}

export function scanModule(file, text) {
  const tokens = tokenize(text), imports = new Set(), names = new Set(), bindings = new Map(), calls = [];
  const id = i => tokens[i]?.type === 'id' ? tokens[i].value : undefined;
  const str = i => tokens[i]?.type === 'string' ? tokens[i].value : undefined;
  const p = (i, s) => tokens[i]?.type === 'punct' && tokens[i].value === s;
  const dot = i => p(i, '.') || p(i, '?.');
  function bind(local, pkg, member = 'default') {
    if (local) bindings.set(local, { pkg, member });
  }
  // Consume a named import list or an object destructuring list, including aliases.
  function members(i, alias, visit) {
    while (id(i)) {
      if (alias === 'as' && id(i) === 'type' && id(i + 1) && id(i + 1) !== 'as') i++;
      const name = id(i++);
      let local = name;
      if (id(i) === alias || p(i, alias)) { local = id(i + 1); i += 2; }
      visit(name, local);
      if (!p(i, ',')) break;
      i++;
    }
    return i;
  }
  for (let i = 0; i < tokens.length; i++) {
    const word = id(i);
    if (dot(i - 1)) continue;
    if (word === 'process' && dot(i + 1) && id(i + 2) === 'env') {
      let j = i + 3;
      if (dot(j) && id(j + 1)) names.add(id(j + 1));
      if (p(j, '?.')) j++;
      if (p(j, '[') && str(j + 1) && p(j + 2, ']')) names.add(str(j + 1));
      if (p(i - 1, '=') && p(i - 2, '}')) {
        let k = i - 3;
        while (k >= 0 && (id(k) || p(k, ':') || p(k, ','))) k--;
        if (p(k, '{')) members(k + 1, ':', name => names.add(name));
      }
    }
    if (!['import', 'export', 'require'].includes(word)) continue;
    let j = i + 1;
    if (p(j, '(') && str(j + 1) !== undefined && p(j + 2, ')') && word !== 'export') {
      const pkg = str(j + 1); imports.add(pkg);
      if (word === 'require' && p(i - 1, '=')) {
        if (id(i - 2)) bind(id(i - 2), pkg, dot(j + 3) ? id(j + 4) : 'default');
        else if (p(i - 2, '}')) {
          let k = i - 3;
          while (k >= 0 && (id(k) || p(k, ':') || p(k, ','))) k--;
          if (p(k, '{')) members(k + 1, ':', (name, local) => bind(local, pkg, name));
        }
      }
      continue;
    }
    if (word === 'require') continue;
    if (word === 'import' && str(j) !== undefined) { imports.add(str(j)); continue; }
    if (id(j) === 'type') j++;
    const locals = [];
    if (word === 'import' && id(j)) {
      locals.push([id(j++), 'default']); if (p(j, ',')) j++;
    }
    if (p(j, '*')) {
      j++;
      if (id(j) === 'as') { locals.push([id(j + 1), '*']); j += 2; }
    } else if (p(j, '{')) {
      j = members(j + 1, 'as', (name, local) => locals.push([local, name]));
      if (!p(j++, '}')) continue;
    }
    if (id(j) === 'from' && str(j + 1) !== undefined) {
      const pkg = str(j + 1); imports.add(pkg);
      if (word === 'import') for (const [local, member] of locals) bind(local, pkg, member);
    }
  }
  const env = [...names].sort(compareStrings);
  function host(i) {
    let literal = str(i);
    // A substitution in the path cannot change an already complete authority.
    if (tokens[i]?.type === 'templateHead' && /^https?:\/\/[^/?#]+[/?#]/i.test(tokens[i].value)) {
      literal = tokens[i].value;
    }
    if (!literal || !/^https?:\/\//i.test(literal)) return;
    try { return new URL(literal).hostname; } catch { /* malformed URL */ }
  }
  function record(i, kind, pkg, hostname) {
    calls.push({ file, line: tokens[i].line, kind, ...(pkg && { package: pkg }),
      ...(hostname && { host: hostname }), env });
  }
  const sdk = /^(?:@supabase\/(?:supabase-js|ssr)|@aws-sdk\/[^/]+|nodemailer|resend|stripe|twilio|openai|pg|redis|ioredis)$/;
  const verbs = /^(?:get|put|post|patch|delete|head|options|request|postForm|putForm|patchForm)$/;
  for (let i = 0; i < tokens.length; i++) {
    // const api = axios.create(...); api.post(...)
    if (id(i) && p(i + 1, '=') && (bindings.get(id(i + 2))?.pkg ?? id(i + 2)) === 'axios' &&
        dot(i + 3) && id(i + 4) === 'create' && p(i + 5, '(')) bind(id(i), 'axios');
  }
  for (let i = 0; i < tokens.length; i++) {
    const hostname = host(i);
    if (hostname) record(i, 'url', null, hostname);
    const root = id(i);
    if (!root || dot(i - 1) || id(i - 1) === 'function') continue;
    const binding = bindings.get(root), pkg = binding?.pkg ?? root;
    const global = ['global', 'globalThis', 'window'].includes(root);
    if (!(root === 'fetch' || global || pkg === 'axios' || /^(?:node:)?https?$/.test(pkg) || (binding && sdk.test(pkg)))) continue;
    let j = i + 1, member = binding?.member;
    if (dot(j) && id(j + 1)) { member = id(j + 1); j += 2; }
    if (p(j, '?.')) j++;
    if (p(j, '<')) {
      let depth = 1;
      while (++j < tokens.length && !p(j, ';')) {
        if (p(j, '<')) depth++;
        if (p(j, '>') && --depth === 0) { j++; break; }
      }
    }
    if (!p(j, '(')) continue;
    if ((root === 'fetch' && !(dot(i + 1) && id(i + 2))) || (global && member === 'fetch')) {
      record(i, 'fetch', null, host(j + 1));
    } else if (pkg === 'axios' && (!member || member === 'default' || member === '*' || verbs.test(member))) {
      record(i, 'axios', pkg);
    } else if (/^(?:node:)?https?$/.test(pkg) && member === 'request') {
      record(i, 'http', pkg);
    } else if (binding && sdk.test(pkg) && (id(i - 1) === 'new' || /^create[A-Z]/.test(member) ||
        (['stripe', 'twilio'].includes(pkg) && member === 'default'))) {
      record(id(i - 1) === 'new' ? i - 1 : i, 'sdk', pkg);
    }
  }
  return { tokens, imports: [...imports], env, calls };
}
