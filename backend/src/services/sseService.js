'use strict';

/**
 * Server-Sent Events fan-out service.
 *
 * Each replica keeps a process-local registry of connected `res` objects
 * (schoolId -> Set<res>). To make delivery correct across horizontally-scaled
 * replicas (Docker compose / PM2 cluster), emits are routed through a Redis
 * pub/sub channel `sse:<schoolId>`:
 *
 *   emit()  -> PUBLISH sse:<schoolId>                 (any replica)
 *   each replica's subscriber receives the message -> fans out to its own
 *   locally-connected clients for that school.
 *
 * A replica only subscribes to a school's channel while it holds at least one
 * local connection for that school, and unsubscribes when the last one closes.
 *
 * When REDIS_HOST is not configured the service degrades to single-process
 * mode: emit() fans out locally and cross-replica delivery is unavailable
 * (correct for a single replica).
 *
 * Issue #1054: When Redis pub/sub becomes unavailable, all locally-connected
 * clients receive an explicit `sse.degraded` event so the frontend can render
 * a visible warning banner. A corresponding `sse.recovered` event is emitted
 * when the publisher reconnects.
 */

const logger = require('../utils/logger').child('SSEService');
const {
  getRedisClient,
  getRedisSubscriber,
  getRedisStatus,
} = require('../config/redisClient');

// Map of schoolId -> Set of SSE response objects (process-local)
const clients = new Map();

const CHANNEL_PREFIX = 'sse:';
const HEARTBEAT_MS = parseInt(process.env.SSE_HEARTBEAT_MS, 10) || 15000;
const MAX_CONNECTIONS_PER_SCHOOL =
  parseInt(process.env.SSE_MAX_CONNECTIONS_PER_SCHOOL, 10) || 100;
// Issue #2257: per-user cap, enforced alongside the per-school cap so a single
// account cannot exhaust a school's whole SSE budget.
const MAX_CONNECTIONS_PER_USER =
  parseInt(process.env.SSE_MAX_CONNECTIONS_PER_USER, 10) || 10;

// ── Distributed connection counting (Issue #2257) ────────────────────────────
// The per-school / per-user caps must hold across every replica, so the counts
// live in Redis as sorted sets of connection ids scored by expiry timestamp.
// Each connection refreshes its own entry on the heartbeat (TTL heartbeat) and
// removes it on close, so a crashed replica's entries age out instead of
// leaking budget forever. When Redis is unavailable we fall back to the
// process-local registry and log a warning — the cap is then per-pod only.
const CONN_COUNT_PREFIX = 'sse:conn:';
const CONN_TTL_MS = Math.max(HEARTBEAT_MS * 3, 30000);
let _fallbackWarned = false;

function schoolCountKey(schoolId) {
  return `${CONN_COUNT_PREFIX}school:${schoolId}`;
}

function userCountKey(schoolId, userId) {
  return `${CONN_COUNT_PREFIX}user:${schoolId}:${userId}`;
}

function _warnFallback(reason) {
  if (_fallbackWarned) return;
  _fallbackWarned = true;
  logger.warn(
    'SSE connection caps falling back to per-pod counting — Redis unavailable',
    { reason }
  );
}

function _redisForCounts() {
  if (!publisher || !_publisherHealthy) return null;
  return publisher;
}

/**
 * Atomically prune expired entries, reject when either cap is reached, and
 * register the connection id. Returns 1 when admitted, 0 when rejected.
 */
const ADMIT_SCRIPT = `
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local maxSchool = tonumber(ARGV[3])
local maxUser = tonumber(ARGV[4])
local connId = ARGV[5]
local schoolKey = KEYS[1]
local userKey = KEYS[2]
redis.call('ZREMRANGEBYSCORE', schoolKey, '-inf', now)
redis.call('ZREMRANGEBYSCORE', userKey, '-inf', now)
if redis.call('ZCARD', schoolKey) >= maxSchool then return 0 end
if maxUser > 0 and redis.call('ZCARD', userKey) >= maxUser then return 0 end
redis.call('ZADD', schoolKey, now + ttl, connId)
redis.call('ZADD', userKey, now + ttl, connId)
redis.call('PEXPIRE', schoolKey, ttl)
redis.call('PEXPIRE', userKey, ttl)
return 1
`;

