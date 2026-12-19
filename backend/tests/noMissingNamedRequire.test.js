'use strict';

/**
 * Tests for the export-name extractor behind the local ESLint rule
 * `local/no-missing-named-require` (#2177).
 */

const fs = require('fs');
const path = require('path');
const { exportNames } = require('../eslint-rules/exportNames.cjs');

describe('exportNames()', () => {
  it('reads keys from module.exports = { ... }', () => {
    const { names, open } = exportNames(`
      function a() {}
      const b = 1;
      module.exports = { a, b, c: () => {}, async d() {}, 'e': 1 };
    `);
    expect(open).toBe(false);
    expect([...names].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('reads module.exports.x and exports.x assignments', () => {
    const { names, open } = exportNames(`
      module.exports = { a };
      module.exports.b = 2;
      exports.c = 3;
    `);
    expect(open).toBe(false);
    expect([...names].sort()).toEqual(['a', 'b', 'c']);
  });

  it('ignores braces and exports inside comments and strings', () => {
    const { names } = exportNames(`
      // module.exports.fake = 1;
      const s = "module.exports.alsoFake = {";
      module.exports = { real };
    `);
    expect([...names]).toEqual(['real']);
  });

  it('is open when module.exports is not an object literal', () => {
    expect(exportNames('module.exports = new Thing();').open).toBe(true);
    expect(exportNames('module.exports = router;').open).toBe(true);
  });

  it('is open when the export object contains a spread', () => {
    expect(exportNames('module.exports = { ...other, a };').open).toBe(true);
  });

  it('is open when there are no recognisable exports', () => {
    expect(exportNames('export const a = 1;').open).toBe(true);
  });

  it('knows studentController does not export getStudentsByRole', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/controllers/studentController.js'), 'utf8');
    const { names, open } = exportNames(src);
    expect(open).toBe(false);
    expect(names.has('getAllStudents')).toBe(true);
    expect(names.has('getStudentsByRole')).toBe(false);
  });

  it('studentRoutes no longer imports getStudentsByRole', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/routes/studentRoutes.js'), 'utf8');
    expect(src).not.toMatch(/getStudentsByRole/);
  });
});
