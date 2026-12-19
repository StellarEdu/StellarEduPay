/**
 * Retry Queue Setup and Initialization
 * 
 * This module handles the startup and integration of the BullMQ
 * retry queue system with the main application.
 */

const bullMQRetryService = require('../services/bullMQRetryService');
const transactionRetryQueue = require('../queue/transactionRetryQueue');
const retryServiceSelector = require('../services/retryServiceSelector');
const logger = require('../utils/logger').child('RetryQueueSetup');

let isInitialized = false;

// Tracks the outcome of the most recent initialization attempt so /health and
// startup assertions can fail loudly when the retry/dead-letter pipeline is dead.
//   status: 'not_started' | 'ok' | 'failed'
let initState = { status: 'not_started', error: null };

/**
 * Initialize the retry queue system
 *
 * Routes are mounted synchronously in app.js; this function only wires up the
 * BullMQ backend so no routes can be registered after the 404 handler.
 */
async function initializeRetryQueue() {
  if (isInitialized) {
    logger.info('Already initialized');
    return;
  }

  try {
    logger.info('Starting initialization...');

    // Initialize the BullMQ queue system
    await bullMQRetryService.initializeRetryQueue();

    logger.info('BullMQ queue system initialized');

    // Main application manages process signal handling to avoid duplicate shutdown paths.
    setupGracefulShutdown();

    isInitialized = true;
    initState = { status: 'ok', error: null };
    logger.info('Initialization complete');

    return {
      success: true,
      message: 'Retry queue system initialized successfully',
    };

  } catch (error) {
    initState = { status: 'failed', error: error.message };
    logger.error('Initialization failed', { error: error.message });
    throw error;
  }
}

/**
 * Lightweight init status for health checks and startup assertions.
 * Does not touch Redis — reflects the outcome of initializeRetryQueue().
 */
function getRetryQueueHealth() {
  return { ...initState, initialized: isInitialized };
}

/**
 * Setup graceful shutdown handlers
 */
function setupGracefulShutdown() {
  logger.info('Main application manages process shutdown; skipping duplicate signal handlers');
}

/**
 * Graceful shutdown function
 */
async function gracefulShutdown() {
  try {
    logger.info('Starting graceful shutdown...');
    
    // Get final stats before shutdown
    const stats = await bullMQRetryService.getRetryQueueStats();
    logger.info('Final queue stats', { stats });
    
    // Shutdown the queue system
    await bullMQRetryService.shutdownQueue();
    
    logger.info('Graceful shutdown complete');
    
  } catch (error) {
    logger.error('Error during graceful shutdown', { error: error.message });
  }
}

/**
 * Get system status
 */
