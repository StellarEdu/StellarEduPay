'use strict';

const client = require('prom-client');

const registry = new client.Registry();

client.collectDefaultMetrics({ register: registry });

// payments_total{status} — queried live from MongoDB on each scrape so the
// count is accurate even after a process restart (counters would reset to 0).
new client.Gauge({
  name: 'payments_total',
  help: 'Number of payments grouped by status',
  labelNames: ['status'],
  registers: [registry],
  async collect() {
    try {
      const Payment = require('../models/paymentModel');
      const counts = await Payment.aggregate([
        { $match: { deletedAt: null } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]);
      this.reset();
      for (const { _id, count } of counts) {
        this.set({ status: _id }, count);
      }
    } catch {
      // DB may not be ready yet — scrape still succeeds with stale/zero values
    }
  },
});

// sync_duration_seconds — recorded per manual sync operation in paymentController
const syncDurationSeconds = new client.Histogram({
  name: 'sync_duration_seconds',
  help: 'Duration of payment sync operations in seconds',
  buckets: [0.5, 1, 2, 5, 10, 30, 60, 120],
  registers: [registry],
});

// payment_processing_duration_seconds — latency of the full payment confirmation
// pipeline from transaction detection to SUCCESS status (recorded in paymentConfirmationStateMachine)
const paymentProcessingDurationSeconds = new client.Histogram({
  name: 'payment_processing_duration_seconds',
  help: 'Duration of payment processing from detection to confirmation in seconds',
  buckets: [0.5, 1, 2, 5, 10, 30, 60, 120],
  registers: [registry],
});

// build_info{version,commit} — constant 1, labelled with the running release
// (#1634), so dashboards can annotate deploys and alert on version skew
// between replicas.
const { getBuildInfo } = require('../utils/buildInfo');
const buildInfoGauge = new client.Gauge({
  name: 'build_info',
  help: 'Build information for the running backend (value is always 1)',
  labelNames: ['version', 'commit', 'node_version'],
  registers: [registry],
});
{
  const { version, commit, node } = getBuildInfo();
  buildInfoGauge.set({ version, commit, node_version: node }, 1);
}

// nodejs_heap_used_ratio — heap utilization ratio from heapMonitoring.js
const nodejsHeapUsedRatio = new client.Gauge({
  name: 'nodejs_heap_used_ratio',
  help: 'Node.js heap usage as a ratio of total heap size (0.0 to 1.0)',
  registers: [registry],
});

// queue_depth{queue} — queried live from BullMQ on each scrape.
// Tracks actionable (non-completed) jobs: waiting + active + delayed.
new client.Gauge({
  name: 'queue_depth',
  help: 'Number of actionable jobs in each BullMQ queue (waiting + active + delayed)',
  labelNames: ['queue'],
  registers: [registry],
  async collect() {
    try {
      const { getQueueStats, getDLQStats } = require('../queue/transactionRetryQueue');
      const [retryResult, dlqResult] = await Promise.allSettled([
        getQueueStats(),
        getDLQStats(),
      ]);

      this.reset();

      if (retryResult.status === 'fulfilled' && retryResult.value?.metrics) {
        const m = retryResult.value.metrics;
        this.set(
          { queue: 'transaction-retry' },
          (m.waiting || 0) + (m.active || 0) + (m.delayed || 0)
        );
      }

      if (dlqResult.status === 'fulfilled' && dlqResult.value?.enabled) {
        const m = dlqResult.value.metrics;
        this.set({ queue: 'transaction-dead-letter' }, m.waiting || 0);
      }
    } catch {
      // Redis may not be configured — scrape still succeeds
    }
  },
});

// queue_failed{queue} — number of jobs currently in the failed state per
// BullMQ queue, plus the dead-letter backlog. Operators alert on any sustained
// growth here: a rising failed count means retries are exhausting, and any
// dead-letter accumulation means jobs need manual inspection (Issue #82).
new client.Gauge({
  name: 'queue_failed',
  help: 'Number of failed/dead-lettered jobs per BullMQ queue',
  labelNames: ['queue'],
  registers: [registry],
  async collect() {
    try {
      const { getQueueStats, getDLQStats } = require('../queue/transactionRetryQueue');
      const [retryResult, dlqResult] = await Promise.allSettled([
        getQueueStats(),
        getDLQStats(),
      ]);

      this.reset();

      if (retryResult.status === 'fulfilled' && retryResult.value?.metrics) {
        this.set({ queue: 'transaction-retry' }, retryResult.value.metrics.failed || 0);
      }

      if (dlqResult.status === 'fulfilled' && dlqResult.value?.enabled) {
        const m = dlqResult.value.metrics;
        // Dead-lettered jobs land as waiting in the DLQ (no DLQ worker drains them).
        this.set({ queue: 'transaction-dead-letter' }, (m.waiting || 0) + (m.failed || 0));
      }
    } catch {
      // Redis may not be configured — scrape still succeeds
    }
  },
});

// sse_connected_clients / sse_active_schools — current SSE fan-out registry
// size on this replica, read live from the SSE service on each scrape.
new client.Gauge({
  name: 'sse_connected_clients',
  help: 'Number of currently connected SSE clients on this replica',
  registers: [registry],
  collect() {
    try {
      const { connections } = require('../services/sseService').getStats();
      this.set(connections);
    } catch {
      // SSE service not loaded — scrape still succeeds
    }
  },
});

new client.Gauge({
  name: 'sse_active_schools',
  help: 'Number of schools with at least one connected SSE client on this replica',
  registers: [registry],
  collect() {
    try {
      const { schools } = require('../services/sseService').getStats();
      this.set(schools);
    } catch {
      // SSE service not loaded — scrape still succeeds
    }
  },
});

// pending_verification_backlog{status} — depth of the Stellar verification
// retry backlog, queried live from MongoDB on each scrape. Operators alert on a
// growing `pending`/`processing` backlog or any `dead_letter` accumulation.
new client.Gauge({
  name: 'pending_verification_backlog',
  help: 'Number of pending verification records grouped by status (pending, processing, resolved, dead_letter)',
  labelNames: ['status'],
  registers: [registry],
  async collect() {
    try {
      const { getBacklogCounts } = require('../services/retryService');
      const counts = await getBacklogCounts();
      this.reset();
      for (const [status, count] of Object.entries(counts)) {
        this.set({ status }, count);
      }
    } catch {
      // DB may not be ready yet — scrape still succeeds
    }
  },
});

const stuckPaymentsGauge = new client.Gauge({
  name: 'stuck_payments',
  help: 'Number of stuck payments awaiting reconciliation',
  registers: [registry],
  async collect() {
    try {
      const { STUCK_PAYMENT_THRESHOLD_MS } = require('../services/stuckPaymentReconciliation');
      const Payment = require('../models/paymentModel');
      // Issue #2002: cross-tenant gauge — must bypass the tenantScope plugin.
      const count = await Payment.countDocuments({
        status: 'SUBMITTED',
        submittedAt: { $lt: new Date(Date.now() - STUCK_PAYMENT_THRESHOLD_MS) },
        deletedAt: null,
      }).bypassTenantScope();
      this.set(count);
    } catch {
      // DB may not be ready yet — scrape still succeeds with stale/zero values
    }
  },
});

// suspicious_payment_flagged{school_id} — counter of payments flagged as
// suspicious by the abnormal-pattern detector, so operators can alert on
// flagged volume per tenant. Incremented in the payment confirmation pipeline.
const suspiciousPaymentFlagged = new client.Counter({
  name: 'suspicious_payment_flagged',
  help: 'Number of payments flagged as suspicious, labelled by school',
  labelNames: ['school_id'],
  registers: [registry],
});

// Issue #1795 — these three metrics were referenced by alert rules and by
// callers (`require('../metrics').receiptGenerationFailuresTotal.inc(...)`)
// but never registered, so the calls threw inside try/catch blocks and the
// alerts could never fire.
const receiptGenerationFailuresTotal = new client.Counter({
  name: 'receipt_generation_failures_total',
  help: 'Number of receipt generation failures, labelled by source',
  labelNames: ['source'],
  registers: [registry],
});

const sendAdminAlertTotal = new client.Counter({
  name: 'send_admin_alert_total',
  help: 'Total number of admin alerts triggered',
  registers: [registry],
});

// Brute-force blocks applied by the auth middleware, by scope (#1950).
// kind="ip" is the whole-IP backstop; kind="credential" is one token from one IP.
const authIpBlocksTotal = new client.Counter({
  name: 'auth_ip_blocks_total',
  help: 'Total number of authentication blocks applied, by kind',
  labelNames: ['kind'],
  registers: [registry],
});

// #2233 — audit writes that failed after all retries. Any increase means the
// compliance audit trail has a gap and must be investigated.
const auditWriteFailuresTotal = new client.Counter({
  name: 'audit_write_failures_total',
  help: 'Total number of audit log writes that failed after all retries',
  registers: [registry],
});

const transactionQueueDepth = new client.Gauge({
  name: 'transaction_queue_depth',
  help: 'Number of actionable (waiting, active, delayed) transaction queue jobs',
  registers: [registry],
});

// Issue #2017 — the TransactionQueueBacklogSustained alert compares
// transaction_queue_depth against transaction_queue_depth_alert_threshold, but
// nothing exported that metric, so the alert could never fire. Export it as a
// gauge set from config at startup (see setTransactionQueueAlertThreshold).
const transactionQueueDepthAlertThreshold = new client.Gauge({
  name: 'transaction_queue_depth_alert_threshold',
  help: 'Configured transaction queue depth at which the backlog alert fires',
  registers: [registry],
});

/**
 * Publish the configured transaction queue alert threshold so the
 * TransactionQueueBacklogSustained alert rule has something to compare against.
 * @param {number} threshold
 */
function setTransactionQueueAlertThreshold(threshold) {
  const value = Number(threshold);
  if (!Number.isFinite(value) || value < 0) return;
  transactionQueueDepthAlertThreshold.set(value);
}

// Payment limit rejections (#1117). Without this there is no signal telling
// operators that the configured limits are being hit often enough to warrant
// adjusting — the limits were previously a control nobody could observe.
// `code` distinguishes AMOUNT_TOO_LOW from AMOUNT_TOO_HIGH: a spike in the
// latter is the fraud/misconfiguration signal worth alerting on.
const paymentLimitTriggeredTotal = new client.Counter({
  name: 'payment_limit_triggered_total',
  help: 'Number of payments rejected by the configured payment limits',
  labelNames: ['school_id', 'asset', 'code'],
  registers: [registry],
});

// Concurrent payment batch metrics — recorded by the concurrentPaymentProcessor
// after each processBatch() call so batch throughput and per-item outcomes are
// observable and alertable.
const paymentBatchTotal = new client.Counter({
  name: 'payment_batch_total',
  help: 'Number of payment batches processed',
  registers: [registry],
});

const paymentBatchItemsTotal = new client.Counter({
  name: 'payment_batch_items_total',
  help: 'Number of payment batch items grouped by outcome',
  labelNames: ['outcome'],
  registers: [registry],
});

const paymentBatchDurationSeconds = new client.Histogram({
  name: 'payment_batch_duration_seconds',
  help: 'Duration of a payment batch in seconds',
  buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120],
  registers: [registry],
});

