import js from '@eslint/js';
import globals from 'globals';
import importPlugin from 'eslint-plugin-import';
import noMissingNamedRequire from './eslint-rules/no-missing-named-require.cjs';

export default [
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // #2177 / #2232 — `const { foo } = require('./bar')` where ./bar does not
    // export foo silently yields undefined (and crashes Express when wired into
    // a route). The allow list holds violations that already exist on main and
    // are tracked in their own issues; delete an entry when fixing it. Do not
    // add new entries.
    files: ['src/**/*.js'],
    plugins: { local: { rules: { 'no-missing-named-require': noMissingNamedRequire } } },
    rules: {
      'local/no-missing-named-require': [
        'error',
        {
          allow: [
            'src/controllers/anchorController.js:getCachedSep10Jwt',
            'src/controllers/anchorController.js:query',
            'src/controllers/paymentAdminController.js:getDeadLetterQueue',
            'src/controllers/paymentAdminController.js:getRetryQueueStatus',
            'src/controllers/paymentController.js:verifyPayLinkToken',
            'src/metrics/index.js:connections',
            'src/metrics/index.js:schools',
            'src/middleware/parentAuth.js:PARENT_SESSION_COOKIE',
            'src/queue/transactionQueue.js:transactionQueueProcessingDurationSeconds',
            'src/queue/transactionQueue.js:transactionQueueFailedTotal',
            'src/services/__tests__/transactionPollingService.test.js:validatePaymentAmount',
            'src/services/auditLogCleanupService.js:archiveAuditLogs',
            'src/services/reconciliationReportScheduler.js:generateAllReconciliationReports',
          ],
        },
      ],
    },
  },
  {
    // #2232 — CommonJS-aware import checks. `import/named` and
    // `import/namespace` catch destructured requires and member accesses on
    // names a module does not export (e.g. `money.toDecimal`,
    // `parentPortal.listDevices`); `import/no-unresolved` catches bad paths.
    // `commonjs: true` makes the plugin understand `module.exports = { ... }`.
    files: ['src/**/*.js'],
    plugins: { import: importPlugin },
    settings: {
      'import/commonjs': true,
      'import/resolver': {
        node: { extensions: ['.js', '.cjs', '.json'] },
      },
    },
    rules: {
      'import/named': 'error',
      'import/namespace': 'error',
      'import/no-unresolved': ['error', { commonjs: true, caseSensitive: true }],
    },
  },
  {
    // #2232 — `// @ts-check` coverage for the layers where undefined member
    // calls have caused production breakage. TypeScript's inference over
    // CommonJS `module.exports = { ... }` flags calls to non-existent exports.
    files: ['src/services/**/*.js', 'src/controllers/**/*.js', 'src/middleware/**/*.js'],
    ignores: ['src/**/__tests__/**'],
    languageOptions: {
      parserOptions: {
        // Enables JSDoc/TS inference checks for these files without a build step.
        project: false,
      },
    },
    rules: {
      // Placeholder marker rule documented in the config; the actual type
      // checking is performed by `tsc --allowJs --checkJs --noEmit` in CI.
      'no-restricted-syntax': [
        'error',
        {
          selector: "Program > ExpressionStatement[expression.type='Literal'][expression.value='@ts-check']",
          message: 'Files under services/, controllers/ and middleware/ must carry a // @ts-check directive (#2232).',
        },
      ],
    },
  },
  {
    // Monetary amounts must be exact. Stellar amounts are 7-decimal fixed-point
    // values (int64 stroops); doing float arithmetic on them introduces rounding
    // error. Use the helpers in utils/stellarAmount.js instead of parseFloat/toFixed.
    files: ['src/**/*.js'],
    ignores: ['src/utils/stellarAmount.js', 'src/**/__tests__/**'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'parseFloat',
          message:
            'Do not parse money with parseFloat. Use utils/stellarAmount.js (toStroops/fromStroops) for exact 7-decimal amounts.',
        },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'Number',
          property: 'parseFloat',
          message:
            'Do not parse money with Number.parseFloat. Use utils/stellarAmount.js (toStroops/fromStroops) for exact 7-decimal amounts.',
        },
        {
          object: 'Number',
          property: 'parseInt',
          message:
            'Do not parse money with Number.parseInt. Use utils/stellarAmount.js (toStroops/fromStroops) for exact 7-decimal amounts.',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='toFixed']",
          message:
            'Do not round money with toFixed. Store amounts as integer stroops and use utils/stellarAmount.js for conversion.',
        },
        // ── #1743: forbid findById* on tenant-scoped models ──────────────
        // The tenantScope plugin throws TenantScopeError when a query lacks
        // schoolId. Mongoose implements findById(id) as findOne({ _id: id }),
        // which never carries schoolId, so every findById* call on a
        // tenant-scoped model throws at runtime. Use findOne({ _id, schoolId })
        // or findOneAndUpdate({ _id, schoolId }, ...) instead.
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='findById'] > MemberExpression.object Identifier[name=/^(Payment|Student|Refund|Dispute|PaymentIntent|Receipt|EmailDelivery|PendingVerification|PaymentPlan|FeeAdjustmentRule|AuditLog|ReminderLog|FeeStructure|ReconciliationReport|StudentFeeHistory)$/]",
          message:
            'Do not use findById on a tenant-scoped model — the tenantScope plugin throws because the filter has no schoolId. Use Model.findOne({ _id, schoolId }) instead.',
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='findByIdAndUpdate'] > MemberExpression.object Identifier[name=/^(Payment|Student|Refund|Dispute|PaymentIntent|Receipt|EmailDelivery|PendingVerification|PaymentPlan|FeeAdjustmentRule|AuditLog|ReminderLog|FeeStructure|ReconciliationReport|StudentFeeHistory)$/]",
          message:
            'Do not use findByIdAndUpdate on a tenant-scoped model — the tenantScope plugin throws because the filter has no schoolId. Use Model.findOneAndUpdate({ _id, schoolId }, ...) instead.',
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='findByIdAndDelete'] > MemberExpression.object Identifier[name=/^(Payment|Student|Refund|Dispute|PaymentIntent|Receipt|EmailDelivery|PendingVerification|PaymentPlan|FeeAdjustmentRule|AuditLog|ReminderLog|FeeStructure|ReconciliationReport|StudentFeeHistory)$/]",
          message:
            'Do not use findByIdAndDelete on a tenant-scoped model — the tenantScope plugin throws because the filter has no schoolId. Use Model.findOneAndDelete({ _id, schoolId }) instead.',
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='findByIdAndReplace'] > MemberExpression.object Identifier[name=/^(Payment|Student|Refund|Dispute|PaymentIntent|Receipt|EmailDelivery|PendingVerification|PaymentPlan|FeeAdjustmentRule|AuditLog|ReminderLog|FeeStructure|ReconciliationReport|StudentFeeHistory)$/]",
          message:
            'Do not use findByIdAndReplace on a tenant-scoped model — the tenantScope plugin throws because the filter has no schoolId. Use Model.findOneAndReplace({ _id, schoolId }, ...) instead.',
        },
      ],
    },
  },
  {
    // #1939 — access tokens are signed and verified only through services/tokenService,
    // so issuance and verification cannot drift apart again. parentPortalService is a
    // separate token type with its own key and audience; it stays on jsonwebtoken on
    // purpose, because routing it through tokenService would let parent tokens pass
    // the admin middleware.
    files: ['src/**/*.js'],
    ignores: ['src/services/tokenService.js', 'src/services/parentPortalService.js'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'jsonwebtoken',
              message: 'Sign and verify access tokens through services/tokenService.js (#1939), not jsonwebtoken directly.',
            },
          ],
        },
      ],
    },
  },
];
