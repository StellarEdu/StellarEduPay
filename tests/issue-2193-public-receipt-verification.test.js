'use strict';

jest.mock('../backend/src/models/receiptModel', () => ({ findOne: jest.fn() }));
jest.mock('../backend/src/models/schoolModel', () => ({ findOne: jest.fn() }));
jest.mock('../backend/src/models/studentModel', () => ({ findOne: jest.fn() }));
jest.mock('../backend/src/services/receiptService', () => ({
  createReceipt: jest.fn(),
  verifyReceiptSignature: jest.fn(),
}));

const Receipt = require('../backend/src/models/receiptModel');
const School = require('../backend/src/models/schoolModel');
const Student = require('../backend/src/models/studentModel');
const { verifyReceiptSignature } = require('../backend/src/services/receiptService');
const { verifyReceipt } = require('../backend/src/controllers/paymentAdminController');

function makeLean(value) {
  return { select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(value) })) };
}

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

describe('Issue #2193 - public receipt verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('accepts realistic string school and student IDs', async () => {
    const receiptId = '64b000000000000000000001';
    const receipt = {
      _id: receiptId,
      schoolId: 'SCH-3F2A',
      studentId: 'STU-ALICE',
      amount: 250,
      assetCode: 'XLM',
      txHash: 'abc123',
      confirmedAt: new Date('2026-03-24T10:00:00Z'),
      signature: 'valid',
    };
    Receipt.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(receipt) });
    School.findOne.mockReturnValue(makeLean({ name: 'Lincoln High' }));
    Student.findOne.mockReturnValue(makeLean({ name: 'Alice Johnson' }));
    verifyReceiptSignature.mockReturnValue(true);

    const req = { params: { schoolId: 'SCH-3F2A', receiptId } };
    const res = makeRes();
    const next = jest.fn();

    await verifyReceipt(req, res, next);

    expect(Receipt.findOne).toHaveBeenCalledWith({ _id: receiptId, schoolId: 'SCH-3F2A' });
    expect(School.findOne).toHaveBeenCalledWith({ schoolId: 'SCH-3F2A' });
    expect(Student.findOne).toHaveBeenCalledWith({
      schoolId: 'SCH-3F2A',
      studentId: 'STU-ALICE',
    });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      valid: true,
      school: expect.objectContaining({ name: 'Lincoln High', schoolId: 'SCH-3F2A' }),
      studentMaskedName: 'Alice J.',
      amount: 250,
    }));
    expect(next).not.toHaveBeenCalled();
  });

  test('rejects an invalid receipt ID instead of querying Mongo', async () => {
    const req = { params: { schoolId: 'SCH-3F2A', receiptId: 'not-an-object-id' } };
    const res = makeRes();
    const next = jest.fn();

    await verifyReceipt(req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid receipt ID',
      code: 'VALIDATION_ERROR',
    });
    expect(Receipt.findOne).not.toHaveBeenCalled();
  });
});
