'use strict';

const express = require('express');
const router = express.Router();
const {
  createEndpoint,
  listEndpoints,
  getEndpoint,
  updateEndpoint,
  deleteEndpoint,
  rotateSecret,
  sendTestEvent,
} = require('../controllers/webhookEndpointsController');
const { requireSchoolAuth } = require('../middleware/auth');
const { auditContext } = require('../middleware/auditContext');
const { resolveSchool } = require('../middleware/schoolContext');
const { requireStepUp } = require('../middleware/stepUpMiddleware');

// Every route authenticates exactly once, with its role list (#2169). A
// blanket router.use(requireSchoolAuth()) on top of that verified the JWT,
// checked Redis revocation and loaded the user twice per request.
//
// resolveSchool runs after authentication, so an anonymous request gets 401
// rather than a school-lookup error. The tenant is derived only from
// resolveSchool, never from a client-supplied header.
const readers = [requireSchoolAuth(['owner', 'staff']), resolveSchool];
const owners  = [requireSchoolAuth(['owner']), resolveSchool];

// Read access: owners and staff may list/get endpoints and send test events.
router.get('/',      ...readers, listEndpoints);
router.get('/:id',   ...readers, getEndpoint);
router.post('/:id/test', ...readers, auditContext, sendTestEvent);

// Write access: only owners may change outbound webhook configuration.
// Creating an endpoint and rotating its secret need a recent step-up (#2171).
// PUT /:id asks for step-up in the controller, only when the URL or secret changes.
router.post('/',     ...owners, auditContext, requireStepUp(), createEndpoint);
router.put('/:id',   ...owners, auditContext, updateEndpoint);
router.delete('/:id', ...owners, auditContext, deleteEndpoint);
router.post('/:id/rotate-secret', ...owners, auditContext, requireStepUp(), rotateSecret);

module.exports = router;
