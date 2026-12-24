#!/usr/bin/env node
'use strict';

/**
 * Issue #1793 — report and enforce frontend translation coverage.
 *
 * Compares every locale in frontend/src/i18n/locales against en.js, counting a
 * key as covered when it exists directly or as an i18next plural form
 * (`key_one`, `key_other`, ...).
 *
 * Rules:
 *  - fr must stay at 100% coverage.
 *  - Parent-facing namespaces (PARENT_FACING_NAMESPACES) must be 100% covered
 *    in every locale (issue #2024).
 *  - Any other locale may not have more missing keys than its entry in
 *    scripts/i18n-coverage-baseline.json. Raise the baseline only when adding
 *    new English strings is intended, and lower it as translations land.
 *
 * Locale files are ES modules (`export default`), so they are evaluated here in
 * a sandbox rather than imported, which keeps this script free of build tooling.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const LOCALES_DIR = path.join(ROOT, 'frontend', 'src', 'i18n', 'locales');
const BASELINE_PATH = path.join(__dirname, 'i18n-coverage-baseline.json');
const REQUIRED_FULL_COVERAGE = ['fr'];
// Parent-facing namespaces must be fully translated for every offered locale
// (issue #2024). Keys here can never be counted against the ratchet baseline.
const PARENT_FACING_NAMESPACES = [
  'payFees',
  'paymentForm',
  'verifyPayment',
  'errors',
  'unsubscribe',
  // Issue #2265 — parent-facing screens must never fall back to English.
  'disputeForm',
  'disputes',
  'paymentPlan',
  'status',
  'actions',
  'nav',
  'errorBoundary',
  'notFound',
  'auth',
  'resetPassword',
  'setPassword',
  'landing',
];
// Issue #2267 — namespaces that must be 100% covered in every shipped locale.
// A locale missing any key in one of these namespaces fails the gate outright.
const REQUIRED_NAMESPACES = [
  'payFees',
  'paymentForm',
  'verifyPayment',
  'errors',
  'unsubscribe',
  'disputeForm',
  'disputes',
  'paymentPlan',
  'status',
  'actions',
  'nav',
  'errorBoundary',
  'notFound',
  'auth',
  'resetPassword',
  'setPassword',
  'landing',
];
const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other'];

function flatten(obj, prefix = '', out = {}) {
  for (const [key, value] of Object.entries(obj)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flatten(value, keyPath, out);
    } else {
      out[keyPath] = value;
    }
  }
  return out;
}

function hasKey(flat, key) {
  if (key in flat) return true;
  return PLURAL_SUFFIXES.some((suffix) => `${key}${suffix}` in flat);
}

function loadLocale(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const commonJs = source.replace(/export\s+default\s+/, 'module.exports = ');
  const sandbox = { module: { exports: {} } };
  vm.runInNewContext(commonJs, sandbox, { filename: filePath });
  return sandbox.module.exports;
}

function loadLocales(dir = LOCALES_DIR) {
  const locales = {};
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.js')) continue;
    locales[path.basename(file, '.js')] = flatten(loadLocale(path.join(dir, file)));
  }
  return locales;
}

/**
 * @param {Record<string, Record<string, unknown>>} locales flattened locales keyed by code
 * @returns {Record<string, { total: number, covered: number, missing: string[] }>}
 */
function computeCoverage(locales) {
  const reference = locales.en;
  const referenceKeys = Object.keys(reference);
  const report = {};
  for (const [code, flat] of Object.entries(locales)) {
    const missing = referenceKeys.filter((key) => !hasKey(flat, key));
    report[code] = {
      total: referenceKeys.length,
      covered: referenceKeys.length - missing.length,
      missing,
    };
  }
  return report;
}

/**
 * Per-namespace coverage for one locale.
 *
 * @param {Record<string, unknown>} reference flattened English locale
 * @param {Record<string, unknown>} flat flattened locale under test
 * @returns {Record<string, { total: number, covered: number, missing: number }>}
 */
function computeNamespaceCoverage(reference, flat) {
  const namespaces = {};
  for (const key of Object.keys(reference)) {
    const namespace = key.split('.')[0];
    if (!namespaces[namespace]) namespaces[namespace] = { total: 0, covered: 0, missing: 0 };
    namespaces[namespace].total += 1;
    if (hasKey(flat, key)) {
      namespaces[namespace].covered += 1;
    } else {
      namespaces[namespace].missing += 1;
    }
  }
  return namespaces;
}

/**
 * @param {Record<string, Record<string, unknown>>} locales flattened locales keyed by code
 * @returns {Record<string, Record<string, { total: number, covered: number, missing: number }>>}
 */
function computeNamespaceReport(locales) {
  const reference = locales.en;
  const report = {};
  for (const [code, flat] of Object.entries(locales)) {
    report[code] = computeNamespaceCoverage(reference, flat);
  }
  return report;
}

/**
 * @returns {string[]} human-readable failures; empty when coverage passes
 */
