'use strict';

/**
 * Reminder Service — Unpaid Fee Notifications
 *
 * Runs on a configurable interval and sends email reminders to parents
 * of students whose fees are unpaid. Respects a per-student cooldown
 * and a maximum reminder count to prevent inbox flooding.
 *
 * Config (all via environment variables):
 *   REMINDER_INTERVAL_MS     — how often the scheduler runs (default: 1h)
 *   REMINDER_COOLDOWN_HOURS  — min hours between reminders per student (default: 48h)
 *   REMINDER_MAX_COUNT       — stop reminding after N reminders (default: 5)
 */

const Student = require('../models/studentModel');
const School  = require('../models/schoolModel');
const ReminderLog = require('../models/reminderLogModel');
const SystemConfig = require('../models/systemConfigModel');
const { sendFeeReminder, sendSmsReminder, sendWhatsAppReminder, verifySmtp } = require('./notificationService');
const { isTwilioConfigured } = require('./smsService');
const emailProvider = require('./email/emailProvider');
const config = require('../config');
const logger = require('../utils/logger').child('ReminderService');
const { localDayStartUTCForInstant } = require('../utils/timezone');

const {
  REMINDER_INTERVAL_MS,
  REMINDER_COOLDOWN_HOURS,
  REMINDER_MAX_COUNT,
} = config;

let _timer  = null;
let _running = false;
let _lastRunAt = null;
let _lastRunSummary = null;
let _channelStatus = null;

// Circuit breaker state — one breaker per (channel, provider) pair (#2256).
// A broken provider for one channel/school must never stop reminders for others.
const { CircuitBreaker, CB_STATE } = require('../utils/circuitBreaker');

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_HALF_OPEN_AFTER_MS = 10 * 60 * 1000; // 10 minutes

const _breakers = new Map();

function _providerForChannel(channel) {
  if (channel === 'email') return emailProvider.resolveProviderName() || 'smtp';
  if (channel === 'sms' || channel === 'whatsapp') return 'twilio';
  return 'unknown';
}

function getReminderBreaker(channel, provider) {
  const prov = provider || _providerForChannel(channel);
  const key = `${channel}:${prov}`;
  let breaker = _breakers.get(key);
  if (!breaker) {
    breaker = new CircuitBreaker(`reminder_${channel}_${prov}`, {
      failureThreshold: CIRCUIT_FAILURE_THRESHOLD,
      resetTimeoutMs: CIRCUIT_HALF_OPEN_AFTER_MS,
      successThreshold: 1,
      onStateChange: (oldState, newState) => {
        logger.warn('Reminder circuit state changed', { channel, provider: prov, oldState, newState });
      },
    });
    _breakers.set(key, breaker);
  }
  return breaker;
}

/**
 * Classify a send error. Only provider-side failures (network, 5xx, 429)
 * count toward the breaker threshold; recipient errors (invalid address or
 * phone number) are routed to suppression/validation handling instead.
 */
function isProviderFailure(err) {
  if (!err) return false;
  const code = String(err.code || err.status || err.statusCode || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  if (['EINVALIDPHONE', 'EINVALIDEMAIL', 'INVALID_NUMBER', 'INVALID_ADDRESS', 'RECIPIENT_INVALID'].includes(code)) {
    return false;
  }
  if (/invalid (phone|number|address|email)|not a valid|unsubscribed|suppressed/.test(msg)) {
    return false;
  }
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return true;
  }
  const status = Number(err.status || err.statusCode || 0);
  if (status === 429 || (status >= 500 && status < 600)) return true;
  if (/\b(429|5\d\d)\b/.test(msg)) return true;
  if (/timeout|network|socket|unavailable|temporarily/.test(msg)) return true;
  return false;
}

function getReminderCircuitStates() {
  const out = {};
  for (const [key, breaker] of _breakers.entries()) {
    const [channel, provider] = key.split(':');
    out[key] = { channel, provider, state: breaker.getState(), failures: breaker.getFailures() };
  }
  return out;
}

