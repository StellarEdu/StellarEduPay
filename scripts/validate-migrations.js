#!/usr/bin/env node

/**
 * Migration validation script.
 *
 * This enforces the repo policy that schema/data changes only happen through the
 * versioned runner in backend/migrations/, and that ad-hoc scripts in the root
 * scripts/ directory are forbidden.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(DEFAULT_REPO_ROOT, 'backend/migrations');
const ROOT_SCRIPTS_DIR = path.join(DEFAULT_REPO_ROOT, 'scripts');

const IGNORED_DIRS = new Set(['node_modules', 'coverage', '.git', 'dist', 'build', '.next']);

const REQUIRED_EXPORTS = ['version', 'up', 'down'];

function validateMigrations(opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot || DEFAULT_REPO_ROOT);
  const migrationsDir = path.join(repoRoot, 'backend/migrations');
  const scriptsDir = path.join(repoRoot, 'scripts');

  const issues = [];
  const files = fs.existsSync(migrationsDir) ? fs.readdirSync(migrationsDir).filter(f => f.endsWith('.js')) : [];

  const migrations = {};
  for (const file of files) {
    const match = file.match(/^(\d{3})_(.+)\.js$/);
    if (!match) {
      if (!file.match(/^\d{3}_/)) {
        issues.push(`❌ Unnumbered migration file found: ${file}`);
      }
      continue;
    }

    const [, number] = match;
    if (migrations[number]) {
      issues.push(
        `❌ Duplicate migration number ${number}:\n` +
        `   - ${migrations[number]}\n` +
        `   - ${file}`
      );
    } else {
      migrations[number] = file;
    }

    // Check the export contract statically (no require()): the file must expose
    // `version`, `up` and `down`, and `version` must equal the basename without .js.
    const expectedVersion = path.basename(file, '.js');
    let source;
    try {
      source = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    } catch (err) {
      issues.push(`❌ ${file}: failed to read file — ${err.message}`);
      continue;
    }

    issues.push(...validateExportShape(file, source, expectedVersion));
  }

  const numbers = Object.keys(migrations)
    .map(n => parseInt(n, 10))
    .sort((a, b) => a - b);

  if (numbers.length > 0) {
    const firstNum = numbers[0];
    const lastNum = numbers[numbers.length - 1];
    for (let i = firstNum; i <= lastNum; i++) {
      const padded = String(i).padStart(3, '0');
      if (!migrations[padded]) {
        issues.push(`⚠️  Gap detected: Migration ${padded} is missing`);
      }
    }
  }

  issues.push(...findDanglingMigrationReferences(repoRoot));
  issues.push(...findForbiddenMigrateScripts(scriptsDir));

  if (issues.length > 0) {
    console.error('❌ Migration validation failed!\n');
    issues.forEach(issue => console.error(issue));
    console.error('\n✅ Migration validation rules:');
    console.error('  • All migration files must be named: NNN_description.js (NNN = 3 digits)');
    console.error('  • Migration numbers must be unique');
    console.error('  • Migration numbers should be sequential (001, 002, 003, ...)');
    console.error('  • Every migration must export { version, up, down } where version === basename(file, ".js")');
  console.error('  • Export shape is checked statically; no backend dependencies are required');
    console.error('  • No file may require/import a migration path that does not resolve');
    console.error('  • Root scripts/migrate-* files are forbidden; only scripts/migrate.js is allowed');
    throw new Error(issues.join('\n'));
  }

  console.log(`✅ Migration validation passed! (${numbers.length} migrations found)`);
  console.log('   Migrations are properly numbered and sequenced.');
  console.log('   Ad-hoc root migrate-* scripts are not present.');
  return true;
}

/**
 * Statically inspect a migration's source for the export contract.
 *
 * This deliberately avoids require()ing the migration: the script runs from the
 * repo root in CI where backend/node_modules (and therefore mongoose) is not
 * installed. We only need to know that `module.exports` exposes `version`, `up`
 * and `down`, and that `version` matches the filename.
 */
