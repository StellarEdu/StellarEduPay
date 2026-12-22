#!/usr/bin/env node

/**
 * Near-miss sibling directory check
 *
 * Catches artefacts like backend/src/queu-copy/ — a misspelled, unreferenced
 * duplicate of backend/src/queue/ that survived several commits and drifted
 * out of sync with the file it was copied from (see #1266... see issue for
 * the queu-copy incident). A full "is anything in this directory required
 * anywhere in the tree" check is easy to get wrong (dynamic requires,
 * re-exports, entry points) and would produce false positives. Instead this
 * flags the narrower, high-confidence signal that actually caused the
 * incident: a directory name that looks like an editor's "duplicate" action
 * or a stray `cp -r` — either a near-typo of a sibling directory, or a
 * sibling name with a "copy/backup/old/tmp" style suffix stripped off.
 *
 * Extended (issue #1496): also scans tests/ at the file level for the same
 * class of stale duplicate artefact (e.g. "alertRules.test copy.js"),
 * closing the coverage gap that allowed two " copy" files to survive
 * undetected in tests/state/.
 */

const fs = require('fs');
const path = require('path');

const SCAN_ROOT = path.join(__dirname, '../backend/src');

// Additional roots scanned at the *file* level (not just directory level).
const FILE_SCAN_ROOTS = [
  path.join(__dirname, '../tests'),
];

const IGNORED_DIRS = new Set(['node_modules', 'coverage', '.git', 'dist', 'build', '.next']);

// Suffixes (with an optional separator) that mark a directory as a copy of
// another one, e.g. "queu-copy", "utils_bak", "routes.old", "models-tmp2".
const DUPLICATE_SUFFIX_RE = /[-_. ]?(copy|old|backup|bak|dup|tmp|orig|original)\d*$/i;

// Same pattern applied to file base-names (extension stripped first), e.g.
// "alertRules.test copy" matches for "alertRules.test copy.js".
const FILE_DUPLICATE_SUFFIX_RE = /[-_. ]+(copy|old|backup|bak|dup|tmp|orig|original)\d*$/i;

// Sibling name pairs that happen to be edit-distance-close but are both
// intentional, unrelated directories. Add an entry here (as "a|b", either
// order) if a legitimate pair ever trips this check.
const ALLOWED_NEAR_MISSES = new Set([]);

function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

function listDirs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && !IGNORED_DIRS.has(e.name))
    .map(e => e.name);
}

function walkDirs(dir, out = []) {
  const children = listDirs(dir);
  out.push({ parent: dir, names: children });
  for (const name of children) {
    walkDirs(path.join(dir, name), out);
  }
  return out;
}

function isAllowedPair(a, b) {
  return ALLOWED_NEAR_MISSES.has(`${a}|${b}`) || ALLOWED_NEAR_MISSES.has(`${b}|${a}`);
}

function checkOrphanDirs() {
  const issues = [];
  const groups = walkDirs(SCAN_ROOT);

  for (const { parent, names } of groups) {
    for (let i = 0; i < names.length; i++) {
      for (let j = 0; j < names.length; j++) {
        if (i === j) continue;
        const a = names[i];
        const b = names[j];
        if (isAllowedPair(a, b)) continue;

        const stripped = a.replace(DUPLICATE_SUFFIX_RE, '');
        const isSuffixedCopy = stripped !== a && levenshtein(stripped, b) <= 1;
        const isCloseTypo = levenshtein(a, b) === 1 && Math.min(a.length, b.length) >= 4;

        if (isSuffixedCopy || isCloseTypo) {
          const rel = path.relative(path.join(__dirname, '..'), parent) || '.';
          issues.push(
            `❌ '${a}' looks like a stray duplicate of sibling '${b}' in ${rel}/`
          );
        }
      }
    }
  }

  // Each unordered pair gets reported twice (once from each side); dedupe.
  const unique = [...new Set(issues)];

  if (unique.length > 0) {
    console.error('❌ Near-miss directory check failed!\n');
    unique.forEach(issue => console.error(issue));
    console.error('\nIf this is a false positive, add the pair to ALLOWED_NEAR_MISSES');
    console.error('in scripts/check-orphan-dirs.js. Otherwise, delete the stray directory');
    console.error('(or rename it if it is intentional and unrelated to its sibling).');
    process.exit(1);
  }

  console.log('✅ Near-miss directory check passed! No stray duplicate directories found.');
}

/**
 * Scan FILE_SCAN_ROOTS recursively for files whose base-name (extension
 * stripped) matches FILE_DUPLICATE_SUFFIX_RE — the same copy/backup/old/tmp
 * pattern used for directories, applied at the individual-file level.
 *
 * Example match: "alertRules.test copy.js" → base "alertRules.test copy"
 * → matched by FILE_DUPLICATE_SUFFIX_RE → flagged as a stale duplicate
 * of the canonical "alertRules.test.js" in the same or parent directory.
 */
