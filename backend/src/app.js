'use strict';

require('dotenv').config();
// #1829: resolve <SECRET>_FILE references before tracing/config/any module reads env.
require('./config/secrets').resolveFileSecrets();
// #1636: OpenTelemetry must start before express/mongoose/ioredis are required
// so auto-instrumentation can patch them. No-op unless OTEL_TRACING_ENABLED=true.
require('./tracing').initTracing();
const config = require('./config');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const mongoose = require('mongoose');

// ── Suppress verbose third-party logging in development ──────────────────────
// Prevent noise from ioredis reconnect attempts, Mongoose debug info, etc.
// when LOG_LEVEL=info (the development default).
if (process.env.NODE_ENV !== 'production') {
  // Suppress ioredis verbose logging (connection/reconnection attempts)
  // `debug` is a devDependency and is only needed outside production. Guard the
  // require so a boot never crashes if it is absent (issue #1928); its absence
  // only means the ioredis noise is not suppressed.
  try {
    require('debug').disable('*');
  } catch {
    // debug not installed — leave ioredis logging as-is.
  }

  // Suppress Mongoose debug output
  mongoose.set('debug', false);
}

// NOTE (#1954): do NOT enable mongoose.set('sanitizeFilter', true) globally.
// It rewrites every internal operator filter ($ne/$in/$gte/$lt/$exists) into a
// literal $eq wrapper at exec() time, which throws CastError (or silently
// matches nothing) for the queries this app writes itself. Operator injection
// is instead blocked by the sanitizeInput middleware mounted below, which
// rejects $-prefixed or dotted keys in req.body/req.query/req.params.

