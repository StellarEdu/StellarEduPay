'use strict';

/**
 * ESLint rule: local/no-missing-named-require (#2177)
 *
 * Reports `const { foo } = require('./bar')` when `./bar` does not export
 * `foo`. In CommonJS the binding silently becomes `undefined`; passing it to
 * Express (`router.get('/x', foo)`) then throws at load time and takes the API
 * down, and calling it throws "foo is not a function" at runtime.
 *
 * `import/named` (eslint-plugin-import) only checks ES `import` statements,
 * and `n/no-missing-require` only checks that the file exists, so neither
 * catches this in a CommonJS code base.
 *
 * Only relative requires are checked, and only when the target's exports can
 * be determined statically (see exportNames.cjs); otherwise nothing is
 * reported.
 *
 * Options: [{ allow: ['src/path/to/importer.js:name', ...] }] — known,
 * already-tracked violations. Remove an entry when its issue is fixed.
 */

const fs = require('fs');
const path = require('path');
const { exportNames } = require('./exportNames.cjs');

const cache = new Map(); // absolute path → { mtimeMs, result }

function resolveTarget(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, `${base}.js`, `${base}.cjs`, path.join(base, 'index.js')]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_) {
      // try next candidate
    }
  }
  return null;
}

function exportsOf(file) {
  const { mtimeMs } = fs.statSync(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.result;
  const result = exportNames(fs.readFileSync(file, 'utf8'));
  cache.set(file, { mtimeMs, result });
  return result;
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow destructuring names from a relative require() that the module does not export',
    },
    schema: [
      {
        type: 'object',
        properties: { allow: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false,
      },
    ],
    messages: {
      missing: "'{{name}}' is not exported by '{{spec}}'; the binding will be undefined.",
    },
  },

  create(context) {
    const filename = context.filename || context.getFilename();
    const cwd = context.cwd || (context.getCwd && context.getCwd()) || process.cwd();
    const relFile = path.relative(cwd, filename).split(path.sep).join('/');
    const allow = new Set(((context.options[0] || {}).allow) || []);

    return {
      VariableDeclarator(node) {
        const { id, init } = node;
        if (!id || id.type !== 'ObjectPattern' || !init) return;
        if (init.type !== 'CallExpression' || init.callee.type !== 'Identifier' || init.callee.name !== 'require') return;
        const arg = init.arguments[0];
        if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string' || !arg.value.startsWith('.')) return;

        const target = resolveTarget(filename, arg.value);
        if (!target) return; // missing file is n/no-missing-require's job

        let exported;
        try {
          exported = exportsOf(target);
        } catch (_) {
          return;
        }
        if (exported.open) return;

        for (const prop of id.properties) {
          if (prop.type !== 'Property' || prop.computed) continue;
          const key = prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
          if (exported.names.has(key) || allow.has(`${relFile}:${key}`)) continue;
          context.report({ node: prop.key, messageId: 'missing', data: { name: key, spec: arg.value } });
        }
      },
    };
  },
};