async function getSystemStatus() {
  try {
    const health = await bullMQRetryService.getHealthStatus();
    const stats = await bullMQRetryService.getRetryQueueStats();
    
    return {
      initialized: isInitialized,
      health,
      stats,
      timestamp: new Date().toISOString(),
    };
    
  } catch (error) {
    return {
      initialized: isInitialized,
      error: error.message,
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * Setup periodic health checks and monitoring
 */
function setupMonitoring(intervalMs = 60000) {
  logger.info(`Setting up monitoring with ${intervalMs}ms interval`);
  
  setInterval(async () => {
    try {
      const health = await bullMQRetryService.getHealthStatus();
      
      if (!health.healthy) {
        logger.warn('Unhealthy status detected', { health });
        // Could send alerts here
      }
      
      // Log periodic stats
      const stats = await bullMQRetryService.getRetryQueueStats();
      logger.info('Periodic stats', {
        totalJobs: stats.bullmq.metrics.totalJobs,
        activeJobs: stats.bullmq.metrics.active,
        health: stats.systemHealth.queueHealth,
      });
      
    } catch (error) {
      console.error('[RetryQueueSetup] Error during periodic monitoring:', error);
    }
  }, intervalMs);
}

/**
 * Which retry backend this process uses: 'bullmq' when REDIS_HOST is set,
 * otherwise 'mongodb' (the PendingVerification-based retryService).
 */
function getRetryBackend() {
  return retryServiceSelector.useBullMQ() ? 'bullmq' : 'mongodb';
}

/**
 * The BullMQ dead-letter Queue, or null when the MongoDB backend is in use or
 * the BullMQ queue has not been initialized (#2183).
 */
function getDeadLetterQueue() {
  if (getRetryBackend() !== 'bullmq') return null;
  return transactionRetryQueue.getDeadLetterQueue();
}

/**
 * Retry-queue status for the admin views (#2183). Wraps getRetryQueueHealth()
 * and adds the active backend; never throws.
 */
async function getRetryQueueStatus() {
  const backend = getRetryBackend();
  const health = getRetryQueueHealth();
  const available = backend === 'mongodb' || health.status === 'ok';
  return {
    available,
    backend,
    status: backend === 'mongodb' ? 'ok' : health.status,
    initialized: backend === 'mongodb' ? true : health.initialized,
    error: health.error || null,
    timestamp: new Date().toISOString(),
  };
}

/** School that owns a BullMQ dead-letter job, wherever the producer put it. */
function getDeadLetterJobSchoolId(job) {
  const data = (job && job.data) || {};
  const original = data.originalJobData || {};
  const candidates = [
    data.schoolId,
    original.schoolId,
    data.metadata && data.metadata.schoolId,
    original.metadata && original.metadata.schoolId,
    original.metadata && original.metadata.metadata && original.metadata.metadata.schoolId,
  ];
  const found = candidates.find((v) => v !== undefined && v !== null && v !== '');
  return found === undefined ? null : String(found);
}

/**
 * Send a BullMQ dead-letter job back through the retry pipeline (#2183).
 *
 * Dead-letter entries are plain jobs added to the DLQ (they sit in the
 * waiting state, nothing consumes them), so job.retry() cannot replay them.
 * Instead, the original transaction-retry job is retried when it is still in
 * the failed state; otherwise the transaction is enqueued again. The DLQ entry
 * is removed only once the transaction is back in the retry queue.
 *
 * @param {import('bullmq').Job} dlqJob
 * @returns {Promise<{ jobId: string, status: 'retried' | 'requeued' | 'already_queued' | 'already_completed' }>}
 */
async function requeueDeadLetterJob(dlqJob) {
  const data = (dlqJob && dlqJob.data) || {};
  const original = data.originalJobData || {};
  const transactionHash = data.transactionHash || original.transactionHash || data.txHash;
  if (!transactionHash) {
    const err = new Error('Dead-letter job has no transaction hash to retry');
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  let result = null;
  const mainQueue = transactionRetryQueue.getTransactionRetryQueue();
  if (mainQueue) {
    // Retry jobs use the idempotent id `tx-<hash>`; prefer the recorded one.
    const originalJob = await mainQueue.getJob(data.originalJobId || `tx-${transactionHash}`);
    if (originalJob && (await originalJob.getState()) === 'failed') {
      // resetAttemptsMade gives the replay the full retry budget again.
      await originalJob.retry('failed', { resetAttemptsMade: true });
      result = { jobId: String(originalJob.id), status: 'retried' };
    }
  }

  if (!result) {
    const added = await transactionRetryQueue.addTransactionToRetryQueue(
      transactionHash,
      data.studentId || original.studentId || null,
      original.metadata || {},
    );
    if (!added) {
      const err = new Error('Transaction retries are disabled');
      err.code = 'SERVICE_UNAVAILABLE';
      throw err;
    }
    result = {
      jobId: String(added.jobId || added.id || `tx-${transactionHash}`),
      status: added.status || 'requeued',
    };
  }

  await dlqJob.remove();
  logger.info('Dead-letter job re-enqueued', { dlqJobId: dlqJob.id, transactionHash, ...result });
  return result;
}

module.exports = {
  initializeRetryQueue,
  getRetryQueueHealth,
  getRetryQueueStatus,
  getRetryBackend,
  getDeadLetterQueue,
  getDeadLetterJobSchoolId,
  requeueDeadLetterJob,
  getSystemStatus,
  setupGracefulShutdown,
  setupMonitoring,
  gracefulShutdown,
};