const studentRoutes = require('./routes/studentRoutes');
const payLinkRoutes = require('./routes/payLinkRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const feeRoutes = require('./routes/feeRoutes');
const reportRoutes = require('./routes/reportRoutes');
const schoolRoutes = require('./routes/schoolRoutes');
const reminderRoutes = require('./routes/reminderRoutes');
const disputeRoutes = require('./routes/disputeRoutes');
const sourceValidationRuleRoutes = require('./routes/sourceValidationRuleRoutes');
const receiptsRoutes = require('./routes/receiptsRoutes');
const feeAdjustmentRoutes = require('./routes/feeAdjustmentRoutes');
const emailDeliveryRoutes = require('./routes/emailDeliveryRoutes');
const emailProviderWebhookRoutes = require('./routes/emailProviderWebhookRoutes');
const adminRoutes = require('./routes/adminRoutes');
const authRoutes = require('./routes/authRoutes');
const internalRoutes = require('./routes/internalRoutes');
const emailRoutes = require('./routes/emailRoutes');
const metricsRoute = require('./routes/metricsRoute');
const webhookEndpointRoutes = require('./routes/webhookEndpointRoutes');
const webhookDeliveryRoutes = require('./routes/webhookDeliveryRoutes');
const paymentPlanRoutes = require('./routes/paymentPlanRoutes');
const auditRoutes = require('./routes/auditRoutes');
const superAdminRoutes = require('./routes/superAdminRoutes');
const cspReportRoutes = require('./routes/cspReportRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const userRoutes = require('./routes/userRoutes');
const academicPeriodRoutes = require('./routes/academicPeriodRoutes');
const anchorRoutes = require('./routes/anchorRoutes');
const parentPortalRoutes = require('./routes/parentPortalRoutes');
const claimableBalanceRoutes = require('./routes/claimableBalanceRoutes');
const publicConfigRoutes = require('./routes/publicConfigRoutes');
const retryQueueRoutes = require('./routes/retryQueueRoutes');

const { registerPaymentSavedSubscribers } = require('./services/paymentSavedSubscribers');
const { startPolling } = require('./services/transactionPollingService');
const { startStreaming } = require('./services/horizonStreamingService');
const retrySelector = require('./services/retryServiceSelector');
const { startConsistencyScheduler, stopConsistencyScheduler } = require('./services/consistencyScheduler');
const { startReminderScheduler, stopReminderScheduler } = require('./services/reminderService');
const { startPiiAnonymizationScheduler, stopPiiAnonymizationScheduler } = require('./services/piiAnonymizationScheduler');
const { startWorker: startTxQueueWorker } = require('./services/transactionQueueService');
const { startSessionCleanupScheduler, stopSessionCleanupScheduler } = require('./services/sessionCleanupService');
const { startReconciliationScheduler, stopReconciliationScheduler } = require('./services/reconciliationService');
const { startStuckPaymentReconciliationScheduler, stopStuckPaymentReconciliationScheduler } = require('./services/stuckPaymentReconciliation');
const { startAuditLogCleanupScheduler, stopAuditLogCleanupScheduler } = require('./services/auditLogCleanupService');
const { startMetricsRollupScheduler, stopMetricsRollupScheduler } = require('./services/metricsRollupService');
const { startWebhookRetryScheduler, stopWebhookRetryScheduler } = require('./services/webhookRetryScheduler');
const { startOutboxDispatcher } = require('./services/outboxDispatcher');
const { startReconciliationReportScheduler, stopReconciliationReportScheduler } = require('./services/reconciliationReportScheduler');
const { startWalletHealthScheduler, stopWalletHealthScheduler } = require('./services/walletHealthScheduler');
const { startJobRecoveryScheduler, stopJobRecoveryScheduler } = require('./services/jobRecoveryScheduler');
const { startDisputeSlaScheduler, stopDisputeSlaScheduler } = require('./services/disputeNotificationService');
const { startWorker: startReportQueueWorker } = require('./services/reportQueueService');
require('./queue/transactionQueue');
const { closeRedisClients } = require('./config/redisClient');
const { initializeRetryQueue, setupMonitoring } = require('./config/retryQueueSetup');
const { notFoundHandler, globalErrorHandler } = require('./middleware/errorHandler');
const { requestLogger } = require('./middleware/requestLogger');
const { createConcurrentRequestMiddleware } = require('./middleware/concurrentRequestHandler');
const { requireAdminAuth } = require('./middleware/auth');
const { jsonDepthGuard, deduplicateQueryParams } = require('./middleware/sanitizeRequest');
const { sanitizeInput } = require('./middleware/sanitizeInput');
const { runConsistencyCheck } = require('./controllers/consistencyController');
const {
  healthCheck,
  healthLive,
  healthReady,
  version: versionInfo,
  startHorizonHealthCache,
  stopHorizonHealthCache,
} = require('./controllers/healthController');
const { setupEnforceConsoleErrorLogging } = require('./errorHandling');
const logger = require('./utils/logger');
const { startHeapMonitoring } = require('./utils/heapMonitoring');
const { validateMetricsTokenOnStartup } = require('./middleware/metricsAuth');

// ── Startup security checks ───────────────────────────────────────────────────
// Validate METRICS_BEARER_TOKEN before the server binds. In production, an
// insecure or missing token causes a fatal exit so the /metrics endpoint is
// never exposed without authentication.
try {
  validateMetricsTokenOnStartup();
} catch (err) {
  console.error(`[FATAL] ${err.message}`);
  process.exit(1);
}

// Email bounce/complaint webhook must never fail open in production (#1537).
require('./controllers/emailWebhookController').checkEmailWebhookConfigOnStartup();

const cookieParser = require('cookie-parser');
const { parseAllowedOrigins } = require('./utils/corsOrigins');

const allowedOrigins = parseAllowedOrigins();

const app = express();

// Trust the number of proxy hops configured via TRUSTED_PROXY_HOPS (default: 1).
// This ensures Express derives req.ip from the correct X-Forwarded-For entry
// rather than trusting client-supplied headers, which would allow rate-limit bypass.
// Reuses config's already-validated value instead of re-parsing process.env
// directly, so a malformed TRUSTED_PROXY_HOPS fails fast at config load
// (see config/index.js) instead of silently becoming NaN here.
app.set('trust proxy', config.TRUSTED_PROXY_HOPS);

// Issue #1524: Prevent query-string operator injection like ?field[$ne]=value
// by only parsing simple string and array values, not nested objects.
// Nested operators like [$ne], [$regex], etc. become literal strings that fail
// validation, preventing filter bypass attacks.
app.set('query parser', 'simple');

// Request logging is handled by the structured requestLogger middleware
// (see middleware/requestLogger.js) which provides PII redaction, query
// string stripping, and IP hashing. Morgan is removed to avoid duplicate
// logging and PII leakage.
app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  // Issue #1584: Include every request header the API reads so that browser
  // preflight (OPTIONS) succeeds for cross-origin requests.
  //
  // X-School-Slug  — accepted by resolveSchool and required by MFA setup
  //                  (mfaController returns 400 MISSING_SCHOOL_SLUG without it)
  // X-Correlation-ID / X-Request-ID — client-generated tracing headers used by
  //                  requestLogger and correlationId utils for end-to-end tracing
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-School-ID',
    'X-School-Slug',
    'Idempotency-Key',
    'X-Correlation-ID',
    'X-Request-ID',
    // #1637: parent portal magic-link token (never sent in the query string)
    'X-Parent-Token',
    // #2171: short-lived step-up token from POST /api/auth/step-up
    'X-Step-Up',
    // #2170: signed pay-link token, the pay context for /api/anchor
    'X-Pay-Link-Token',
  ],
  // Issue #1584: Expose response headers so the browser JS can read them.
  // Rate-limit headers let the frontend back off gracefully; correlation IDs
  // allow client-side tracing to be linked to server-side logs.
  exposedHeaders: [
    'Retry-After',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'X-Correlation-ID',
    'X-Request-ID',
  ],
  credentials: true,
}));
app.use(cookieParser());
// The backend serves only JSON API responses — no HTML, scripts, or styles.
// CSP directives for HTML content (scriptSrc, styleSrc, imgSrc, etc.) are
// irrelevant here and have been removed. The frontend (Next.js) owns those.
// We keep only the directives that are meaningful for an API endpoint.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
      reportUri: ['/api/csp-report'],
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));
// Issue #2015 — no global `verify` hook: capturing req.rawBody for every
// request kept a full copy of each body in memory (including bulk imports).
// Signature-verifying webhook routes capture the raw bytes themselves with a
// route-level express.json({ verify }) — see routes/emailRoutes.js.
// Issue #2240 — the bulk student import route mounts its own JSON parser with
// the larger BULK_IMPORT_BODY_SIZE limit, so the global parser must skip it
// (otherwise the 10kb global limit rejects the payload before the route runs).
const globalJsonParser = express.json({ limit: config.MAX_BODY_SIZE });
const BULK_IMPORT_PATH = '/api/students/bulk';
app.use((req, res, next) => {
  if (req.path === BULK_IMPORT_PATH) {
    return next();
  }
  return globalJsonParser(req, res, next);
});
app.use(requestLogger());