// http_request_duration_seconds{method,route,status} — recorded per request
// in the requestLogger middleware, which already captures these fields.
const httpRequestDurationSeconds = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

// payment_funnel_total{stage, school_id} — tracks each stage of the payment
// processing funnel: received (tx seen by poller), validated (passes
// amount/memo checks), matched (student found), confirmed (saved to DB).
// CARDINALITY NOTE: school_id label bounded to tenant count; never use studentId or txHash as labels
const paymentFunnelTotal = new client.Counter({
  name: 'payment_funnel_total',
  help: 'Number of payments at each processing stage (received, validated, matched, confirmed)',
  labelNames: ['stage', 'school_id'],
  registers: [registry],
});

// horizon_request_duration_seconds{operation} — latency histogram for outbound
// calls to the Stellar Horizon API. Operations: loadAccount, payments, transactions.
const horizonRequestDurationSeconds = new client.Histogram({
  name: 'horizon_request_duration_seconds',
  help: 'Duration of Horizon API requests in seconds',
  labelNames: ['operation'],
  buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [registry],
});

// horizon_up — 1 when the last Horizon probe succeeded, 0 when it failed (#2013).
// Horizon is NOT part of readiness: an SDF Horizon outage must not mark pods
// NotReady. Alert on `horizon_up == 0` instead.
const horizonUp = new client.Gauge({
  name: 'horizon_up',
  help: 'Whether the last Horizon health probe succeeded (1 = up, 0 = unreachable)',
  registers: [registry],
});

