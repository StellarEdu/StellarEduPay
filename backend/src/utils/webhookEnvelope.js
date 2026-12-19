'use strict';

/**
 * Outbound webhook event envelope (#1815).
 *
 * Every delivery declares the envelope version it was built with (`apiVersion`)
 * and, for endpoint-scoped deliveries, a per-endpoint `sequence` number. The
 * sequence increases monotonically for each endpoint, so a consumer can detect
 * gaps and reorder out-of-order arrivals. Retries reuse the original sequence.
 *
 * Replayed deliveries (#2200) carry the original `eventId` so integrators can
 * deduplicate on it, plus a `replayOf` reference identifying the delivery that
 * was replayed.
 */

const WEBHOOK_API_VERSION = '2026-10-01';

/**
 * @param {object} params
 * @param {string} params.event
 * @param {string} params.timestamp  ISO-8601 time the body was built
 * @param {object} params.data       PII-filtered payload
 * @param {number|null} [params.sequence] per-endpoint sequence, null for legacy single-URL deliveries
 * @param {string|null} [params.eventId] stable event identifier, preserved across replays
 * @param {string|null} [params.replayOf] delivery id this envelope replays, if any
 * @returns {object} the JSON body to serialise and sign
 */
function buildEventBody({ event, timestamp, data, sequence = null, eventId = null, replayOf = null }) {
  const body = { event, timestamp, apiVersion: WEBHOOK_API_VERSION, data };
  if (sequence !== null && sequence !== undefined) body.sequence = sequence;
  if (eventId !== null && eventId !== undefined) body.eventId = eventId;
  if (replayOf !== null && replayOf !== undefined) body.replayOf = replayOf;
  return body;
}

module.exports = { WEBHOOK_API_VERSION, buildEventBody };