// ── Cache-Control: default-deny for every /api/* response (#2201) ─────────────
// Every API response is non-cacheable by default so shared proxies, CDNs and
// browser disk caches never retain tokens, user lists, analytics, admin data
// or any other sensitive JSON. Only genuinely public, non-personal endpoints
// opt in to caching via PUBLIC_CACHE_PATHS below.
const PUBLIC_CACHE_PATHS = [
  /^\/api\/public-config(?:\/|$)/,
  /^\/api\/version(?:\/|$)/,
  // Public school list (GET /api/schools) — no personal data.
  /^\/api\/schools\/?$/,
];
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) {
    return next();
  }
  if (PUBLIC_CACHE_PATHS.some((re) => re.test(req.path))) {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.setHeader('Vary', 'Accept-Encoding, Origin');
  } else {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});

// ── JSON depth / array-bomb guard + query-param de-pollution ──────────────────
app.use(jsonDepthGuard);
app.use(deduplicateQueryParams);

// ── Operator-injection guard (#1954, replaces global sanitizeFilter) ──────────
// Rejects $-prefixed or dotted keys in req.body, req.query and req.params with
// a 400 before any router sees them. Mounted globally so every route is covered.
app.use(sanitizeInput);

const concurrentMiddleware = createConcurrentRequestMiddleware({
  circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 30000, halfOpenSuccessThreshold: 2 },
  queue: { maxConcurrent: 50, maxSize: 1000, defaultTimeoutMs: 30000 },
  rateLimit: { windowMs: 60000, maxRequests: 100 },
  deduplicationTtlMs: 60000,
});
// ── Health probes (#2011) ─────────────────────────────────────────────────────
// Mounted ahead of the rate limiter, the request queue and maintenanceMode so a
// saturated pod still answers liveness (and is not killed) and readiness can
// report not_ready (so it is taken out of rotation instead of restarted).
// /health/live performs no I/O; /health and /health/ready do their own checks.
app.get('/health', healthCheck);
app.get('/health/live', healthLive);
app.get('/health/ready', healthReady);