// webhook_delivery_total{outcome} — counts webhook delivery attempts by outcome.
// outcomes: 'success' (HTTP 2xx), 'failure' (error or non-2xx), 'retry' (queued for retry).
const webhookDeliveryTotal = new client.Counter({
  name: 'webhook_delivery_total',
  help: 'Number of webhook delivery attempts grouped by outcome (success, failure, retry)',
  labelNames: ['outcome'],
  registers: [registry],
});

// notification_sent_total{channel} — counts outbound notifications by channel.
// channels: 'email', 'sms', 'whatsapp'. smsService increments 'sms'/'whatsapp'.
const notificationSentTotal = new client.Counter({
  name: 'notification_sent_total',
  help: 'Number of notifications sent grouped by delivery channel (email, sms, whatsapp)',
  labelNames: ['channel'],
  registers: [registry],
});

// ── Coordinated Horizon poll budget (#1124) ─────────────────────────────────
// Polling draws from a single per-cycle request allowance shared across all
// schools, spent in priority order. These expose whether that allowance binds,
// how far the adaptive ceiling has been pulled down by observed 429s, and — the
// SLA-relevant one — the worst staleness any tenant is currently experiencing.
const horizonPollBudgetRemaining = new client.Gauge({
  name: 'horizon_poll_budget_remaining',
  help: 'Horizon request tokens left in the current poll cycle budget',
  registers: [registry],
});

