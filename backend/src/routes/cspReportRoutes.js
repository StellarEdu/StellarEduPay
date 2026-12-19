'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const logger = require('../utils/logger').child('CSPReport');
const { cspViolationsTotal } = require('../utils/metrics');

const router = express.Router();

const MAX_FIELD_LENGTH = 200;
const MAX_REPORTS_PER_REQUEST = 20;

const cspReportLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many CSP reports' },
});

const cspBodyParser = express.json({
  type: ['application/csp-report', 'application/reports+json', 'application/json'],
  limit: '16kb',
});

function truncate(value, max = MAX_FIELD_LENGTH) {
  if (value === undefined || value === null) return undefined;
  const str = typeof value === 'string' ? value : String(value);
  return str.length > max ? `${str.substring(0, max)}...` : str;
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function normalizeLegacyReport(cspReport) {
  if (!cspReport || typeof cspReport !== 'object' || Array.isArray(cspReport)) {
    return null;
  }

  return {
    documentUri: truncate(cspReport['document-uri']),
    violatedDirective: truncate(cspReport['violated-directive']),
    effectiveDirective: truncate(cspReport['effective-directive']),
    originalPolicy: truncate(cspReport['original-policy']),
    blockedUri: truncate(cspReport['blocked-uri']),
    sourceFile: truncate(cspReport['source-file']),
    lineNumber: toNumber(cspReport['line-number']),
    columnNumber: toNumber(cspReport['column-number']),
    disposition: truncate(cspReport.disposition),
    referrer: truncate(cspReport.referrer),
    statusCode: toNumber(cspReport['status-code']),
  };
}

function normalizeReportingApiEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }

  const type = entry.type;
  if (type !== 'csp-violation') {
    return null;
  }

  const body = entry.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return null;
  }

  return {
    documentUri: truncate(body.documentURL || body.documentUri),
    violatedDirective: truncate(body.violatedDirective || body.effectiveDirective),
    effectiveDirective: truncate(body.effectiveDirective),
    originalPolicy: truncate(body.originalPolicy),
    blockedUri: truncate(body.blockedURL || body.blockedUri),
    sourceFile: truncate(body.sourceFile),
    lineNumber: toNumber(body.lineNumber),
    columnNumber: toNumber(body.columnNumber),
    disposition: truncate(body.disposition),
    referrer: truncate(body.referrer),
    statusCode: toNumber(body.statusCode),
  };
}

function normalizePayload(body) {
  if (!body || typeof body !== 'object') {
    return null;
  }

  if (Array.isArray(body)) {
    const violations = body
      .slice(0, MAX_REPORTS_PER_REQUEST)
      .map(normalizeReportingApiEntry)
      .filter(Boolean);

    return violations.length > 0 ? violations : null;
  }

  if (body['csp-report']) {
    const violation = normalizeLegacyReport(body['csp-report']);
    return violation ? [violation] : null;
  }

  // Some clients post the legacy report object directly without the wrapper.
  if (
    body['document-uri'] ||
    body['violated-directive'] ||
    body['effective-directive'] ||
    body['blocked-uri']
  ) {
    const violation = normalizeLegacyReport(body);
    return violation ? [violation] : null;
  }

  return null;
}

router.post('/', cspReportLimiter, cspBodyParser, (req, res) => {
  const violations = normalizePayload(req.body);

  if (!violations) {
    return res.status(400).json({ error: 'Invalid CSP report' });
  }

  for (const violation of violations) {
    const directive =
      violation.effectiveDirective || violation.violatedDirective || 'unknown';

    if (typeof cspViolationsTotal?.inc === 'function') {
      cspViolationsTotal.inc({ directive });
    }

    logger.warn('CSP violation detected', {
      ...violation,
      directive,
    });
  }

  res.status(204).send();
});

module.exports = router;
module.exports.normalizePayload = normalizePayload;