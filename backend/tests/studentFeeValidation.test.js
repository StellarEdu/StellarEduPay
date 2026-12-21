'use strict';

/**
 * Student fee validation tests (#2229).
 *
 * Converted from the ad-hoc backend/tests/verify_fee_validation.js script,
 * which was never executed by Jest because its name did not match *.test.js.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-1234567890abcdef';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost/test';

const mongoose = require('mongoose');
const Student = require('../src/models/studentModel');

function makeStudent(feeAmount) {
  return new Student({
    schoolId: 'SCH1',
    studentId: 'STU1',
    name: 'Test Student',
    class: '10A',
    feeAmount,
  });
}

describe('Student feeAmount validation', () => {
  it('rejects a negative feeAmount', async () => {
    const student = makeStudent(-50);
    await expect(student.validate()).rejects.toThrow(/Fee amount cannot be negative/);
  });

  it('accepts a valid positive feeAmount', async () => {
    const student = makeStudent(500);
    await expect(student.validate()).resolves.toBeUndefined();
    expect(student.feeAmount).toBe(500);
  });

  it('accepts a zero feeAmount (min is 0, used for free categories)', async () => {
    const student = makeStudent(0);
    await expect(student.validate()).resolves.toBeUndefined();
  });
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
});