function _localUserCount(schoolId, userId) {
  const set = clients.get(schoolId);
  if (!set || !userId) return 0;
  let n = 0;
  for (const res of set) if (res._sseUserId === userId) n += 1;
  return n;
}

function _localSchoolCount(schoolId) {
  const set = clients.get(schoolId);
  return set ? set.size : 0;
}

// ── Redis pub/sub ───────────────────────────────────────────────────────────
// Only enabled when REDIS_HOST is set (mirrors the BullMQ/rate-limit backend
// selection). The process-wide command client publishes; services share one
// dedicated subscriber because subscriber connections cannot issue commands.
const redisEnabled = Boolean(process.env.REDIS_HOST);
const publisher = redisEnabled ? getRedisClient() : null;
const subscriber = redisEnabled ? getRedisSubscriber() : null;

// ── Degraded-mode tracking (Issue #1054) ────────────────────────────────────
// Tracks whether the Redis publisher is currently reachable. Only meaningful
// when redisEnabled is true; single-process deployments are always "healthy"
// because they never relied on Redis for fan-out.
let _publisherHealthy = !redisEnabled || getRedisStatus().connected;

/**
 * Broadcast a synthetic system event to every locally-connected client across
 * all schools. Used exclusively for degraded/recovered signals — do NOT route
 * these through Redis pub/sub (the whole point is that Redis may be down).
 */
function _broadcastSystemEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const set of clients.values()) {
    for (const res of set) {
      try {
        res.write(payload);
      } catch {
        // Broken connections are cleaned up by the next fanout or heartbeat.
      }
    }
  }
}

function _onPublisherDown(reason) {
  if (_publisherHealthy) {
    _publisherHealthy = false;
    logger.warn('SSE Redis publisher unavailable — broadcasting degraded signal to clients', { reason });
    _broadcastSystemEvent('sse.degraded', {
      message: 'Real-time updates are temporarily limited to this server instance. '
        + 'Some events may not appear until connectivity is restored.',
      reason,
    });
  }
}

function _onPublisherUp() {
  if (!_publisherHealthy) {
    _publisherHealthy = true;
    logger.info('SSE Redis publisher reconnected — broadcasting recovered signal to clients');
    _broadcastSystemEvent('sse.recovered', {
      message: 'Real-time updates have been restored.',
    });
  }
}

if (publisher) {
  // Publisher health tracking for Issue #1054.
  // ioredis fires 'error' on connection failure and 'ready' when (re)connected.
  publisher.on('error', onPublisherError);
  publisher.on('ready', onPublisherReady);
  publisher.on('end', onPublisherEnd);
}

if (subscriber) {
  subscriber.on('message', onSubscriberMessage);
}

function onPublisherError(err) {
  logger.error('Redis publisher error', { error: err.message });
  _onPublisherDown(err.message);
}

function onPublisherReady() {
  _onPublisherUp();
}

function onPublisherEnd() {
  logger.error('Redis publisher connection ended');
  _onPublisherDown('connection ended');
}

function onSubscriberMessage(channel, message) {
  if (!channel.startsWith(CHANNEL_PREFIX)) return;
  const schoolId = channel.slice(CHANNEL_PREFIX.length);
  try {
    const { event, data } = JSON.parse(message);
    fanout(schoolId, event, data);
  } catch (err) {
    logger.error('Failed to handle SSE pub/sub message', { error: err.message, channel });
  }
}

/**
 * Returns true when Redis-backed cross-replica delivery is operating normally,
 * or when running in single-process mode (no Redis configured).
 * Exposed for /health reporting and for newly-connected clients that missed
 * the degraded broadcast.
 */
function isRedisHealthy() {
  return _publisherHealthy;
}

function subscribeSchool(schoolId) {
  if (!subscriber) return;
  subscriber
    .subscribe(`${CHANNEL_PREFIX}${schoolId}`)
    .catch((err) => logger.error('SSE subscribe failed', { error: err.message, schoolId }));
}

function unsubscribeSchool(schoolId) {
  if (!subscriber) return;
  subscriber
    .unsubscribe(`${CHANNEL_PREFIX}${schoolId}`)
    .catch((err) => logger.error('SSE unsubscribe failed', { error: err.message, schoolId }));
}

