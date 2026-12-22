'use strict';

const express = require('express');
const router = express.Router();
const {
  createPaymentPlan,
  getPaymentPlan,
  updateInstallmentStatus,
  cancelPaymentPlan,
} = require('../controllers/paymentPlanController');
const { resolveSchool } = require('../middleware/schoolContext');
const { requireSchoolAuth } = require('../middleware/auth');
const { auditContext } = require('../middleware/auditContext');
const { validateStudentIdParam, validateInstallmentIndexParam } = require('../middleware/validate');

router.use(resolveSchool);

router.post('/:studentId', requireSchoolAuth(['owner', 'staff']), auditContext, validateStudentIdParam, createPaymentPlan);
router.get('/:studentId', requireSchoolAuth(['owner', 'staff', 'read_only']), validateStudentIdParam, getPaymentPlan);
router.patch('/:studentId/installment/:installmentIndex', requireSchoolAuth(['owner', 'staff']), auditContext, validateStudentIdParam, validateInstallmentIndexParam, updateInstallmentStatus);
router.delete('/:studentId', requireSchoolAuth(['owner', 'staff']), auditContext, validateStudentIdParam, cancelPaymentPlan);

module.exports = router;