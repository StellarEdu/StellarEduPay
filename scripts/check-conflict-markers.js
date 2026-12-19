#!/usr/bin/env node
'use strict';

/**
 * Fail when a tracked source file still contains git merge-conflict markers
 * (#2178, #2179).
 *
 * A bare `=======` line left behind by a half-resolved merge broke the
 * frontend build (pages/disputes.jsx, pages/fees.jsx) and the backend boot
 * (services/anchorService.js). `node --check` only covers `.js` files and
 * Next.js only reports the first file it trips over, so this check scans
 * every tracked file of the relevant types up front.
 *
 * In Markdown a line of `=` characters is a valid setext heading underline,
 * so `.md` files are only flagged for `<<<<<<<` / `>>>>>>>` markers, or a
 * `=======` that sits between them.
 *
 * Usage: node scripts/check-conflict-markers.js
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const PATTERNS = ['*.js', '*.jsx', '*.cjs', '*.mjs', '*.ts', '*.tsx', '*.json', '*.yml', '*.yaml', '*.md'];
const START = /^<{7}( |$)/;
const MID = /^={7}( |$)/;
const END = /^>{7}( |$)/;

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z', '--', ...PATTERNS], { encoding: 'utf8' });
  return out.split('\0').filter(Boolean);
}

function scan(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return []; // deleted in the working tree, a submodule, etc.
  }
  const isMarkdown = file.endsWith('.md');
  const hits = [];
  let inConflict = false;
  text.split(/\r?\n/).forEach((line, i) => {
    if (START.test(line)) {
      inConflict = true;
      hits.push(i + 1);
    } else if (END.test(line)) {
      inConflict = false;
      hits.push(i + 1);
    } else if (MID.test(line) && (!isMarkdown || inConflict)) {
      hits.push(i + 1);
    }
  });
  return hits;
}

function main() {
  let failed = 0;
  for (const file of trackedFiles()) {
    for (const line of scan(file)) {
      failed += 1;
      console.error(`::error file=${file},line=${line}::merge conflict marker`);
      console.error(`${file}:${line}: merge conflict marker`);
    }
  }
  if (failed) {
    console.error(`\nFound ${failed} merge conflict marker(s). Resolve the merge by hand before pushing.`);
    process.exit(1);
  }
  console.log('No merge conflict markers found');
}

if (require.main === module) main();

module.exports = { scan };