// ── Connection registry ──────────────────────────────────────────────────────

/**
 * Register a connected SSE client.
 *
 * Enforces SSE_MAX_CONNECTIONS_PER_SCHOOL to prevent file-descriptor
 * exhaustion. Starts a per-connection heartbeat so idle proxies don't drop
 * the connection.
 *
 * @returns {boolean} false if the per-school connection cap is reached and the
 *                    caller should reject the connection.
 */
function addClient(schoolId, res, userId) {
  const uid = userId ? String(userId) : null;
  const connId = `${process.pid}:${++_connSeq}:${Date.now()}`;
  const redis = _redisForCounts();

  if (redis) {
    // Distributed admission: the Lua script prunes expired entries and checks
    // both caps atomically, so the limit holds across every replica.
    const now = Date.now();
    redis
      .eval(
        ADMIT_SCRIPT,
        2,
        schoolCountKey(schoolId),
        uid ? userCountKey(schoolId, uid) : schoolCountKey(schoolId),
        now,
        CONN_TTL_MS,
        MAX_CONNECTIONS_PER_SCHOOL,
        uid ? MAX_CONNECTIONS_PER_USER : 0,
        connId
      )
      .then((admitted) => {
        if (Number(admitted) === 0) {
          logger.warn('SSE connection rejected — connection cap reached', {
            schoolId,
            userId: uid,
            schoolCap: MAX_CONNECTIONS_PER_SCHOOL,
            userCap: MAX_CONNECTIONS_PER_USER,
          });
          try {
            res.write('event: error\ndata: {"error":"too_many_connections"}\n\n');
            if (typeof res.end === 'function') res.end();
          } catch {
            // connection already gone
          }
          return;
        }
        _registerLocal(schoolId, res, uid, connId);
      })
      .catch((err) => {
        _warnFallback(err.message);
        _registerLocal(schoolId, res, uid, connId);
      });
    return true;
  }

  // Fallback: per-pod counting only (Redis not configured or degraded).
  if (redisEnabled) _warnFallback('redis unavailable');
  if (_localSchoolCount(schoolId) >= MAX_CONNECTIONS_PER_SCHOOL) {
    logger.warn('SSE connection rejected — per-school cap reached', {
      schoolId,
      cap: MAX_CONNECTIONS_PER_SCHOOL,
    });
    return false;
  }
  if (uid && _localUserCount(schoolId, uid) >= MAX_CONNECTIONS_PER_USER) {
    logger.warn('SSE connection rejected — per-user cap reached', {
      schoolId,
      userId: uid,
      cap: MAX_CONNECTIONS_PER_USER,
    });
    return false;
  }

  _registerLocal(schoolId, res, uid, connId);
  return true;
}

/**
 * Attach a connection to the process-local registry, start its heartbeat and
 * close handler. Shared by the Redis-admitted and fallback paths.
 */
function _registerLocal(schoolId, res, uid, connId) {
  let set = clients.get(schoolId);
  if (!set) {
    set = new Set();
    clients.set(schoolId, set);
    subscribeSchool(schoolId);
  }
  set.add(res);
  res._sseUserId = uid;
  res._sseConnId = connId;

  // Issue #1054: If Redis is already degraded when this client connects, send
  // an immediate degraded signal so the client doesn't silently miss events
  // that were published before it arrived.
  if (redisEnabled && !_publisherHealthy) {
    try {
      res.write(
        'event: sse.degraded\ndata: '
        + JSON.stringify({
            message: 'Real-time updates are temporarily limited to this server instance. '
              + 'Some events may not appear until connectivity is restored.',
            reason: 'degraded at connect time',
          })
        + '\n\n'
      );
    } catch {
      // Connection already broken — removeClient will clean it up on next heartbeat.
    }
  }

  // Per-connection heartbeat: a comment line keeps idle connections (and the
  // proxies in front of them) alive without producing a client-visible event.
  res._sseHeartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      removeClient(schoolId, res);
    }
  }, HEARTBEAT_MS);
  if (typeof res._sseHeartbeat.unref === 'function') res._sseHeartbeat.unref();

  // Self-clean when the underlying connection closes so a dropped client is
  // never broadcast to again. Idempotent with any req.on('close') the caller
  // (e.g. the SSE controller) may also register — removeClient is a no-op the
  // second time.
  if (typeof res.on === 'function') {
    res.on('close', () => removeClient(schoolId, res));
  }

  return true;
}