const horizonPollBudgetCeiling = new client.Gauge({
  name: 'horizon_poll_budget_ceiling',
  help: 'Current adaptive per-cycle Horizon request ceiling (AIMD-adjusted)',
  registers: [registry],
});

const horizonPollDeferredSchools = new client.Gauge({
  name: 'horizon_poll_deferred_schools',
  help: 'Number of schools currently deferred because the poll budget was exhausted',
  registers: [registry],
});

// The direct input to the documented max-sync-delay SLA: worst-case delay is
// approximately (this value + 1) x the poll interval.
const horizonPollMaxDeferralCycles = new client.Gauge({
  name: 'horizon_poll_max_deferral_cycles',
  help: 'Highest number of consecutive cycles any single school has been deferred',
  registers: [registry],
});

const horizonPollRequestsTotal = new client.Counter({
  name: 'horizon_poll_requests_total',
  help: 'Total Horizon page requests issued by the transaction poller',
  registers: [registry],
});

const horizonRateLimitedTotal = new client.Counter({
  name: 'horizon_rate_limited_total',
  help: 'Number of Horizon responses observed as HTTP 429 by the poller',
  registers: [registry],
});

const pollingCycleDurationSeconds = new client.Histogram({
  name: 'polling_cycle_duration_seconds',
  help: 'Duration of a complete transaction polling cycle in seconds',
  buckets: [1, 5, 10, 30, 60, 120, 300],
  registers: [registry],
});

// mongodb_connection_state — live mongoose readyState (0=disconnected,
// 1=connected, 2=connecting, 3=disconnecting). Read fresh on each scrape so it
// reflects reality even across reconnect cycles the app never explicitly logs.
const mongoConnectionState = new client.Gauge({
  name: 'mongodb_connection_state',
  help: 'Current MongoDB connection state (0=disconnected, 1=connected, 2=connecting, 3=disconnecting)',
  registers: [registry],
  collect() {
    try {
      const mongoose = require('mongoose');
      this.set(mongoose.connection.readyState);
    } catch {
      // mongoose not loaded — scrape still succeeds
    }
  },
});

// mongodb_connection_errors_total — incremented from the driver's 'error'
// event handler in config/database.js. Connection state alone can't tell a
// clean disconnect from a string of driver errors that never trip readyState.
const mongoConnectionErrorsTotal = new client.Counter({
  name: 'mongodb_connection_errors_total',
  help: 'Total number of MongoDB connection error events emitted by the driver',
  registers: [registry],
});

