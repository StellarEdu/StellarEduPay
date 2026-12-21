'use strict';

/**
 * Email template rendering for account emails (#2173).
 *
 * Thin wrapper around utils/templateRenderer (which HTML-escapes every
 * interpolated variable in the HTML variant) exposing the stable
 * renderEmailTemplate(name, { locale, ...vars }) -> { subject, html, text }
 * API that userController consumes for invitation and password-reset mail.
 */

const { renderEmailTemplate: renderTemplate } = require('../utils/templateRenderer');

const TEMPLATE_FILES = {
  invitation: 'invitationEmail',
  invitationEmail: 'invitationEmail',
  passwordReset: 'passwordResetEmail',
  passwordResetEmail: 'passwordResetEmail',
};

const SUBJECTS = {
  invitationEmail: 'You have been invited to StellarEduPay',
  passwordResetEmail: 'Reset your StellarEduPay password',
};

function renderEmailTemplate(name, varsOrLocale, maybeVars) {
  // Support both renderEmailTemplate(name, vars) and
  // renderEmailTemplate(name, locale, vars).
  let vars = {};
  if (typeof varsOrLocale === 'string') {
    vars = { ...(maybeVars || {}), locale: varsOrLocale };
  } else if (varsOrLocale && typeof varsOrLocale === 'object') {
    vars = varsOrLocale;
  }

  const file = TEMPLATE_FILES[name] || name;
  const normalized = { ...vars };

  // Templates use scalar placeholders; never interpolate raw arrays/objects.
  if (Array.isArray(normalized.roles)) {
    normalized.roles = normalized.roles.join(', ');
  }
  // Aliases so templates stay readable regardless of caller naming.
  if (normalized.invitationLink && !normalized.link) normalized.link = normalized.invitationLink;
  if (normalized.resetLink && !normalized.link) normalized.link = normalized.resetLink;
  if (normalized.expiresInMinutes != null && normalized.expiryMinutes == null) {
    normalized.expiryMinutes = normalized.expiresInMinutes;
  }

  const { text, html } = renderTemplate(file, normalized);
  return { subject: SUBJECTS[file] || 'StellarEduPay', html, text };
}

module.exports = { renderEmailTemplate };