// ── Metrics ───────────────────────────────────────────────────────────────────
// Mounted before the rate-limiter so Prometheus scrapes are never throttled.
app.use('/metrics', metricsRoute);

// Issue #1792 — unauthenticated runtime config read on every frontend page load
// (TestnetBanner network-mismatch guard), so it is mounted before the rate limiter.
app.use('/api/public-config', publicConfigRoutes);

app.use(concurrentMiddleware.rateLimiter((req) => req.ip));
app.use(concurrentMiddleware.requestQueue());

// ── Maintenance mode ───────────────────────────────────────────────────────────
// Global maintenance mode check. Per-school maintenance mode is enforced inside
// schoolContext.js after tenant resolution.
const { maintenanceMode } = require('./middleware/maintenanceMode');
app.use(maintenanceMode);

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/api/schools', schoolRoutes);
app.use('/api/students', studentRoutes);
// #1937 — signed pay links: POST /api/students/:id/pay-link[/revoke] and public GET /api/pay/:token
app.use('/api', payLinkRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/fees', feeRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/reminders', reminderRoutes);
app.use('/api/disputes', disputeRoutes);
app.use('/api/source-rules', sourceValidationRuleRoutes);
app.use('/api/receipts', receiptsRoutes);
app.use('/api/fee-adjustments', feeAdjustmentRoutes);
app.use('/api/email-deliveries', emailDeliveryRoutes);
app.use('/api/email-provider-webhook', emailProviderWebhookRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/internal', internalRoutes);
app.use('/api/webhook-endpoints', webhookEndpointRoutes);
app.use('/api/webhook-deliveries', webhookDeliveryRoutes);
app.use('/api/email', emailRoutes);
app.use('/api/payment-plans', paymentPlanRoutes);
app.use('/api/audit', auditRoutes);
// Issue #1575 — alias /api/audit-logs → /api/audit for one release so
// integrators following the old API spec docs get a 200 with a Deprecation
// header rather than a hard 404.  Remove this alias in the next major version.
app.use('/api/audit-logs', (req, res, next) => {
  res.set('Deprecation', 'true');
  res.set('Link', '</api/audit>; rel="successor-version"');
  next();
}, auditRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/superadmin', superAdminRoutes);
app.use('/api/csp-report', cspReportRoutes);
app.use('/api', userRoutes);
app.use('/api/academic-periods', academicPeriodRoutes);
app.use('/api/anchor', anchorRoutes);
app.use('/api/parent', parentPortalRoutes);
app.use('/api/claimable-balances', claimableBalanceRoutes);
// #1583 / #1593 / #1592: these routers document themselves as mounted here
// but the mounts were lost in a merge; restored as part of #1632 so every
// route in docs/openapi.json is actually reachable.
// NOTE: /api/public-config is mounted earlier (before the rate limiter) — see #2248.
app.use('/api/retry-queue', retryQueueRoutes);
app.get('/api/consistency', requireAdminAuth, runConsistencyCheck);
app.get('/api/version', versionInfo);

// Issue #671: OpenAPI/Swagger documentation
try {
  const swaggerSpecs = require('./config/swagger');

  // Swagger UI — defaults to enabled outside production, but can be
  // explicitly toggled via SWAGGER_ENABLED (e.g. to turn it on for a
  // staging/UAT environment that runs with NODE_ENV=production).
  const swaggerEnabled = process.env.SWAGGER_ENABLED !== undefined
    ? process.env.SWAGGER_ENABLED === 'true'
    : process.env.NODE_ENV !== 'production';

  // Issue #1541: the raw OpenAPI document maps every route, including admin
  // endpoints. It is only public when Swagger is enabled; otherwise (the
  // production default) it requires admin authentication.
  const sendSpecs = (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.json(swaggerSpecs);
  };
  if (swaggerEnabled) {
    app.get('/api/docs.json', sendSpecs);
    const swaggerUi = require('swagger-ui-express');
    app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpecs, {
      swaggerOptions: {
        url: '/api/docs.json',
      },
    }));
  } else {
    app.get('/api/docs.json', requireAdminAuth, sendSpecs);
  }
} catch (err) {
  logger.warn('Swagger documentation not available', { error: err.message });
}

