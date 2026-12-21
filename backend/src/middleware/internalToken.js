'use strict';

const crypto = require('crypto');
const logger = require('../utils/logger').child('InternalToken');
const { recordAuthFailure } = require('../services/authIpBlockService');

function requireInternalToken(envVar) {
  return async function internalTokenMiddleware(req, res, next) {
    const expected = process.env[envVar];
    if (!expected) {
      logger.warn('Internal endpoint disabled because its token is not configured', { envVar });
      return res.status(503).json({ error: 'Internal endpoint is not configured', code: 'INTERNAL_AUTH_NOT_CONFIGURED' });
    }

    const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
    const expectedDigest = crypto.createHash('sha256').update(expected).digest();
    const providedDigest = crypto.createHash('sha256').update(provided).digest();

    if (!provided || !crypto.timingSafeEqual(providedDigest, expectedDigest)) {
      const ip = req.ip || req.connection?.remoteAddress || 'unknown';
      logger.warn('Internal endpoint authentication failed', { envVar, ip });
      await recordAuthFailure({ ip, token: provided }).catch((err) =>
        logger.error('Failed to record internal authentication failure', { error: err.message })
      );
      return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
    }

    return next();
  };
}

module.exports = { requireInternalToken };
