'use strict';

/**
 * Timezone helpers shared by reportService and reminderService.
 *
 * Issue #2254 — localDayStartUTC was extracted from reportService so that
 * reminderService can compute the true local midnight of a school's day
 * instead of UTC midnight of the local date.
 */

/**
 * Convert a local calendar date string (YYYY-MM-DD) and an IANA timezone to a
 * UTC Date representing the **start** of that calendar day in that timezone.
 *
 * Uses the Intl API to find the UTC offset at that local midnight, so it handles
 * DST transitions correctly (e.g. on the day clocks go forward/back, the
 * calendar day is shorter/longer than 24 h).
 *
 * Issue #1572 — replaces the old pattern of appending 'T00:00:00.000Z' which
 * forced UTC boundaries regardless of the school's timezone.
 *
 * @param {string} dateStr   YYYY-MM-DD local calendar date
 * @param {string} timezone  IANA timezone (e.g. 'Pacific/Port_Moresby', 'America/New_York')
 * @returns {Date}           UTC Date for the start of that local day
 */
function localDayStartUTC(dateStr, timezone) {
  // Parse the local date parts
  const [year, month, day] = dateStr.split('-').map(Number);

  // Build a reference instant: treat the date as UTC midnight first, then use
  // Intl to find what UTC offset applies in the target timezone at that time.
  // We iterate once because the offset itself can change near midnight.
  let approxUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);

  // Determine the UTC offset (in minutes) that the timezone has at this moment.
  // We use Intl.DateTimeFormat to format the same instant in the target timezone
  // and in UTC, then diff the two representations.
  for (let pass = 0; pass < 2; pass++) {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    // Format the approxUtc instant in the target timezone
    const parts = fmt.formatToParts(new Date(approxUtc));
    const get = (type) => parseInt(parts.find(p => p.type === type).value, 10);
    const localYear  = get('year');
    const localMonth = get('month');
    const localDay   = get('day');
    const localHour  = get('hour') % 24; // guard against 24:00 representation
    const localMin   = get('minute');
    const localSec   = get('second');

    // Compute how far off we are from local midnight
    const localMsFromMidnight = (localHour * 3600 + localMin * 60 + localSec) * 1000;
    // Also adjust if the date shifted (can happen near DST transitions)
    const dateDiff = Date.UTC(year, month - 1, day) -
                     Date.UTC(localYear, localMonth - 1, localDay);

    approxUtc = approxUtc - localMsFromMidnight + dateDiff;
  }

  return new Date(approxUtc);
}

/**
 * UTC Date for the **exclusive** end of a local calendar day: i.e. the start
 * of the next calendar day in the timezone. Used in half-open interval queries:
 *   confirmedAt >= localDayStartUTC(startDate)
 *   confirmedAt <  localDayEndUTC(endDate)
 *
 * A half-open interval avoids the '23:59:59.999' millisecond edge case.
 *
 * @param {string} dateStr   YYYY-MM-DD local calendar date
 * @param {string} timezone  IANA timezone
 * @returns {Date}
 */
function localDayEndUTC(dateStr, timezone) {
  // End of day = start of the *next* calendar day
  const [year, month, day] = dateStr.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1)); // safe — Date handles overflow
  const nextStr = next.toISOString().slice(0, 10);           // YYYY-MM-DD of next day
  return localDayStartUTC(nextStr, timezone);
}

/**
 * Local calendar date (YYYY-MM-DD) of an instant in the given timezone.
 *
 * @param {Date} [date]     instant to convert (defaults to now)
 * @param {string} timezone IANA timezone
 * @returns {string}        YYYY-MM-DD
 */
function localDateString(date, timezone) {
  const opts = { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' };
  const parts = new Intl.DateTimeFormat('en-CA', opts).formatToParts(date || new Date());
  return parts.map(p => p.value).join('').slice(0, 10);
}

/**
 * UTC Date for the start of the local calendar day containing `date` in the
 * given timezone. This is the true local midnight instant, so a school far
 * from UTC never gets two reminders in one local day (Issue #2254).
 *
 * @param {string} timezone IANA timezone
 * @param {Date} [date]     instant to locate the local day for (defaults to now)
 * @returns {Date}
 */
function localDayStartUTCForInstant(timezone, date) {
  return localDayStartUTC(localDateString(date, timezone), timezone);
}

module.exports = {
  localDayStartUTC,
  localDayEndUTC,
  localDateString,
  localDayStartUTCForInstant,
};