// ── Error handling ────────────────────────────────────────────────────────────
app.use(notFoundHandler);
app.use(globalErrorHandler);

// ── Database + service startup ────────────────────────────────────────────────
const { connect: connectDatabase } = require('./config/database');
// Connection options are configured in config/database.js with explicit pool sizing,
// timeouts, and majority write concern for financial data durability.

connectDatabase().then(async () => {
  // Resolve the signer master key from the configured secrets provider
  // (issue #1386) before anything might need to sign a transaction. A no-op
  // when SIGNER_KEY_SOURCE is unset — signerKeyManager then reads
  // SIGNER_MASTER_KEY directly, as before.
  const { initializeMasterKey } = require('./utils/signerKeyManager');
  try {
    await initializeMasterKey();
  } catch (err) {
    logger.error('[Startup] Failed to resolve signer master key from SIGNER_KEY_SOURCE', { error: err.message });
    throw err;
  }

  // Start heap monitoring to detect memory leaks early
  startHeapMonitoring();

  // Seed default system config entries on first run
  const SystemConfig = require('./models/systemConfigModel');
  const DEFAULTS = [
    { key: 'maintenanceMode',    value: false },
    { key: 'maxSyncBatchSize',   value: 20 },
    { key: 'reminderEnabled',    value: true },
    { key: 'reminderIntervalMs', value: 86400000 },
  ];
  await Promise.all(
    DEFAULTS.map(({ key, value }) =>
      SystemConfig.findOneAndUpdate({ key }, { $setOnInsert: { key, value } }, { upsert: true })
    )
  );
  logger.info('System config defaults ensured');

  // Reconcile stuck payments on startup
  const { reconcileStuckPayments } = require('./services/stuckPaymentReconciliation');
  try {
    await reconcileStuckPayments();
  } catch (err) {
    logger.error('Stuck payment reconciliation failed on startup', { error: err.message });
  }

  // Recover any pending/processing BullMQ jobs that survived a restart in MongoDB.
  // Retries with exponential backoff while waiting for Redis to become ready
  // (#1381) instead of giving up on the first connection error — a Redis outage
  // at boot would otherwise strand those jobs in MongoDB until the next restart.
  // If Redis never comes up within the retry budget, the leader-only
  // jobRecoveryScheduler below keeps retrying once it does.
  const { recoverPendingJobsWithRetry } = require('./queue/transactionQueue');
  try {
    await recoverPendingJobsWithRetry();
  } catch (err) {
    logger.error('Transaction queue recovery failed on startup', { error: err.message });
  }

  // ── Leader election for singleton schedulers ───────────────────────────────
  // Polling uses per-school distributed locks; the transaction queue worker
  // and retry selector are safe for multi-instance.  All other schedulers run
  // only on the elected leader to prevent N× concurrent execution when scaled.
  const leaderElection = require('./services/leaderElection');

  const startLeaderSchedulers = () => {
    logger.info('[Leader] Starting leader-only schedulers');
    startConsistencyScheduler();
    startReminderScheduler();
    startPiiAnonymizationScheduler();
    startSessionCleanupScheduler();
    startReconciliationScheduler();
    startStuckPaymentReconciliationScheduler();
    startAuditLogCleanupScheduler();
    startWebhookRetryScheduler();
    startReconciliationReportScheduler();
    startWalletHealthScheduler();
    startMetricsRollupScheduler();
    startJobRecoveryScheduler();
    startDisputeSlaScheduler();
  };

  const stopLeaderSchedulers = () => {
    logger.info('[Leader] Stopping leader-only schedulers');
    stopConsistencyScheduler();
    stopReminderScheduler();
    stopPiiAnonymizationScheduler();
    stopSessionCleanupScheduler();
    stopReconciliationScheduler();
    stopStuckPaymentReconciliationScheduler();
    stopAuditLogCleanupScheduler();
    stopWebhookRetryScheduler();
    stopReconciliationReportScheduler();
    stopWalletHealthScheduler();
    stopMetricsRollupScheduler();
    stopJobRecoveryScheduler();
    stopDisputeSlaScheduler();
  };

  leaderElection.register(startLeaderSchedulers, stopLeaderSchedulers);
  await leaderElection.start();

// Always-start services (handle concurrency internally)
   startHorizonHealthCache();
   startPolling();
   startStreaming();
   retrySelector.start();
   startTxQueueWorker();
   registerPaymentSavedSubscribers();
   startOutboxDispatcher();
   startReportQueueWorker();

  // Only initialise BullMQ when Redis is configured
  if (retrySelector.useBullMQ()) {
    try {
      await initializeRetryQueue(app);
      setupMonitoring(60000);
      logger.info('All services initialized successfully');
    } catch (error) {
      // The HTTP server still boots, but the retry/dead-letter pipeline is dead —
      // failed payments would silently never be retried. Fail loudly so the broken
      // state is visible in logs and via /health (retryQueue.status: failed).
      logger.error(
        '[CRITICAL] Retry queue failed to initialize — failed payments will NOT be retried. ' +
        'Investigate Redis/BullMQ connection immediately.',
        { error: error.message }
      );
    }
  } else {
    logger.warn('REDIS_HOST is not configured — using MongoDB retry backend. Rate-limit counters are in-process only and will reset on restart. Set REDIS_HOST for production deployments.');
    logger.info('All services initialized successfully (MongoDB retry backend)');
  }
}).catch((err) => {
  // A permanent DB-connection or startup-initialization failure must never
  // become an unhandled promise rejection (which crashes the process abruptly
  // and, under Jest, kills the whole test run). Log it, and in a real runtime
  // exit non-zero so the orchestrator restarts us. Under tests there is no live
  // database, so we simply log and let the suite continue with mocked models.
  logger.error('[Startup] Database connection or service initialization failed', {
    error: err.message,
  });
  if (process.env.NODE_ENV !== 'test' && !process.env.JEST_WORKER_ID) {
    process.exit(1);
  }
});

