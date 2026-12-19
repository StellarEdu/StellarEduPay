'use strict';

/**
 * Best-effort static extraction of the names a CommonJS module exports.
 *
 * Deliberately dependency-free (no parser) so it can run inside the ESLint
 * rule and from plain `node`. It recognises the export shapes used in this
 * code base:
 *
 *   module.exports = { a, b: x, c() {}, d: () => {} };
 *   module.exports.a = ...;   exports.a = ...;
 *   Object.assign(module.exports, { a, b });
 *
 * When the exports cannot be determined statically — `module.exports = foo`
 * (an instance, class, router or function), a spread in the export object, or
 * a computed `module.exports[key]` — the result is `open: true` and callers
 * must not report anything for that module.
 */

/** Strip comments and string/template contents so braces inside them don't count. */
function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i += 1;
    } else if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += quote;
      i += 1;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') i += 1;
        else if (src[i] === '\n' && quote !== '`') break;
        i += 1;
      }
      out += quote;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Given text starting at '{', return the body between the matching braces. */
function balancedBody(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  return null;
}

/** Split an object-literal body on top-level commas. */
function topLevelEntries(body) {
  const entries = [];
  let depth = 0;
  let current = '';
  for (const ch of body) {
    if ('{[('.includes(ch)) depth += 1;
    else if ('}])'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) {
      entries.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  entries.push(current);
  return entries.map((e) => e.trim()).filter(Boolean);
}

/** Add the keys of an object-literal body to `names`; returns false if not fully static. */
function addObjectKeys(body, names) {
  for (const entry of topLevelEntries(body)) {
    if (entry.startsWith('...')) return false;
    const ident = entry.match(/^(?:async\s+)?(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*(?:[:(]|$)/);
    const quoted = entry.match(/^(['"])([^'"]+)\1\s*:/);
    if (ident) names.add(ident[1]);
    else if (quoted) names.add(quoted[2]);
    else return false;
  }
  return true;
}

function exportNames(source) {
  const src = stripCommentsAndStrings(source);
  const names = new Set();
  let open = false;
  let sawExports = false;

  // module.exports = ...
  const assignRe = /\bmodule\.exports\s*=(?!=)\s*/g;
  let m;
  while ((m = assignRe.exec(src)) !== null) {
    sawExports = true;
    const at = m.index + m[0].length;
    if (src[at] === '{') {
      const body = balancedBody(src, at);
      if (body === null || !addObjectKeys(body, names)) open = true;
    } else {
      open = true;
    }
  }

  // Object.assign(module.exports, { ... })
  const assignObjRe = /Object\.assign\(\s*module\.exports\s*,\s*/g;
  while ((m = assignObjRe.exec(src)) !== null) {
    sawExports = true;
    const at = m.index + m[0].length;
    if (src[at] === '{') {
      const body = balancedBody(src, at);
      if (body === null || !addObjectKeys(body, names)) open = true;
    } else {
      open = true;
    }
  }

  // module.exports.x = / exports.x =
  const memberRe = /(?:\bmodule\.exports|(?<![.\w$])exports)\.([A-Za-z_$][\w$]*)\s*=(?!=)/g;
  while ((m = memberRe.exec(src)) !== null) {
    sawExports = true;
    names.add(m[1]);
  }

  // Computed or otherwise dynamic exports.
  if (/(?:\bmodule\.exports|(?<![.\w$])exports)\s*\[/.test(src)) open = true;
  if (/\bexports\s*=(?!=)/.test(src.replace(/\bmodule\.exports\s*=/g, ''))) open = true;

  // ESM or no recognisable exports: don't guess.
  if (!sawExports) open = true;

  return { names, open };
}

module.exports = { exportNames, stripCommentsAndStrings };
