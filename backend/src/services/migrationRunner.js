const fs = require('fs');
const path = require('path');
const Migration = require('../models/migrationModel');

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');

/**
 * Alias map for migrations that were renumbered to resolve duplicate numeric
 * prefixes (#2224). Maps the current version string (basename of the file) to
 * the legacy version string(s) under which the migration may already have been
 * recorded in the `migrations` collection.
 *
 * When deciding whether a migration has already been applied, the runner
 * checks the current version and every alias. If any of them is present the
 * migration is treated as applied and is not run again. Newly applied
 * migrations are always recorded under the current version.
 */
const VERSION_ALIASES = {
  // 032 duplicates
  '032_fix_payment_txhash_indexes': [],
  '032_seed_academic_periods': [],
  // 034 duplicates
  '034_receipt_op_index': [],
  // 035 duplicates
  '035_backfill_monetary_stroops': [],
  // 036 duplicates
  '036_remove_versionless_migration_docs': [],
  // 037 duplicates
  '037_migrate_transaction_hash_to_txhash': [],
  '037_remove_school_legacy_mfa_fields': [],
  // 038 duplicates
  '038_optimize_student_tenant_indexes': [],
};

/**
 * Return every version string that should be considered "applied" for the
 * given migration version: the version itself plus any legacy aliases.
 *
 * @param {string} version
 * @returns {string[]}
 */
function versionsFor(version) {
  const aliases = VERSION_ALIASES[version] || [];
  return [version, ...aliases];
}

/**
 * The native driver Db handle of the application's connection. The caller
 * (scripts/migrate.js, app startup) must have awaited database.connect()
 * first; getConnection() throws a clear error otherwise (#2184).
 */
function getDb() {
  const databaseConfig = require('../config/database');
  return databaseConfig.getConnection().db;
}

/**
 * Run all pending migrations in version order.
 *
 * Distributed locking strategy
 * -----------------------------
 * The unique index on Migration.version is used as an atomic lock.
 * Before running a migration we attempt to insert the document via
 * findOneAndUpdate with upsert:true and $setOnInsert. MongoDB guarantees
 * that only one writer wins the upsert race:
 *
 *   - Winner  (result === null): document did not exist → we own the lock,
 *     run the migration, then mark it complete.
 *   - Loser   (result !== null): document already existed → another instance
 *     already ran or is running this migration, skip it.
 *
 * If the migration throws, the document remains in the collection with
 * status 'locked'. On the next startup the runner will see the existing
 * document and skip it (safe — a failed migration should be fixed and
 * re-deployed, not silently retried). The lockedAt field lets operators
 * identify stuck locks.
 *
 * @param {Function} [_require] - injectable require for testing
 * @param {object} [_db] - injectable database handle for testing
 */
async function runMigrations(_require = require, _db = null) {
  // Fail loudly rather than silently no-op. The migrations directory is a
  // required part of every deployment (it is copied into the production image
  // by backend/Dockerfile). If it is missing here we are almost certainly in a
  // broken build/deploy where migrations would otherwise be skipped without a
  // trace — that must abort the run so the operator notices, not proceed as if
  // there were nothing to apply.
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(
      `[Migration] Migrations directory not found at "${MIGRATIONS_DIR}". ` +
      'The production image must include the migrations/ directory ' +
      '(see backend/Dockerfile). Refusing to continue.'
    );
  }

  // Get database handle if not injected (normal operation)
  const db = _db || getDb();

  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.js'))
    .sort();

  // Two files sharing a numeric prefix (e.g. 036_a.js and 036_b.js) have an
  // order that depends only on filename sorting, and make rollback ambiguous.
  // Refuse to run rather than apply them in an accidental order (#2023).
  const byPrefix = new Map();
  for (const file of files) {
    const prefix = (file.match(/^(\d{3})_/) || [])[1];
    if (!prefix) continue;
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
    byPrefix.get(prefix).push(file);
  }
  const duplicatePrefixes = [...byPrefix.entries()].filter(([, list]) => list.length > 1);
  if (duplicatePrefixes.length > 0) {
    throw new Error(
      '[Migration] Duplicate migration numbers found. Each number must be unique:\n' +
      duplicatePrefixes
        .map(([prefix, list]) => `  • ${prefix}: ${list.join(', ')}`)
        .join('\n')
    );
  }

  // Validate every migration file before running any of them. A missing or
  // mismatched version would cause the runner to silently skip migrations
  // (multiple files sharing version: undefined collapse to one DB document),
  // so we fail the entire run immediately rather than let that happen.
  const validationErrors = [];
  for (const file of files) {
    const migration = _require(path.join(MIGRATIONS_DIR, file));
    const expectedVersion = path.basename(file, '.js');

    if (!migration.version || typeof migration.version !== 'string' || migration.version.trim() === '') {
      validationErrors.push(
        `  • ${file}: missing or empty "version" export ` +
        `(expected version: '${expectedVersion}')`
      );
    } else if (migration.version !== expectedVersion) {
      validationErrors.push(
        `  • ${file}: version mismatch — ` +
        `exported '${migration.version}' but filename requires '${expectedVersion}'`
      );
    }
  }

  if (validationErrors.length > 0) {
    throw new Error(
      '[Migration] One or more migration files fail the export contract. ' +
      'Every migration must export { version, up, down } where version === basename(file, ".js").\n' +
      validationErrors.join('\n')
    );
  }

  for (const file of files) {
    const migration = _require(path.join(MIGRATIONS_DIR, file));

    // If this migration was already applied under a legacy (pre-renumbering)
    // version string, skip it so it is not run a second time (#2224).
    const aliases = versionsFor(migration.version).filter(v => v !== migration.version);
    if (aliases.length > 0) {
      const legacy = await Migration.findOne({ version: { $in: aliases } });
      if (legacy) {
        continue;
      }
    }

    // Atomically claim this migration. $setOnInsert only fires on insert,
    // so if the document already exists the operation is a no-op and returns
    // the existing document (new:false). A null result means we inserted it.
    const existing = await Migration.findOneAndUpdate(
      { version: migration.version },
      { $setOnInsert: { version: migration.version, lockedAt: new Date() } },
      { upsert: true, new: false }
    );

    if (existing !== null) {
      // Document already existed — another instance owns or completed this migration.
      continue;
    }

    // We won the lock — run the migration.
    const logger = require('../utils/logger').child('Migration');
    logger.info(`Running: ${migration.version}`);
    try {
      await migration.up(db);
    } catch (err) {
      // Remove the lock document so the migration is not silently skipped on
      // the next run — the operator must fix the migration and redeploy.
      await Migration.deleteOne({ version: migration.version });
      throw err;
    }
    await Migration.findOneAndUpdate(
      { version: migration.version },
      { $set: { appliedAt: new Date() } }
    );
    logger.info(`Applied: ${migration.version}`);
  }
}