function removeClient(schoolId, res) {
  if (res._sseHeartbeat) {
    clearInterval(res._sseHeartbeat);
    res._sseHeartbeat = null;
  }

  const set = clients.get(schoolId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) {
    clients.delete(schoolId);
    unsubscribeSchool(schoolId);
  }
}

/**
 * Write an event to every locally-connected client for a school.
 * Invoked directly in single-process mode, and by the Redis subscriber
 * callback when running multi-replica.
 */
function fanout(schoolId, event, data) {
  const set = clients.get(schoolId);
  if (!set || set.size === 0) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  logger.debug('SSE event fanned out', {
    schoolId,
    event,
    correlationId: data?.correlationId || null,
    connections: set.size,
  });
  for (const res of set) {
    try {
      res.write(payload);
    } catch {
      removeClient(schoolId, res);
    }
  }
}

/**
 * Emit an event to all SSE clients for a school, across every replica.
 *
 * With Redis enabled the event is published and every replica (including this
 * one) fans out via its subscriber — so we must NOT also fan out locally here,
 * or this replica would deliver twice.
 *
 * @param {string} schoolId
 * @param {string} event
 * @param {object} data
 * @param {string} [correlationId] - Optional correlation ID to include in the payload
 */
function emit(schoolId, event, data, correlationId) {
  const enrichedData = correlationId
    ? { ...data, correlationId }
    : data;

  if (publisher) {
    publisher
      .publish(`${CHANNEL_PREFIX}${schoolId}`, JSON.stringify({ event, data: enrichedData }))
      .catch((err) => {
        // Best-effort fallback so a transient publish failure still reaches
        // clients on this replica.
        logger.error('SSE publish failed — falling back to local fanout', {
          error: err.message,
          schoolId,
          correlationId: correlationId || enrichedData?.correlationId || null,
        });
        // Issue #1054: signal all locally-connected clients that cross-replica
        // delivery is degraded so they can surface a visible warning.
        _onPublisherDown(err.message);
        fanout(schoolId, event, enrichedData);
      });
    return;
  }
  fanout(schoolId, event, enrichedData);
}

/**
 * Current connection counts for /metrics.
 */
function getStats() {
  let connections = 0;
  for (const set of clients.values()) connections += set.size;
  return { schools: clients.size, connections };
}

/**
 * Close all SSE connections with a close/retry event so clients reconnect.
 * Called during graceful shutdown to notify clients to reconnect.
 */
async function closeAll() {
  const payload = 'event: retry\ndata: {"retry": true}\n\n';
  let closed = 0;
  for (const [schoolId, set] of clients) {
    closed += set.size;
    for (const res of set) {
      try {
        res.write(payload);
        if (res._sseHeartbeat) {
          clearInterval(res._sseHeartbeat);
          res._sseHeartbeat = null;
        }
        if (typeof res.end === 'function') res.end();
        removeClient(schoolId, res);
      } catch {
        // ignore write errors during shutdown
      }
    }
  }
  logger.info('[SSEService] Sent close/retry to all clients', { connections: closed });
}

/**
 * Release this service's subscriptions; Redis clients are closed centrally.
 */
async function close() {
  if (subscriber) {
    subscriber.removeListener('message', onSubscriberMessage);
    const channels = [...clients.keys()].map((schoolId) => `${CHANNEL_PREFIX}${schoolId}`);
    if (channels.length) {
      try {
        await subscriber.unsubscribe(...channels);
      } catch (err) {
        logger.error('Error unsubscribing SSE channels', { error: err.message });
      }
    }
  }
  if (publisher) {
    publisher.removeListener('error', onPublisherError);
    publisher.removeListener('ready', onPublisherReady);
    publisher.removeListener('end', onPublisherEnd);
  }
}

module.exports = {
  addClient,
  removeClient,
  emit,
  getStats,
  close,
  closeAll,
  isRedisHealthy,
  MAX_CONNECTIONS_PER_SCHOOL,
  // Exposed for testing
  _fanout: fanout,
  _broadcastSystemEvent,
};