// backup_last_success_timestamp_seconds — Unix timestamp of the most recent
// successful backup. Updated by POST /api/internal/backup-heartbeat which
// backup.sh calls on success. Initialised to 0 (meaning "never recorded") so
// the BackupNotRun alert fires immediately when the process first starts and no
// heartbeat has arrived yet. See issue #1102.
const backupLastSuccessTimestamp = new client.Gauge({
  name: 'backup_last_success_timestamp_seconds',
  help: 'Unix timestamp of the most recent successful backup (0 = never recorded since process start)',
  registers: [registry],
});

// horizon_unreachable_since_seconds — Unix timestamp of the first Horizon
// poll failure in the current outage (0 = currently reachable). Set by
// transactionPollingService on first failure, cleared on first success. Lets
// the health check and alerting distinguish a transient blip from an outage
// that has persisted since startup. See issue #1340.
const horizonUnreachableSince = new client.Gauge({
  name: 'horizon_unreachable_since_seconds',
  help: 'Unix timestamp when Horizon first became unreachable in the current outage (0 = reachable)',
  registers: [registry],
});

// leader_election_is_leader / leader_election_tenure_seconds — leadership state
// for the singleton schedulers. Without these, a split brain (two replicas both
// holding the lock after a Redis partition) is invisible: it shows up only as
// duplicate reminders and doubled audit events after the fact. Both are read
// from leaderElection on each scrape rather than pushed, so they cannot drift
// out of step with the service's own state. See issue #1378.
const leaderElectionIsLeader = new client.Gauge({
  name: 'leader_election_is_leader',
  help: 'Whether this instance currently holds the scheduler leader lock (1 = leader, 0 = follower)',
  registers: [registry],
  collect() {
    try {
      const leaderElection = require('../services/leaderElection');
      this.set(leaderElection.isLeader() ? 1 : 0);
    } catch {
      // Leader election may not be wired up yet — scrape still succeeds
    }
  },
});

const leaderElectionTenureSeconds = new client.Gauge({
  name: 'leader_election_tenure_seconds',
  help: 'Seconds this instance has continuously held leadership (0 when not the leader)',
  registers: [registry],
  collect() {
    try {
      const leaderElection = require('../services/leaderElection');
      this.set(leaderElection.getTenureSeconds());
    } catch {
      // Leader election may not be wired up yet — scrape still succeeds
    }
  },
});

// last_backup_verification_age_seconds — seconds since the most recent
// successful backup restore-verification (scripts/test-backup-recovery.sh),
// recorded via POST /api/internal/backup-verification-heartbeat. Recomputed
// fresh on every scrape (collect()) since it is an age, not a timestamp.
// A very large sentinel is reported before the first verification ever
// succeeds so the "not verified within 8 days" alert fires immediately.
// See issue #1343.
let _lastBackupVerificationSuccessAt = 0; // unix seconds; 0 = never recorded
const NEVER_VERIFIED_AGE_SECONDS = 30 * 24 * 3600; // sentinel: 30 days
const lastBackupVerificationAgeSeconds = new client.Gauge({
  name: 'last_backup_verification_age_seconds',
  help: 'Seconds since the last successful backup integrity verification (large sentinel if never verified)',
  registers: [registry],
  collect() {
    this.set(
      _lastBackupVerificationSuccessAt
        ? Math.floor(Date.now() / 1000) - _lastBackupVerificationSuccessAt
        : NEVER_VERIFIED_AGE_SECONDS
    );
  },
});

function recordBackupVerificationSuccess(timestampSeconds = Math.floor(Date.now() / 1000)) {
  _lastBackupVerificationSuccessAt = timestampSeconds;
}

// last_backup_restore_test_age_seconds — seconds since the weekly CI job
// (.github/workflows/backup-restore-test.yml) last ran
// scripts/test-backup-recovery.sh successfully, recorded via
// POST /api/internal/backup-restore-test-heartbeat. Recomputed fresh on every
// scrape since it is an age, not a timestamp. A large sentinel is reported
// before the first successful run so the "not run within 8 days" alert fires
// immediately. See issue #1413.
let _lastBackupRestoreTestSuccessAt = 0; // unix seconds; 0 = never recorded
const NEVER_RESTORE_TESTED_AGE_SECONDS = 30 * 24 * 3600; // sentinel: 30 days
const lastBackupRestoreTestAgeSeconds = new client.Gauge({
  name: 'last_backup_restore_test_age_seconds',
  help: 'Seconds since test-backup-recovery.sh last succeeded in CI (large sentinel if never run)',
  registers: [registry],
  collect() {
    this.set(
      _lastBackupRestoreTestSuccessAt
        ? Math.floor(Date.now() / 1000) - _lastBackupRestoreTestSuccessAt
        : NEVER_RESTORE_TESTED_AGE_SECONDS
    );
  },
});

