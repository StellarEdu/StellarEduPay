'use strict';

const express = require('express');
const router = express.Router();
const { listDeliveries, replayDelivery } = require('../controllers/webhookEndpointsController');
const { requireSchoolAuth, requireRole } = require('../middleware/auth');
const { resolveSchool } = require('../middleware/resolveSchool');
const { auditContext } = require('../middleware/auditContext');
const { replayLimiter } = require('../middleware/rateLimiter');

// All routes require a valid school-scoped JWT
router.use(requireSchoolAuth());

// Resolve the school so per-school maintenance mode and inactive-school checks apply
router.use(resolveSchool);

// GET  /api/webhook-deliveries?endpointId=&event=&success=&page=&limit=
router.get('/', listDeliveries);

// POST /api/webhook-deliveries/:id/replay
// Replay triggers outbound signed POSTs to integrator systems, so restrict to
// owner/staff (read_only users get 403) and rate limit per school.
router.post(
  '/:id/replay',
  requireRole(['owner', 'staff']),
  replayLimiter,
  auditContext,
  replayDelivery
);

module.exports = router;