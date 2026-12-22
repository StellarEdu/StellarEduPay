'use strict';

/**
 * Module integrity guard (#1918, #1919, #1920).
 *
 * The backend failed to boot because files were truncated by bad merges, one
 * file was declared twice, and some modules were required but never committed.
 * These checks fail by name when a file no longer compiles, when a relative
 * require points at nothing, or when app.js mounts a router twice.
 *
 * KNOWN_UNRESOLVED lists requires that already pointed at missing files when
 * this guard was added. It is a debt list, not a waiver: remove an entry when
 * its module is restored, and any new unresolved require fails this test.
 */

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src');

// #2232: the KNOWN_UNRESOLVED debt list has been retired. Every relative
// require under backend/src must resolve; there is no allow-list.

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

function resolves(fromFile, request) {
  const target = path.normalize(path.join(path.dirname(fromFile), request));
  return [target, `${target}.js`, `${target}.json`, path.join(target, 'index.js')]
    .some((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

describe('backend/src module integrity (#1918)', () => {
  const files = walk(SRC);
  const requirePattern = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

  it('finds source files to check', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it.each(files.map((f) => [path.relative(SRC, f), f]))('%s compiles', (_name, file) => {
    // new Function parses the body without running it, so this catches truncated
    // or otherwise malformed files without loading their dependencies.
    expect(() => new Function(fs.readFileSync(file, 'utf8'))).not.toThrow();
  });

  it('has no relative require that resolves to nothing', () => {
    const unresolved = [];
    for (const file of files) {
      const rel = path.relative(SRC, file);
      for (const match of fs.readFileSync(file, 'utf8').matchAll(requirePattern)) {
        if (resolves(file, match[1])) continue;
        unresolved.push(`${rel} -> ${match[1]}`);
      }
    }
    expect(unresolved).toEqual([]);
  });
});

describe('backend/src boot integrity (#2232)', () => {
  const files = walk(SRC);

  // Load-time failures (for example router.get(path, undefined)) only show up
  // when a module is actually required, so require every source file with the
  // database and Redis mocked out.
  it('requires every source file without throwing', () => {
    const failures = [];

    jest.isolateModules(() => {
      jest.doMock('mongoose', () => {
        const model = () => ({});
        return {
          connect: jest.fn().mockResolvedValue(undefined),
          disconnect: jest.fn().mockResolvedValue(undefined),
          connection: { on: jest.fn(), once: jest.fn(), close: jest.fn() },
          model,
          Schema: class Schema {},
          Types: { ObjectId: class ObjectId {} },
        };
      });
      jest.doMock('ioredis', () => {
        const Redis = jest.fn(() => ({
          on: jest.fn(),
          once: jest.fn(),
          get: jest.fn().mockResolvedValue(null),
          set: jest.fn().mockResolvedValue('OK'),
          del: jest.fn().mockResolvedValue(1),
          quit: jest.fn().mockResolvedValue('OK'),
          disconnect: jest.fn(),
        }));
        Redis.Cluster = Redis;
        return Redis;
      });
      jest.doMock('redis', () => ({
        createClient: jest.fn(() => ({
          on: jest.fn(),
          connect: jest.fn().mockResolvedValue(undefined),
          get: jest.fn().mockResolvedValue(null),
          set: jest.fn().mockResolvedValue('OK'),
          quit: jest.fn().mockResolvedValue(undefined),
        })),
      }));

      for (const file of files) {
        const rel = path.relative(SRC, file);
        if (rel.endsWith('.test.js') || rel.includes(`${path.sep}__tests__${path.sep}`)) continue;
        try {
          require(file);
        } catch (error) {
          failures.push(`${rel}: ${error && error.message ? error.message : String(error)}`);
        }
      }
    });

    expect(failures).toEqual([]);
  });
});

describe('app.js router mounting (#1919)', () => {
  const app = fs.readFileSync(path.join(SRC, 'app.js'), 'utf8');

  it('declares internalRoutes exactly once', () => {
    expect(app.match(/const internalRoutes = require\('\.\/routes\/internalRoutes'\);/g)).toHaveLength(1);
  });

  it('mounts /api/internal exactly once', () => {
    expect(app.match(/app\.use\('\/api\/internal', internalRoutes\);/g)).toHaveLength(1);
  });

  it('mounts /api/public-config exactly once (#2248)', () => {
    expect(app.match(/app\.use\('\/api\/public-config', publicConfigRoutes\);/g)).toHaveLength(1);
  });

  it('never mounts the same router twice (#2248)', () => {
    const mounts = [...app.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*([A-Za-z_$][\w$]*)\s*\)/g)];
    const seen = new Map();
    for (const [, mountPath, router] of mounts) {
      const key = `${mountPath} -> ${router}`;
      seen.set(key, (seen.get(key) || 0) + 1);
    }
    const duplicates = [...seen.entries()].filter(([, count]) => count > 1).map(([key]) => key);
    expect(duplicates).toEqual([]);
  });
});