function validateExportShape(file, source, expectedVersion) {
  const problems = [];
  const stripped = stripComments(source);

  const exportsMatch = stripped.match(/module\.exports\s*=\s*\{([\s\S]*?)\}\s*;?/);
  if (!exportsMatch) {
    problems.push(
      `❌ ${file}: could not find a "module.exports = { ... }" object literal ` +
      `(expected exports: ${REQUIRED_EXPORTS.join(', ')})`
    );
    return problems;
  }

  const body = exportsMatch[1];
  const keys = extractObjectKeys(body);

  for (const key of REQUIRED_EXPORTS) {
    if (!keys.has(key)) {
      problems.push(`❌ ${file}: missing "${key}" export in module.exports`);
    }
  }

  if (keys.has('version')) {
    const versionMatch = body.match(/\bversion\s*:\s*(['"`])((?:\\.|(?!\1)[\s\S])*)\1/);
    if (!versionMatch) {
      problems.push(
        `❌ ${file}: "version" export must be a string literal ` +
        `(expected version: '${expectedVersion}')`
      );
    } else {
      const exported = versionMatch[2];
      if (exported.trim() === '') {
        problems.push(
          `❌ ${file}: missing or empty "version" export ` +
          `(expected version: '${expectedVersion}')`
        );
      } else if (exported !== expectedVersion) {
        problems.push(
          `❌ ${file}: version mismatch — ` +
          `exported '${exported}' but filename requires '${expectedVersion}'`
        );
      }
    }
  }

  return problems;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function extractObjectKeys(body) {
  const keys = new Set();
  // Shorthand properties: `up,` / `down,`
  const shorthandRe = /(?:^|[,{\s])([A-Za-z_$][\w$]*)\s*(?=[,}])/g;
  let m;
  while ((m = shorthandRe.exec(body)) !== null) {
    keys.add(m[1]);
  }
  // Explicit properties: `up: ...` / `'up': ...`
  const explicitRe = /(?:^|[,{\s])(?:([A-Za-z_$][\w$]*)|(['"])([A-Za-z_$][\w$]*)\2)\s*:/g;
  while ((m = explicitRe.exec(body)) !== null) {
    keys.add(m[1] || m[3]);
  }
  return keys;
}

function findForbiddenMigrateScripts(scriptsDir) {
  const problems = [];
  if (!fs.existsSync(scriptsDir)) return problems;

  for (const file of fs.readdirSync(scriptsDir)) {
    if (!file.endsWith('.js')) continue;
    if (file === 'migrate.js') continue;
    if (/^migrate(?:-.+)?\.js$/.test(file)) {
      problems.push(`❌ Forbidden ad-hoc migration script found in scripts/: ${file}`);
    }
  }

  return problems;
}

function findDanglingMigrationReferences(repoRoot) {
  const problems = [];
  const files = walk(repoRoot);
  const requireRe = /require\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
  const importRe = /import\s+(?:[^'"`]+\s+from\s+)?['"`]([^'"`]+)['"`]/g;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const refs = collectRefs(content, requireRe).concat(collectRefs(content, importRe));

    for (const ref of refs) {
      if (!isMigrationRef(ref)) continue;
      if (!resolves(ref, path.dirname(file))) {
        problems.push(
          `❌ Dangling migration reference in ${path.relative(repoRoot, file)}:\n` +
          `   '${ref}' does not resolve to a migration file`
        );
      }
    }
  }

  return problems;
}

function collectRefs(content, regex) {
  const out = [];
  let m;
  regex.lastIndex = 0;
  while ((m = regex.exec(content)) !== null) {
    out.push(m[1]);
  }
  return out;
}

function isMigrationRef(p) {
  if (!p.includes('migrations')) return false;
  return p.split('/').some(seg => /^\d{3}_/.test(seg));
}

function resolves(p, fromDir) {
  if (!p.startsWith('.') && !p.startsWith('/')) return true;
  const abs = path.resolve(fromDir, p);
  return (
    fs.existsSync(abs) ||
    fs.existsSync(`${abs}.js`) ||
    fs.existsSync(`${abs}.json`)
  );
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      out.push(...walk(path.join(dir, entry.name)));
    } else if (/\.(js|jsx|ts|tsx|mjs|cjs)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

if (require.main === module) {
  try {
    validateMigrations();
    process.exit(0);
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  }
}

module.exports = {
  validateMigrations,
  findDanglingMigrationReferences,
  findForbiddenMigrateScripts,
  validateExportShape,
};
