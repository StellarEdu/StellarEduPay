'use strict';

/**
 * CSV column-limit tests (#2229).
 *
 * Converted from the ad-hoc backend/tests/test_csv_column_limits.js script,
 * which was never executed by Jest because its name did not match *.test.js.
 */

const { parseCsvBuffer } = require('../src/controllers/studentController');

const createBuffer = (csvContent) => Buffer.from(csvContent);
const NL = '\n';

describe('parseCsvBuffer column limits', () => {
  it('accepts a single column', async () => {
    const rows = await parseCsvBuffer(createBuffer(`header${NL}value1`));
    expect(rows).toHaveLength(1);
    expect(rows[0].header).toBe('value1');
  });

  it('accepts up to 20 columns', async () => {
    const csv = Array.from({ length: 20 }, (_, i) => `h${i}`).join(',') + NL +
      Array.from({ length: 20 }, (_, i) => `v${i}`).join(',');
    const rows = await parseCsvBuffer(createBuffer(csv));
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0])).toHaveLength(20);
  });

  it('rejects 21 columns with CSV_INVALID_FORMAT', async () => {
    const csv = Array.from({ length: 21 }, (_, i) => `h${i}`).join(',') + NL +
      Array.from({ length: 21 }, (_, i) => `v${i}`).join(',');
    await expect(parseCsvBuffer(createBuffer(csv))).rejects.toMatchObject({
      code: 'CSV_INVALID_FORMAT',
      status: 400,
    });
  });
});