// ── Server ────────────────────────────────────────────────────────────────────
const PORT = config.PORT;
const server = require.main === module
  ? app.listen(PORT, () => logger.info(`Server running on port ${PORT}`))
  : { close: (cb) => cb && cb() };

// ── Graceful shutdown ─────────────────────────────────────────────────────────
const {
  setReady,
  isReady,
  isShutdownInProgress,
  drainWorkers,
  notifySSEClients,
  closeQueues,
  stopAcceptingNewWork,
} = require('./services/shutdownManager');

async function shutdown(signal) {
  if (isShutdownInProgress()) {
    logger.warn('Shutdown already in progress — ignoring duplicate signal');
    return;
  }

  logger.info(`Received ${signal} signal — starting graceful shutdown`);

  setReady(false);
  stopHorizonHealthCache();

  const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.SHUTDOWN_TIMEOUT_MS, 10) || 30_000;

  const forceExitTimer = setTimeout(() => {
    logger.error(`Forced exit after ${SHUTDOWN_TIMEOUT_MS}ms shutdown timeout`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  try {
    await stopAcceptingNewWork();
    await drainWorkers();
    await notifySSEClients();
  } catch (err) {
    logger.error('Error during shutdown', { error: err.message });
  }

  // Keep shared clients alive until in-flight requests finish, then close queue
  // resources, Redis, and MongoDB in ownership order.
  server.close(async () => {
    try {
      await closeQueues();
      await closeRedisClients();
      await mongoose.disconnect();
      logger.info('MongoDB disconnected — clean exit');
      await require('./tracing').shutdownTracing();
      clearTimeout(forceExitTimer);
      process.exit(0);
    } catch (err) {
      logger.error('Error closing MongoDB', { error: err.message });
      clearTimeout(forceExitTimer);
      process.exit(1);
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

setupEnforceConsoleErrorLogging();

// Export the Express app as the default so `require('./app')` yields the app
// directly (used by supertest and the server bootstrap). The shutdown readiness
// probe is attached as a property for any consumer that needs it.
app.isReady = isReady;
module.exports = app;