/**
 * Which reminder channels have a configured provider (#1788).
 *
 * Email is enabled for any real provider (smtp, ses, sendgrid). The console
 * provider only logs, so it does not count as a channel that reaches parents.
 * SMS and WhatsApp are enabled when Twilio is configured.
 */
function getReminderChannelStatus() {
  const email = emailProvider.resolveProviderName() !== 'console';
  const sms = isTwilioConfigured();
  if (email || sms) return { enabled: true, email, sms, reason: null };
  return {
    enabled: false,
    email,
    sms,
    reason: 'No email provider (SMTP, SES or SendGrid) or SMS provider (Twilio) is configured',
  };
}

/**
 * Return true if the current wall-clock time in the given IANA timezone falls
 * within the school's configured send window.
 *
 * The window is read from school.settings.reminderTimeWindow:
 *   { startHour: 8, endHour: 18 }  (default, meaning 08:00–17:59 local time)
 *
 * When the setting is absent or malformed the default 08:00–17:59 window is used.
 */
function isInSendWindow(school) {
  const timezone = school.timezone || 'UTC';
  const now = new Date();
  const hour = parseInt(
    new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: timezone,
    }).format(now),
    10
  );

  const defaults = { startHour: 8, endHour: 18 };
  const win = (school.settings && school.settings.reminderTimeWindow) || {};
  const startHour = (win.startHour != null ? win.startHour : defaults.startHour);
  const endHour   = (win.endHour   != null ? win.endHour   : defaults.endHour);

  return hour >= startHour && hour < endHour;
}

/**
 * Determine the reminder escalation level for a student based on deadline proximity.
 *
 * Levels:
 *   1 — early reminder (>= 7 days before deadline, or no deadline set)
 *   2 — approaching deadline (1–6 days before)
 *   3 — overdue (past deadline)
 */
function computeEscalationLevel(student) {
  if (!student.paymentDeadline) return 1;

  const now = new Date();
  const deadline = new Date(student.paymentDeadline);
  const daysUntilDeadline = Math.ceil((deadline - now) / (1000 * 60 * 60 * 24));

  if (daysUntilDeadline <= 0) return 3; // overdue
  if (daysUntilDeadline <= 6) return 2; // approaching
  return 1; // early
}

/**
 * Determine whether a student is eligible for a reminder right now.
 * Respects the per-fee-period cap so a perpetually-unpaid fee does not
 * generate endless reminders across academic years.
 *
 * A student is eligible if they have at least one contact channel configured
 * (email or phone) and are not opted out.
 */
function isEligible(student, school) {
  if (student.feePaid)          return false;
  if (student.reminderOptOut)   return false;
  // Pause all automated reminders while a dispute is active on this student's payment.
  if (student.disputeHold)      return false;
  if (student.reminderCount >= REMINDER_MAX_COUNT) return false;

  // Must have at least one contact channel
  const hasEmail = student.parentEmail && !student.parentEmailSuppressed;
  const hasPhone = student.parentPhone && isTwilioConfigured();
  if (!hasEmail && !hasPhone) return false;

  // Scope reminder count to the current fee period.
  // Reset tracking when period changes so each term/year starts fresh.
  const currentPeriod = school.settings?.currentFeePeriod || student.academicYear;
  if (currentPeriod && student.reminderPeriod !== currentPeriod) {
    // Period changed — reset count for this student on the fly
    return true; // eligible, period will be updated on send
  }

  if (student.lastReminderSentAt) {
    const cooldownMs = REMINDER_COOLDOWN_HOURS * 60 * 60 * 1000;
    const elapsed    = Date.now() - new Date(student.lastReminderSentAt).getTime();
    if (elapsed < cooldownMs) return false;
  }

  return true;
}

/**
 * Compute the start of the current calendar day (00:00:00.000) in the school's
 * timezone.  This is used as the idempotency window — at most one reminder per
 * student per calendar day regardless of how many replicas fire or restarts occur.
 */
function computeWindowStart(timezone, now = new Date()) {
  // Issue #2254 — use the school's true local midnight (UTC instant) so schools
  // far from UTC cannot get two reminders in one local calendar day.
  return localDayStartUTCForInstant(timezone || 'UTC', now);
}