function recordBackupRestoreTestSuccess(timestampSeconds = Math.floor(Date.now() / 1000)) {
  _lastBackupRestoreTestSuccessAt = timestampSeconds;
}

// outbox_lag_seconds — age of the oldest pending/processing outbox event on
// this scrape.  A rising value means the dispatcher is falling behind (slow
// downstream, replica saturation, or dispatcher stopped).
// Issue #1646: the metric is queried live from MongoDB on each scrape so it
// reflects reality across restarts and is not reset by process recycling.
// 0 is reported when no unprocessed events exist (healthy empty-queue state).
new client.Gauge({
  name: 'outbox_lag_seconds',
  help: 'Age in seconds of the oldest outbox event not yet fully delivered (0 when queue is empty)',
  registers: [registry],
  async collect() {
    try {
      const Outbox = require('../models/outboxModel');
      const oldest = await Outbox.findOne(
        { status: { $in: ['pending', 'processing'] } },
        { createdAt: 1 },
        { sort: { createdAt: 1 }, lean: true }
      );
      this.set(oldest ? (Date.now() - oldest.createdAt.getTime()) / 1000 : 0);
    } catch {
      // DB may not be ready yet — scrape still succeeds with stale/zero values
    }
  },
});

// school_wallet_warning{code} — active schools whose settlement wallet currently
// raises each readiness warning (#1938). Set by the daily wallet-health job.
const schoolWalletWarningGauge = new client.Gauge({
  name: 'school_wallet_warning',
  help: 'Number of active schools whose settlement wallet currently raises each readiness warning code',
  labelNames: ['code'],
  registers: [registry],
});

// sync_horizon_calls_total{school_id, outcome} — Horizon requests issued by a
// single manual sync run, labelled by outcome (success, error, rate_limited).
// #1976: with a persisted cursor this must grow with the number of *new*
// transactions, not with everything since the last recorded payment. A flat
// line here while wallet activity grows is the signal the fix is working.
const syncHorizonCallsTotal = new client.Counter({
  name: 'sync_horizon_calls_total',
  help: 'Horizon requests issued by manual payment syncs, by school and outcome',
  labelNames: ['school_id', 'outcome'],
  registers: [registry],
});

// sync_horizon_calls_per_run{school_id} — distribution of Horizon requests per
// sync run. The histogram (rather than only the counter) makes the O(new
// transactions) property directly observable: a wallet with 500 outgoing
// transactions after the last payment should still show a small per-run count.
const syncHorizonCallsPerRun = new client.Histogram({
  name: 'sync_horizon_calls_per_run',
  help: 'Number of Horizon requests issued per manual sync run, by school',
  labelNames: ['school_id'],
  buckets: [1, 2, 5, 10, 25, 50, 100, 200, 500, 1000],
  registers: [registry],
});

// sync_skipped_total{school_id, reason} — transactions a sync run saw but did
// not record, grouped by why (#1975): amount_out_of_limits, wrong_destination,
// unmatched_memo, student_not_found, balance_lock_contended, transient_error.
// Retryable reasons must be revisited on the next run; a persistent non-zero
// value for a retryable reason means the cursor is not advancing past it.
const syncSkippedTotal = new client.Counter({
  name: 'sync_skipped_total',
  help: 'Transactions skipped by manual syncs, by school and reason',
  labelNames: ['school_id', 'reason'],
  registers: [registry],
});

const jobLastSuccessTimestampSeconds = new client.Gauge({
  name: 'job_last_success_timestamp_seconds',
  help: 'Unix timestamp of the last successful scheduled job run',
  labelNames: ['job'],
  registers: [registry],
});

const jobFailuresTotal = new client.Counter({
  name: 'job_failures_total',
  help: 'Number of failed scheduled job runs',
  labelNames: ['job'],
  registers: [registry],
});

