'use strict';

const express = require('express');
const router = express.Router();
const { requireAdminAuth } = require('../middleware/auth');
const { auditContext } = require('../middleware/auditContext');
const {
  handleWebhook,
  listSuppressions,
  addSuppression,
  removeSuppression,
} = require('../controllers/emailWebhookController');
const { genericEmailWebhookAuth } = require('../middleware/genericEmailWebhookAuth');

// Issue #2015 — the raw body is captured only here, on the routes that verify a
// signature over the exact wire bytes. The global express.json() in app.js no
// longer keeps a copy of every request body.
//
// Issue #2239 — this parser must run BEFORE the global express.json() in
// app.js, otherwise the global 10 KB parser consumes the stream first and the
// SendGrid ECDSA signature can never be verified (and >10 KB batches 413).
// app.js mounts this same middleware on the webhook paths ahead of the global
// parser; the route chains below re-use it so the raw bytes are always present.
const WEBHOOK_BODY_LIMIT = '1mb';
const captureRawBody = express.json({
  limit: WEBHOOK_BODY_LIMIT,
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
});

// Public provider webhooks (bounce/complaint). Authenticated inside the
// controller (SNS / SendGrid signature verification or the X-Webhook-Token
// shared secret — Issue #1537), not by admin auth. Amazon SNS posts with
// Content-Type text/plain, so accept a text body here and parse it as JSON in
// the controller.
//
// Issue #1641: this is the single endpoint for provider events. Each call both
// maintains the suppression list and updates email delivery status.
//   /webhooks/ses       Amazon SES via SNS (SNS signature + topic allow-list)
//   /webhooks/sendgrid  SendGrid Event Webhook (ECDSA signature)
//   /webhooks/generic   pre-normalised events, HMAC-signed with
//                       EMAIL_PROVIDER_WEBHOOK_SECRET (replaces
//                       /api/email-provider-webhook/callback)
router.post('/webhooks/generic', captureRawBody, genericEmailWebhookAuth(), (req, res, next) => {
  req.params.provider = 'generic';
  handleWebhook(req, res).catch(next);
});
router.post(
  '/webhooks/:provider',
  captureRawBody,
  express.text({ type: 'text/plain', limit: WEBHOOK_BODY_LIMIT }),
  handleWebhook
);

// Suppression-list administration (admin only).
// #1554 — addSuppression and removeSuppression mutate delivery state and must
// be attributed to an actor in the audit trail.
router.use('/suppressions', requireAdminAuth);
router.get('/suppressions', listSuppressions);
router.post('/suppressions', auditContext, addSuppression);
router.delete('/suppressions/:email', auditContext, removeSuppression);

module.exports = router;
module.exports.captureRawBody = captureRawBody;
module.exports.WEBHOOK_BODY_LIMIT = WEBHOOK_BODY_LIMIT;