function checkCoverage(report, baseline) {
  const failures = [];
  for (const [code, entry] of Object.entries(report)) {
    if (code === 'en') continue;
    if (REQUIRED_FULL_COVERAGE.includes(code) && entry.missing.length > 0) {
      failures.push(`${code} must be 100% covered but is missing ${entry.missing.length} keys (e.g. ${entry.missing[0]})`);
      continue;
    }
    const parentMissing = entry.missing.filter((key) => PARENT_FACING_NAMESPACES.includes(key.split('.')[0]));
    if (parentMissing.length > 0) {
      failures.push(`${code} is missing ${parentMissing.length} parent-facing keys (e.g. ${parentMissing[0]}); these namespaces must be 100% covered`);
      continue;
    }
    const requiredMissing = entry.missing.filter((key) => REQUIRED_NAMESPACES.includes(key.split('.')[0]));
    if (requiredMissing.length > 0) {
      failures.push(`${code} is missing ${requiredMissing.length} keys in required namespaces (e.g. ${requiredMissing[0]}); these namespaces must be 100% covered`);
      continue;
    }
    const allowed = baseline[code];
    if (allowed === undefined) {
      failures.push(`${code} has no entry in scripts/i18n-coverage-baseline.json`);
    } else if (entry.missing.length > allowed) {
      failures.push(`${code} is missing ${entry.missing.length} keys, above its baseline of ${allowed}`);
    }
  }
  return failures;
}

/**
 * The baseline is a ratchet: it may only move downwards. Returns the tightened
 * baseline plus the locales whose recorded allowance is now too loose.
 *
 * @returns {{ baseline: Record<string, number>, tightened: string[] }}
 */
function tightenBaseline(report, baseline) {
  const next = { ...baseline };
  const tightened = [];
  for (const [code, entry] of Object.entries(report)) {
    if (code === 'en') continue;
    const allowed = baseline[code];
    if (allowed === undefined) continue;
    if (entry.missing.length < allowed) {
      next[code] = entry.missing.length;
      tightened.push(code);
    }
  }
  return { baseline: next, tightened };
}

/**
 * Keys present in the reference locale that are missing in at least one locale.
 *
 * @returns {{ key: string, missingIn: string[] }[]}
 */
function findNewKeysMissing(report, referenceKeys) {
  const rows = [];
  for (const key of referenceKeys) {
    const missingIn = Object.entries(report)
      .filter(([code, entry]) => code !== 'en' && entry.missing.includes(key))
      .map(([code]) => code);
    if (missingIn.length > 0) rows.push({ key, missingIn });
  }
  return rows;
}

function formatNewKeysReport(rows) {
  if (rows.length === 0) return 'new keys in this PR missing in 0 locales';
  const lines = [`new keys in this PR missing in ${rows.length} locales`];
  for (const row of rows) {
    lines.push(`  ${row.key} — missing in ${row.missingIn.length} locales (${row.missingIn.join(', ')})`);
  }
  return lines.join('\n');
}

function formatNamespaceReport(namespaceReport, locales) {
  const lines = ['namespace  locale  covered  total  coverage'];
  for (const code of locales) {
    const namespaces = namespaceReport[code] || {};
    for (const [namespace, entry] of Object.entries(namespaces)) {
      const pct = entry.total === 0 ? '100.0' : ((entry.covered / entry.total) * 100).toFixed(1);
      lines.push(
        `${namespace.padEnd(9)}  ${code.padEnd(6)}  ${String(entry.covered).padStart(7)}  ${String(entry.total).padStart(5)}  ${pct.padStart(6)}%`
      );
    }
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const args = { locale: null, newKeys: false, tighten: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--locale') {
      args.locale = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--locale=')) {
      args.locale = arg.slice('--locale='.length);
    } else if (arg === '--new-keys') {
      args.newKeys = true;
    } else if (arg === '--tighten') {
      args.tighten = true;
    }
  }
  return args;
}

function formatReport(report) {
  const lines = ['locale  covered  total  coverage'];
  for (const [code, entry] of Object.entries(report)) {
    const pct = ((entry.covered / entry.total) * 100).toFixed(1);
    lines.push(`${code.padEnd(7)} ${String(entry.covered).padStart(7)}  ${String(entry.total).padStart(5)}  ${pct.padStart(6)}%`);
  }
  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const locales = loadLocales();
  const report = computeCoverage(locales);
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));

  const selected = args.locale ? [args.locale] : Object.keys(report);
  if (args.locale && !report[args.locale]) {
    console.error(`unknown locale: ${args.locale}`);
    process.exit(1);
  }

  const scopedReport = {};
  for (const code of selected) scopedReport[code] = report[code];

  console.log(formatReport(scopedReport));

  const namespaceReport = computeNamespaceReport(locales);
  const namespaceSummary = formatNamespaceReport(namespaceReport, selected);
  console.log(`\n${namespaceSummary}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## i18n coverage\n\n\`\`\`\n${namespaceSummary}\n\`\`\`\n`
    );
  }

  if (args.newKeys) {
    const rows = findNewKeysMissing(scopedReport, Object.keys(locales.en));
    console.log(`\n${formatNewKeysReport(rows)}`);
  }

  const failures = checkCoverage(scopedReport, baseline);
  if (failures.length > 0) {
    console.error('\ni18n coverage check failed:');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }

  const { baseline: tightened, tightened: improved } = tightenBaseline(scopedReport, baseline);
  if (improved.length > 0) {
    if (args.tighten) {
      fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(tightened, null, 2)}\n`);
      console.log(`\nTightened baseline for: ${improved.join(', ')}`);
    } else {
      console.error(
        `\nBaseline is stale for ${improved.join(', ')}; run with --tighten to ratchet it downwards.`
      );
      process.exit(1);
    }
  }

  console.log('\ni18n coverage check passed.');
}

if (require.main === module) {
  main();
}

module.exports = {
  flatten,
  loadLocale,
  loadLocales,
  computeCoverage,
  computeNamespaceCoverage,
  computeNamespaceReport,
  checkCoverage,
  tightenBaseline,
  findNewKeysMissing,
  formatReport,
  formatNamespaceReport,
  formatNewKeysReport,
  parseArgs,
  REQUIRED_NAMESPACES,
};