/**
 * Roll back the last applied migration.
 *
 * Finds the most recently applied Migration record, loads the corresponding
 * file, calls its down() function, then removes the record so the migration
 * can be re-applied later.
 *
 * @param {Function} [_require] - injectable require for testing
 * @param {object} [_db] - injectable database handle for testing
 */
async function rollback(_require = require, _db = null) {
  const last = await Migration.findOne({ appliedAt: { $exists: true } })
    .sort({ appliedAt: -1 });

  if (!last) {
    const logger = require('../utils/logger').child('Migration');
    logger.info('Nothing to roll back.');
    return;
  }

  // Get database handle if not injected (normal operation)
  const db = _db || getDb();

  // Find the matching file by version string
  const files = fs.existsSync(MIGRATIONS_DIR)
    ? fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.js'))
    : [];

  const file = files.find(f => {
    const m = _require(path.join(MIGRATIONS_DIR, f));
    return versionsFor(m.version).includes(last.version);
  });

  if (!file) {
    throw new Error(`[Migration] File for version "${last.version}" not found.`);
  }

  const migration = _require(path.join(MIGRATIONS_DIR, file));

  if (typeof migration.down !== 'function') {
    throw new Error(`[Migration] "${last.version}" does not export a down() function.`);
  }

  const logger = require('../utils/logger').child('Migration');
  logger.info(`Rolling back: ${last.version}`);
  await migration.down(db);
  await Migration.deleteOne({ version: last.version });
  logger.info(`Rolled back: ${last.version}`);
}

/**
 * Read-only schema-version check.
 *
 * Used by the backend Deployment's initContainer (and by the readiness path)
 * to verify that the once-per-release migration Job has already applied every
 * migration shipped in this image. It never writes to the database, so it is
 * safe to run in every pod on every rollout and on every HPA scale-out.
 *
 * @param {Function} [_require] - injectable require for testing
 * @param {object} [_db] - injectable database handle for testing
 * @returns {Promise<{ok: boolean, expected: string[], applied: string[], pending: string[]}>}
 */
async function checkSchemaVersion(_require = require, _db = null) {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(
      `[Migration] Migrations directory not found at "${MIGRATIONS_DIR}". ` +
      'The production image must include the migrations/ directory ' +
      '(see backend/Dockerfile). Refusing to continue.'
    );
  }

  // Get database handle if not injected (normal operation)
  const db = _db || getDb();

  const expected = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.js'))
    .sort()
    .map(f => path.basename(f, '.js'));

  const records = await Migration.find({ appliedAt: { $exists: true } })
    .select({ version: 1 })
    .lean();
  const applied = records.map(r => r.version).sort();

  const appliedSet = new Set(applied);
  // A migration counts as applied if its current version or any legacy alias
  // is present in the collection (#2224).
  const pending = expected.filter(
    v => !versionsFor(v).some(alias => appliedSet.has(alias))
  );

  return { ok: pending.length === 0, expected, applied, pending };
}

module.exports = { runMigrations, rollback, checkSchemaVersion, VERSION_ALIASES };