function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function checkOrphanFiles() {
  const issues = [];

  for (const root of FILE_SCAN_ROOTS) {
    const files = walkFiles(root);
    for (const filePath of files) {
      const ext = path.extname(filePath);
      const base = path.basename(filePath, ext);
      if (FILE_DUPLICATE_SUFFIX_RE.test(base)) {
        const rel = path.relative(path.join(__dirname, '..'), filePath);
        issues.push(`❌ '${rel}' looks like a stale duplicate file (copy/backup/old suffix detected)`);
      }
    }
  }

  if (issues.length > 0) {
    console.error('\n❌ Near-miss file check failed!\n');
    issues.forEach(issue => console.error(issue));
    console.error('\nDelete the stale duplicate file(s) listed above,');
    console.error('or update FILE_SCAN_ROOTS / FILE_DUPLICATE_SUFFIX_RE in');
    console.error('scripts/check-orphan-dirs.js if this is a false positive.');
    process.exit(1);
  }

  console.log('✅ Near-miss file check passed! No stale duplicate files found in tests/.');
}

/**
 * Docs-script check (issue #2219)
 *
 * Scans every *.md file in the repository for `npm run <script>` references
 * and fails if the referenced script is not defined in the root, backend or
 * frontend package.json. Docs that tell users to run a script that does not
 * exist ("Missing script") erode trust in the rest of the documentation.
 */

const REPO_ROOT = path.join(__dirname, '..');

const PACKAGE_JSON_PATHS = [
  path.join(REPO_ROOT, 'package.json'),
  path.join(REPO_ROOT, 'backend/package.json'),
  path.join(REPO_ROOT, 'frontend/package.json'),
];

// Matches `npm run <name>`, `npm run-script <name>` and `npm run <name> -- ...`.
const NPM_RUN_RE = /\bnpm\s+run(?:-script)?\s+([A-Za-z0-9:_\-./]+)/g;

function collectDefinedScripts() {
  const scripts = new Set();
  for (const pkgPath of PACKAGE_JSON_PATHS) {
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      for (const name of Object.keys(pkg.scripts || {})) {
        scripts.add(name);
      }
    } catch (err) {
      console.error(`❌ Could not parse ${path.relative(REPO_ROOT, pkgPath)}: ${err.message}`);
      process.exit(1);
    }
  }
  return scripts;
}

function walkMarkdownFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function checkDocsScripts() {
  const defined = collectDefinedScripts();
  const issues = [];

  for (const mdPath of walkMarkdownFiles(REPO_ROOT)) {
    const rel = path.relative(REPO_ROOT, mdPath);
    const content = fs.readFileSync(mdPath, 'utf8');
    const lines = content.split(/\r?\n/);

    lines.forEach((line, idx) => {
      NPM_RUN_RE.lastIndex = 0;
      let match;
      while ((match = NPM_RUN_RE.exec(line)) !== null) {
        const scriptName = match[1];
        if (!defined.has(scriptName)) {
          issues.push(
            `❌ ${rel}:${idx + 1} references 'npm run ${scriptName}', which is not defined in any package.json`
          );
        }
      }
    });
  }

  if (issues.length > 0) {
    console.error('\n❌ Docs script check failed!\n');
    issues.forEach(issue => console.error(issue));
    console.error('\nEither add the missing script(s) to package.json (root, backend or frontend)');
    console.error('or fix the documentation to reference an existing script.');
    process.exit(1);
  }

  console.log('✅ Docs script check passed! All `npm run` references in *.md exist.');
}

/**
 * Root markdown file check (issue #2229)
 *
 * A pull-request description (PR_2014.md) was once committed at the repository
 * root. Only the allow-listed project documents belong at the root; every other
 * *.md file should live under docs/ (or be part of the change itself).
 */
const ALLOWED_ROOT_MARKDOWN = new Set([
  'README.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'LICENSE.md',
  'SECURITY.md',
]);

function checkRootMarkdown() {
  const issues = [];
  for (const entry of fs.readdirSync(REPO_ROOT, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    if (ALLOWED_ROOT_MARKDOWN.has(entry.name)) continue;
    issues.push(`❌ '${entry.name}' is a stray markdown file at the repository root`);
  }

  if (issues.length > 0) {
    console.error('\n❌ Root markdown check failed!\n');
    issues.forEach(issue => console.error(issue));
    console.error('\nOnly these markdown files may live at the repository root:');
    console.error(`  ${[...ALLOWED_ROOT_MARKDOWN].join(', ')}`);
    console.error('Move documentation to docs/ or merge it into an allow-listed file.');
    process.exit(1);
  }

  console.log('✅ Root markdown check passed! No stray markdown files at the repository root.');
}

checkOrphanDirs();
checkOrphanFiles();
checkRootMarkdown();
checkDocsScripts();