/**
 * Determine which reminder channels to use for this student and school.
 * Returns an object with { email: boolean, sms: boolean, whatsapp: boolean }
 *
 * Respects school-level settings:
 *   - school.settings.reminderChannels.default — 'email', 'sms', 'whatsapp', or 'both'
 *     (default: 'email')
 *
 * Always checks channel availability (email configured, phone set, Twilio configured).
 */
function determineReminderChannels(student, school) {
  const defaults = { email: true, sms: false, whatsapp: false };

  const hasEmail = student.parentEmail && !student.parentEmailSuppressed;
  const hasPhone = student.parentPhone && isTwilioConfigured();

  // Get school preference
  const channelPref = (school.settings && school.settings.reminderChannels?.default) || 'email';

  const channels = { ...defaults };

  switch (channelPref) {
    case 'email':
      channels.email = hasEmail;
      channels.sms = false;
      channels.whatsapp = false;
      break;
    case 'sms':
      channels.email = false;
      channels.sms = hasPhone;
      channels.whatsapp = false;
      break;
    case 'whatsapp':
      channels.email = false;
      channels.sms = false;
      channels.whatsapp = hasPhone;
      break;
    case 'email-sms':
    case 'both':
      channels.email = hasEmail;
      channels.sms = hasPhone;
      channels.whatsapp = false;
      break;
    default:
      channels.email = hasEmail;
  }

  // Phone-only parents (#1788): when the preferred channel cannot reach them, fall
  // back to SMS so they are not silently skipped.
  if (!channels.email && !channels.sms && !channels.whatsapp && hasPhone) {
    channels.sms = true;
  }

  return channels;
}

/**
 * Process all active schools and send reminders for eligible students.
 * Returns a summary object for logging / API response.
 */
