# Test Suite Layout

This directory contains the root test suite. Backend tests live under `backend/tests/` and run under the backend Jest install (see below).

## Backend tests (`backend/tests/`)

All backend tests run under the **backend Jest install** (`backend/package.json`, Jest 30) with a **single Mongoose copy** (the one resolved from `backend/node_modules`). Do not add backend tests to the root `tests/` tree — the root Jest install uses a different Jest version and a different Mongoose major, which causes model-registration mismatches and "buffering timed out" failures.

### Directory layout

Organise backend tests by layer, mirroring the source tree:

```
backend/tests/
  unit/
    services/
      refundService.test.js
      healthHorizonCache.test.js
    controllers/
      paymentController.test.js
    models/
      user.test.js
    utils/
      moduleIntegrity.test.js
  integration/
    payments/
      refundFlow.test.js
    auth/
      login.test.js
  helpers/
    db.js
    fixtures.js
```

- `unit/services/` — pure unit tests for service modules.
- `unit/controllers/` — unit tests for controllers (request/response mocked).
- `unit/models/` — schema, validation and hook tests.
- `unit/utils/` — helpers, formatters, caches, integrity checks.
- `integration/<domain>/` — tests that exercise routes, middleware and the database together.
- `helpers/` — shared setup (in-memory DB connection, fixtures, factories). Not picked up as test files.

### Naming convention

Name every test file after the module and behaviour it covers:

```
<module>.<behaviour>.test.js
```

Examples:

- `refundService.retriesOnGatewayTimeout.test.js`
- `healthHorizonCache.expiresStaleEntries.test.js`
- `moduleIntegrity.rejectsTamperedManifest.test.js`
- `paymentController.returns400OnInvalidAmount.test.js`

Do **not** name files after issue numbers. Names like `issue-1804-…`, `issue1918-module-integrity.test.js` or `issue2014-healthHorizonCache.test.js` are not allowed.

### Keeping issue traceability

Keep the issue number in the `describe` title (or a comment at the top of the file) instead of the filename:

```js
describe('refundService — retries on gateway timeout (#1804)', () => {
  // ...
});
```

```js
// Regression test for #2014
describe('healthHorizonCache — expires stale entries', () => {
  // ...
});
```

This keeps the file discoverable by module while preserving the link back to the original issue.

### Running backend tests

Run backend tests from the `backend/` directory so they use the backend Jest config and the backend `node_modules`:

```bash
cd backend
npm test
```

Do not run backend tests through the root Jest config.

## Root tests (`tests/`)

The root tree covers frontend-adjacent and cross-cutting tests that do not require the backend Mongoose instance. Follow the same `<module>.<behaviour>.test.js` naming convention and keep issue numbers in `describe` titles.

## Migrating an issue-named test

1. `git mv` the file to the correct layer directory under `backend/tests/` (or `tests/` for root tests).
2. Rename it to `<module>.<behaviour>.test.js`.
3. Move the issue number into the top-level `describe` title or a file comment.
4. Run the suite from the owning package (`cd backend && npm test`, or `npm test` at the root) to confirm it still passes.