'use strict';

const express = require('express');
const router = express.Router();
const { listBalances, syncBalances, claimBalance } = require('../controllers/claimableBalanceController');
const { resolveSchool } = require('../middleware/schoolContext');
const { requireSchoolAuth } = require('../middleware/auth');
const { auditContext } = require('../middleware/auditContext');

router.use(resolveSchool);

router.get('/', requireSchoolAuth(['owner', 'staff', 'read_only']), listBalances);
router.post('/sync', requireSchoolAuth(['owner', 'staff']), auditContext, syncBalances);
router.post('/:id/claim', requireSchoolAuth(['owner', 'staff']), auditContext, claimBalance);

module.exports = router;