async function processReminders() {
  // Skip when no channel can reach a parent. Surfaced on /health via getReminderStatus().
  const channelStatus = getReminderChannelStatus();
  _channelStatus = channelStatus;
  if (!channelStatus.enabled) {
    logger.warn('No reminder channel configured — skipping reminder run', { reason: channelStatus.reason });
    return { schools: 0, eligible: 0, sent: 0, failed: 0, skipped: 0, channelsNotConfigured: true, reason: channelStatus.reason };
  }

  // Verify the email provider's connectivity before processing any students.
  // Only needed when email is a channel; SMS-only schools skip it.
  if (channelStatus.email) {
    const emailCheck = await verifySmtp();
    if (!emailCheck.ok) {
      logger.error('Email provider verification failed — aborting reminder run to prevent quota consumption', { error: emailCheck.error });
      return { schools: 0, eligible: 0, sent: 0, failed: 0, skipped: 0, smtpVerifyFailed: true, smtpError: emailCheck.error };
    }
  }

  const summary = { schools: 0, eligible: 0, sent: 0, failed: 0, skipped: 0 };

  const schools = await School.find({ isActive: true }).lean();
  summary.schools = schools.length;

  for (const school of schools) {
    // Per-school reminder kill switch
    if (school.settings && school.settings.reminderEnabled === false) {
      logger.debug('Reminders disabled for school', { schoolId: school.schoolId });
      summary.skipped++;
      continue;
    }

    if (!isInSendWindow(school)) {
      logger.info('Outside send window — skipping school', {
        schoolId: school.schoolId,
        timezone: school.timezone || 'UTC',
        window:   (school.settings && school.settings.reminderTimeWindow) || { startHour: 8, endHour: 18 },
      });
      summary.skipped++;
      continue;
    }

    // Fetch unpaid students with at least one contact the enabled channels can reach.
    // determineReminderChannels decides which channel is used per student.
    const contactClauses = [];
    if (channelStatus.email) contactClauses.push({ parentEmail: { $ne: null, $exists: true } });
    if (channelStatus.sms) contactClauses.push({ parentPhone: { $ne: null, $exists: true } });
    const unpaidStudents = await Student.find({
      schoolId:    school.schoolId,
      feePaid:     false,
      $or:         contactClauses,
      reminderOptOut: { $ne: true },
    });

    for (const student of unpaidStudents) {
      if (!isEligible(student, school)) {
        summary.skipped++;
        continue;
      }

      summary.eligible++;

      try {
        // Fix #1751: Read the stored remainingBalance written by updateStudentBalance
        // (the canonical writer) instead of re-aggregating all payments with an
        // incorrect deletedAt-only filter that counted FAILED, PENDING, REFUNDED and
        // suspicious payments and ignored creditAdjustments.
        //
        // updateStudentBalance is called by every payment pipeline (poller, sync,
        // finalizer, verify) so student.remainingBalance is always up-to-date by the
        // time any reminder tick runs.  Re-aggregating here would re-introduce the
        // divergence this fix is eliminating.
        const remainingBalance = student.remainingBalance != null
          ? student.remainingBalance
          : Math.max(0, (student.feeAmount || 0));

        if (remainingBalance <= 0) {
          summary.skipped++;
          logger.debug('Skipping reminder — already paid', { studentId: student.studentId, schoolId: school.schoolId });
          continue;
        }

        // Idempotency: claim this (school, student, day) slot atomically.
        // The slot is claimed in the 'sending' state and only marked 'sent' once a
        // channel actually delivers. Failed or stale 'sending' claims are re-claimed
        // (up to MAX_ATTEMPTS_PER_DAY) so a transient SMTP/SMS failure is retried
        // the same day instead of consuming the student's reminder (#1997).
        const windowStart = computeWindowStart(school.timezone || 'UTC');
        const claim = await claimReminderSlot(school.schoolId, student.studentId, windowStart);
        if (!claim.claimed) {
          logger.debug('Reminder slot already claimed for today — skipping', {
            studentId: student.studentId,
            schoolId: school.schoolId,
            windowStart,
            reason: claim.reason,
          });
          summary.skipped++;
          continue;
        }

        const escalationLevel = computeEscalationLevel(student);
        const currentPeriod = school.settings?.currentFeePeriod || student.academicYear;
        const channels = determineReminderChannels(student, school);
        const reminderCount = (student.reminderCount || 0) + 1;

        const commonOpts = {
          studentName:      student.name,
          studentId:        student.studentId,
          schoolId:         school.schoolId,
          className:        student.class,
          feeAmount:        student.feeAmount,
          remainingBalance,
          schoolName:       school.name,
          reminderCount,
          escalationLevel,
          paymentDeadline:  student.paymentDeadline,
        };

        const sentChannels = [];
        let anyChannelSent = false;

        // Send email
        if (channels.email) {
          const result = await sendFeeReminder({ ...commonOpts, to: student.parentEmail });
          if (result.sent) {
            sentChannels.push('email');
            anyChannelSent = true;
          }
        }

        // Send SMS
        if (channels.sms) {
          const result = await sendSmsReminder({ ...commonOpts, to: student.parentPhone });
          if (result.sent) {
            sentChannels.push('sms');
            anyChannelSent = true;
          }
        }

        // Send WhatsApp
        if (channels.whatsapp) {
          const result = await sendWhatsAppReminder({ ...commonOpts, to: student.parentPhone });
          if (result.sent) {
            sentChannels.push('whatsapp');
            anyChannelSent = true;
          }
        }

        // Only update tracking fields if at least one channel sent successfully
        if (anyChannelSent) {
          const updateFields = {
            $set: {
              lastReminderSentAt: new Date(),
              reminderPeriod: currentPeriod,
            },
            $inc: { reminderCount: 1 },
          };
          await Promise.all([
            Student.findOneAndUpdate({ _id: student._id, schoolId: school.schoolId }, updateFields),
            ReminderLog.updateOne(
              { schoolId: school.schoolId, studentId: student.studentId, windowStart },
              { $set: { status: 'sent', sentAt: new Date(), escalationLevel, channels: sentChannels } }
            ),
          ]);
          summary.sent++;
          // Successful send — reset circuit
          if (_circuitState !== 'closed') {
            _circuitState = 'closed';
            logger.warn('Circuit closed — provider recovered');
          }
          _consecutiveFailures = 0;
        } else {
          // No channel sent — keep the idempotency record so the same student isn't skipped on the next tick.
          await ReminderLog.updateOne(
            { schoolId: school.schoolId, studentId: student.studentId, windowStart },
            { $set: { status: 'skipped', channels: [] } }
          );
          summary.skipped++;
        }
      } catch (err) {
        summary.failed++;
        _consecutiveFailures++;
        logger.error('Failed to send reminder', {
          studentId: student.studentId,
          schoolId:  school.schoolId,
          error:     err.message,
        });

        if (_consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD && _circuitState === 'closed') {
          _circuitState = 'open';
          _circuitOpenedAt = Date.now();
          logger.warn('Circuit opened — too many consecutive email failures', { consecutiveFailures: _consecutiveFailures });
          break;
        }
        if (_circuitState === 'half-open') {
          _circuitState = 'open';
          _circuitOpenedAt = Date.now();
          logger.warn('Circuit re-opened — email provider still failing');
          break;
        }
      }
    }
  }

  return summary;
}

