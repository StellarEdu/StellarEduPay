'use strict';

/**
 * Shared CSV helpers (Issue #1544).
 *
 * Every CSV produced by the API must go through csvEscape so that cells are
 * both RFC 4180-safe and neutralised against spreadsheet formula injection
 * (CWE-1236).
 */

const { Transform, pipeline } = require('stream');

// Characters that make Excel / LibreOffice / Google Sheets treat a cell as a
// formula (or, for tab/CR, allow a formula to be smuggled past the check).
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

// Plain numbers (including negatives such as -25.5) are safe to emit as-is:
// spreadsheet apps parse them as numbers, not formulas. Issue #2249.
const NUMERIC_VALUE = /^-?\d+(\.\d+)?$/;

/**
 * Escape a single CSV field value per RFC 4180.
 * Wraps in double-quotes when the value contains a comma, double-quote, CR or LF.
 * Internal double-quotes are doubled ("").
 * Leading formula-injection characters (=, +, -, @, tab, CR) are prefixed with
 * a single-quote so spreadsheet apps do not evaluate them as formulas, except
 * for plain numeric values (numbers or strings matching /^-?\d+(\.\d+)?$/),
 * which are emitted unchanged so spreadsheets keep them numeric (#2249).
 *
 * @param {*} value
 * @returns {string}
 */
function csvEscape(value) {
  let str = String(value ?? '');
  const isNumeric = typeof value === 'number' || NUMERIC_VALUE.test(str);
  if (!isNumeric && FORMULA_TRIGGER.test(str)) {
    str = `'${str}`;
  }
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Build one CSV row from an array of values.
 * @param {Array<*>} values
 * @returns {string}
 */
function csvRow(values) {
  return values.map(csvEscape).join(',');
}

/**
 * Build a Transform stream that turns a stream of documents into CSV lines.
 *
 * The transform is object-mode on the writable side (Mongo cursors emit plain
 * objects) and byte-mode on the readable side, so it can be piped straight
 * into an HTTP response. Using a Transform (rather than a `data` listener)
 * lets `stream.pipeline` apply backpressure end-to-end and destroy the source
 * cursor when the destination closes early (Issue #1611).
 *
 * @param {(doc: *) => Array<*>} toRow maps a document to an array of cells
 * @param {string[]} [header] optional header row written before any document
 * @returns {Transform}
 */
function csvTransform(toRow, header) {
  let wroteHeader = false;
  return new Transform({
    writableObjectMode: true,
    transform(doc, _encoding, callback) {
      try {
        let line = '';
        if (!wroteHeader && Array.isArray(header)) {
          wroteHeader = true;
          line += csvRow(header) + '\n';
        }
        line += csvRow(toRow(doc)) + '\n';
        callback(null, line);
      } catch (err) {
        callback(err);
      }
    },
  });
}

/**
 * Marker appended to a CSV response when the export fails after the headers
 * have already been flushed, so a truncated download is detectable (#2247).
 */
const TRUNCATION_MARKER = '#INCOMPLETE_EXPORT\n';

/**
 * Stream a Mongo cursor (or any readable of documents) to an HTTP response as
 * CSV using `stream.pipeline`, so back-pressure is honoured end-to-end and the
 * cursor is destroyed as soon as the client disconnects (#2247).
 *
 * Headers are written before the pipeline starts; if the pipeline fails after
 * that point the response is destroyed and the truncation marker is appended
 * so the client can tell the export is incomplete.
 *
 * @param {import('stream').Readable} source
 * @param {(doc: *) => Array<*>} toRow
 * @param {string[]} header
 * @param {import('http').ServerResponse} res
 * @returns {Promise<void>} resolves when the response has been fully written
 */
function streamCsvToResponse(source, toRow, header, res) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Transfer-Encoding', 'chunked');

  return new Promise((resolve, reject) => {
    pipeline(source, csvTransform(toRow, header), res, (err) => {
      if (!err) return resolve();
      if (res.headersSent && !res.writableEnded) {
        try {
          res.write(TRUNCATION_MARKER);
        } catch (_) {
          // Response already gone; nothing more we can signal.
        }
      }
      if (res.headersSent) {
        res.destroy(err);
        return resolve();
      }
      reject(err);
    });
  });
}

module.exports = {
  csvEscape,
  csvRow,
  csvTransform,
  streamCsvToResponse,
  TRUNCATION_MARKER,
  FORMULA_TRIGGER,
};