// email_send_failures_total{category} — outbound transactional emails that
// failed to send, grouped by purpose (invitation, password_reset, ...).
// #2034: dispatch is fire-and-forget so failures are otherwise invisible
// except for a log line; this makes a broken provider alertable.
const emailSendFailuresTotal = new client.Counter({
  name: 'email_send_failures_total',
  help: 'Number of outbound emails that failed to send, by category',
  labelNames: ['category'],
  registers: [registry],
});

/**
 * Record a failed email send. Never throws — metrics must not break the
 * fire-and-forget dispatch path.
 * @param {string} category e.g. 'invitation' | 'password_reset'
 */
function recordEmailSendFailure(category) {
  try {
    emailSendFailuresTotal.inc({ category: category || 'unknown' });
  } catch {
    // ignore metric errors
  }
}

// csp_violations_total{directive} — Content-Security-Policy violations reported
// by real browsers via /api/csp-report (legacy report-uri and the Reporting
// API). #2202: this is the only signal for XSS attempts or third-party script
// injection on the frontend, so it must be observable.
const cspViolationsTotal = new client.Counter({
  name: 'csp_violations_total',
  help: 'Number of Content-Security-Policy violations reported by browsers, by violated directive',
  labelNames: ['directive'],
  registers: [registry],
});

// auth_refresh_reuse_detected_total{within_grace} — refresh-token reuse
// detections (#2197). `within_grace="true"` means a consumed token was
// presented inside the reuse grace window (typically a concurrent tab
// refresh); `within_grace="false"` means the family was revoked.
const authRefreshReuseDetectedTotal = new client.Counter({
  name: 'auth_refresh_reuse_detected_total',
  help: 'Number of refresh token reuse detections, labelled by whether they fell within the grace window',
  labelNames: ['within_grace'],
  registers: [registry],
});

/**
 * Record a refresh-token reuse detection. Never throws — metrics must not
 * break the auth path.
 * @param {boolean} withinGrace whether the reuse fell inside the grace window
 */
function recordAuthRefreshReuseDetected(withinGrace) {
  try {
    authRefreshReuseDetectedTotal.inc({ within_grace: withinGrace ? 'true' : 'false' });
  } catch {
    // ignore metric errors
  }
}

module.exports = {
  registry,
  buildInfoGauge,
  emailSendFailuresTotal,
  recordEmailSendFailure,
  cspViolationsTotal,
  authRefreshReuseDetectedTotal,
  recordAuthRefreshReuseDetected,
  schoolWalletWarningGauge,
  syncHorizonCallsTotal,
  syncHorizonCallsPerRun,
  syncSkippedTotal,
  jobLastSuccessTimestampSeconds,
  jobFailuresTotal,
  mongoConnectionState,
  mongoConnectionErrorsTotal,
  horizonPollBudgetRemaining,
  horizonPollBudgetCeiling,
  horizonPollDeferredSchools,
  horizonPollMaxDeferralCycles,
  horizonPollRequestsTotal,
  horizonRateLimitedTotal,
  pollingCycleDurationSeconds,
  syncDurationSeconds,
  paymentProcessingDurationSeconds,
  nodejsHeapUsedRatio,
  httpRequestDurationSeconds,
  suspiciousPaymentFlagged,
  receiptGenerationFailuresTotal,
  sendAdminAlertTotal,
  authIpBlocksTotal,
  auditWriteFailuresTotal,
  transactionQueueDepth,
  transactionQueueDepthAlertThreshold,
  setTransactionQueueAlertThreshold,
  paymentLimitTriggeredTotal,
  paymentBatchTotal,
  paymentBatchItemsTotal,
  paymentBatchDurationSeconds,
  stuckPaymentsGauge,
  paymentFunnelTotal,
  horizonRequestDurationSeconds,
  horizonUp,
  webhookDeliveryTotal,
  notificationSentTotal,
  backupLastSuccessTimestamp,
  horizonUnreachableSince,
  leaderElectionIsLeader,
  leaderElectionTenureSeconds,
  lastBackupVerificationAgeSeconds,
  recordBackupVerificationSuccess,
  lastBackupRestoreTestAgeSeconds,
  recordBackupRestoreTestSuccess,
};