/**
 * Single scheduler tick — wraps processReminders with error isolation.
 */
async function runReminders() {
  if (_running) {
    logger.warn('Previous reminder run still in progress — skipping tick');
    return;
  }
  _running = true;

  try {
    const summary = await processReminders();
    _lastRunAt = new Date().toISOString();
    _lastRunSummary = { sent: summary.sent, failed: summary.failed, skipped: summary.skipped };
    logger.info('Reminder run complete', summary);
  } catch (err) {
    _lastRunAt = new Date().toISOString();
    _lastRunSummary = { sent: 0, failed: 0, skipped: 0, error: err.message };
    logger.error('Reminder run failed', { error: err.message });
  } finally {
    _running = false;
    // Ping heartbeat after every tick (success or error) so liveness checks can
    // confirm the scheduler loop is still alive.
    try {
      const { ping, WORKER_NAMES } = require('./workerHeartbeat');
      ping(WORKER_NAMES.REMINDER_SCHEDULER);
    } catch (_) { /* non-critical */ }
  }
}

function startReminderScheduler() {
  if (_timer) return;
  
  const channelStatus = getReminderChannelStatus();
  _channelStatus = channelStatus;
  if (!channelStatus.enabled) {
    logger.warn(`Reminder scheduler will not start — ${channelStatus.reason}.`);
    return;
  }
  
  logger.info(`Starting — interval: ${REMINDER_INTERVAL_MS}ms, cooldown: ${REMINDER_COOLDOWN_HOURS}h, maxCount: ${REMINDER_MAX_COUNT}`);

  try {
    const { markStarted, WORKER_NAMES } = require('./workerHeartbeat');
    markStarted(WORKER_NAMES.REMINDER_SCHEDULER);
  } catch (_) { /* non-critical */ }

  // Run once immediately so we don't wait a full interval on startup.
  // Each school's send window gate prevents blasting outside local hours.
  setImmediate(() => runReminders().catch(err => logger.error('Initial reminder run failed', { error: err.message })));

  _timer = setInterval(runReminders, REMINDER_INTERVAL_MS);
  _timer.unref(); // don't block process exit
}

function stopReminderScheduler() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
    try {
      const { markStopped, WORKER_NAMES } = require('./workerHeartbeat');
      markStopped(WORKER_NAMES.REMINDER_SCHEDULER);
    } catch (_) { /* non-critical */ }
    logger.info('Stopped');
  }
}

function getReminderStatus() {
  const channels = _channelStatus || getReminderChannelStatus();
  return {
    enabled: channels.enabled,
    reason: channels.reason,
    schedulerRunning: _timer !== null,
    lastRunAt: _lastRunAt,
    lastRunSummary: _lastRunSummary,
    circuitState: _circuitState,
    consecutiveFailures: _consecutiveFailures,
  };
}

module.exports = { startReminderScheduler, stopReminderScheduler, processReminders, getReminderStatus, getReminderChannelStatus };
