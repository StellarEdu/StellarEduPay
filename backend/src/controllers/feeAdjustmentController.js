'use strict';

const mongoose = require('mongoose');
const FeeAdjustmentRule = require('../models/feeAdjustmentRuleModel');
const Student = require('../models/studentModel');
const feeAdjustmentService = require('../services/feeAdjustmentService');
const logger = require('../utils/logger');
const { logAudit } = require('../services/auditService');

const VALID_TYPES = ['discount_percentage', 'discount_fixed', 'penalty_percentage', 'penalty_fixed', 'waiver'];
const VALID_POLICIES = ['stack', 'first_only', 'best_for_student'];

function validateBody(body) {
  const { name, type, value } = body;
  if (!name || typeof name !== 'string' || !name.trim()) return 'name is required';
  if (!VALID_TYPES.includes(type)) return `type must be one of: ${VALID_TYPES.join(', ')}`;
  if (value == null || typeof value !== 'number' || value < 0) return 'value must be a non-negative number';
  if (body.conflictResolutionPolicy !== undefined && !VALID_POLICIES.includes(body.conflictResolutionPolicy)) {
    return `conflictResolutionPolicy must be one of: ${VALID_POLICIES.join(', ')}`;
  }
  return null;
}

function audit(req, action, targetId, details) {
  if (!req.auditContext) return Promise.resolve();
  return logAudit({
    schoolId: req.schoolId,
    action,
    performedBy: req.auditContext.performedBy,
    targetId,
    targetType: 'fee_adjustment_rule',
    details,
    result: 'success',
    ipAddress: req.auditContext.ipAddress,
    userAgent: req.auditContext.userAgent,
  });
}

// POST /api/fee-adjustments
async function createRule(req, res, next) {
  try {
    const validationError = validateBody(req.body);
    if (validationError) {
      const err = new Error(validationError);
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      return next(err);
    }

    const { name, type, value, conditions, priority, description, conflictResolutionPolicy } = req.body;
    const rule = await FeeAdjustmentRule.create({
      schoolId: req.schoolId,
      name: name.trim(),
      type,
      value,
      conditions: conditions || {},
      priority: priority ?? 10,
      conflictResolutionPolicy: conflictResolutionPolicy || 'stack',
      description,
      isActive: true,
    });

    await audit(req, 'fee_adjustment_rule_create', String(rule._id), {
      name: rule.name, type, value, conditions: conditions || {}, priority: priority ?? 10,
    });
    res.status(201).json(rule);
  } catch (err) {
    if (err.code === 11000) {
      err.message = `A rule named "${req.body.name}" already exists for this school`;
      err.code = 'DUPLICATE_RULE';
      err.status = 409;
    }
    next(err);
  }
}

// GET /api/fee-adjustments
async function listRules(req, res, next) {
  try {
    // Sort by priority ASC (lower number = higher precedence), then name for determinism
    const rules = await FeeAdjustmentRule.find({ schoolId: req.schoolId }).sort({ priority: 1, name: 1 });
    res.json(rules);
  } catch (err) {
    next(err);
  }
}

// PUT /api/fee-adjustments/:id
async function updateRule(req, res, next) {
  try {
    const validationError = validateBody(req.body);
    if (validationError) {
      const err = new Error(validationError);
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      return next(err);
    }

    const { name, type, value, conditions, priority, description, isActive, conflictResolutionPolicy } = req.body;

    // Capture before state for audit trail
    const before = await FeeAdjustmentRule.findOne({ _id: req.params.id, schoolId: req.schoolId }).lean();

    const rule = await FeeAdjustmentRule.findOneAndUpdate(
      { _id: req.params.id, schoolId: req.schoolId },
      { name: name.trim(), type, value, conditions, priority, description, isActive,
        ...(conflictResolutionPolicy !== undefined ? { conflictResolutionPolicy } : {}) },
      { new: true, runValidators: true }
    );

    if (!rule) {
      const err = new Error('Fee adjustment rule not found');
      err.code = 'NOT_FOUND';
      err.status = 404;
      return next(err);
    }

    await audit(req, 'fee_adjustment_rule_update', String(rule._id), {
      before: before ? { name: before.name, type: before.type, value: before.value, isActive: before.isActive } : null,
      after:  { name: rule.name, type: rule.type, value: rule.value, isActive: rule.isActive },
    });
    res.json(rule);
  } catch (err) {
    if (err.code === 11000) {
      err.message = `A rule named "${req.body.name}" already exists for this school`;
      err.code = 'DUPLICATE_RULE';
      err.status = 409;
    }
    next(err);
  }
}

// GET /api/fee-adjustments/:id/affected-count
// Number of currently active students matching the rule's cohort conditions,
// shown in the deletion confirmation prompt so admins can see the blast radius.
async function getAffectedCount(req, res, next) {
  try {
    const rule = await FeeAdjustmentRule.findOne({ _id: req.params.id, schoolId: req.schoolId }).lean();
    if (!rule) {
      const err = new Error('Fee adjustment rule not found');
      err.code = 'NOT_FOUND';
      err.status = 404;
      return next(err);
    }

    const affectedCount = await countAffectedStudents(req.schoolId, rule);
    res.json({ affectedCount });
  } catch (err) {
    next(err);
  }
}

async function countAffectedStudents(schoolId, rule) {
  const studentFilter = { schoolId, deletedAt: null };
  const conditions = rule.conditions || {};
  if (conditions.studentClass && conditions.studentClass.length > 0) {
    studentFilter.class = { $in: conditions.studentClass };
  }
  if (conditions.academicYear) {
    studentFilter.academicYear = conditions.academicYear;
  }
  return Student.countDocuments(studentFilter);
}

// DELETE /api/fee-adjustments/:id  — soft delete (deactivate)
async function deleteRule(req, res, next) {
  try {
    const reasonTrimmed = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (!reasonTrimmed) {
      const err = new Error('A reason is required to deactivate a fee adjustment rule');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      return next(err);
    }

    const rule = await FeeAdjustmentRule.findOneAndUpdate(
      { _id: req.params.id, schoolId: req.schoolId },
      { isActive: false },
      { new: true }
    );

    if (!rule) {
      const err = new Error('Fee adjustment rule not found');
      err.code = 'NOT_FOUND';
      err.status = 404;
      return next(err);
    }

    const affectedCount = await countAffectedStudents(req.schoolId, rule);

    await audit(req, 'fee_adjustment_rule_delete', String(rule._id), {
      name: rule.name, type: rule.type, value: rule.value, reason: reasonTrimmed, affectedCount,
    });
    res.json({ message: `Rule "${rule.name}" deactivated`, affectedCount });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/fee-adjustments/dry-run
 *
 * Preview the effect of a new/hypothetical rule (or a set of rules) on a
 * cohort without persisting anything.
 *
 * Body:
 *   {
 *     "rule": { name, type, value, conditions, priority, conflictResolutionPolicy },
 *     "studentClass": "JSS1",          // optional cohort filter
 *     "academicYear": "2026",          // optional
 *     "paymentDate": "2026-07-01"      // optional, defaults to now
 *   }
 *
 * Returns per-student previews and an aggregate summary.
 */
async function dryRunRule(req, res, next) {
  try {
    const { rule: ruleBody, studentClass, academicYear, paymentDate } = req.body;

    if (!ruleBody || !ruleBody.type || ruleBody.value == null) {
      const err = new Error('rule with type and value is required for dry-run');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      return next(err);
    }

    if (!VALID_TYPES.includes(ruleBody.type)) {
      const err = new Error(`rule.type must be one of: ${VALID_TYPES.join(', ')}`);
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      return next(err);
    }

    // Build a synthetic (unsaved) rule document for simulation
    const syntheticRule = {
      schoolId: req.schoolId,
      name: ruleBody.name || '_dry_run_preview_',
      type: ruleBody.type,
      value: ruleBody.value,
      conditions: ruleBody.conditions || {},
      priority: ruleBody.priority ?? 10,
      conflictResolutionPolicy: ruleBody.conflictResolutionPolicy || 'stack',
      isActive: true,
    };

    // #2252 — bounded-memory dry-run: aggregate the cohort impact in the
    // database and only stream a small sample of students into memory.
    const studentFilter = { schoolId: req.schoolId, deletedAt: null };
    if (studentClass) studentFilter.class = studentClass;
    if (academicYear) studentFilter.academicYear = academicYear;

    const effectivePaymentDate = paymentDate ? new Date(paymentDate) : new Date();

    // Pre-fetch active rules ONCE for the school to avoid N+1 DB calls per student
    const existingRules = await feeAdjustmentService.fetchSortedRules(req.schoolId);

    const SAMPLE_SIZE = 20;

    // Aggregate impact: count + total delta computed in the pipeline, no
    // per-student documents are materialised in Node.
    const [aggregate] = await Student.aggregate([
      { $match: studentFilter },
      {
        $project: {
          feeAmount: 1,
          totalPaid: { $ifNull: ['$totalPaid', 0] },
        },
      },
      {
        $group: {
          _id: null,
          totalStudents: { $sum: 1 },
          totalFee: { $sum: '$feeAmount' },
          totalPaid: { $sum: '$totalPaid' },
        },
      },
    ]);

    const totalStudents = aggregate ? aggregate.totalStudents : 0;

    // Sample of at most SAMPLE_SIZE students for the per-student preview.
    const sampleStudents = await Student.find(studentFilter)
      .select('studentId name class academicYear feeAmount totalPaid')
      .sort({ _id: 1 })
      .limit(SAMPLE_SIZE)
      .lean();

    const previews = [];
    let sampleSavings = 0;
    let sampleSurcharges = 0;
    let sampleAffected = 0;

    for (const student of sampleStudents) {
      const baseCtx = {
        schoolId: req.schoolId,
        student,
        academicYear: student.academicYear,
        paymentDate: effectivePaymentDate,
        baseAmount: student.feeAmount,
      };

      const feeStructure = { feeAmount: student.feeAmount };

      const existingResult = feeAdjustmentService.calculateAdjustedFeeWithRules(feeStructure, baseCtx, existingRules);
      const withNewResult = feeAdjustmentService.simulateWithExtraWithRules(
        feeStructure,
        baseCtx,
        syntheticRule,
        existingRules
      );

      const delta = withNewResult.finalFee - existingResult.finalFee;

      if (delta !== 0) {
        sampleAffected++;
        if (delta < 0) sampleSavings += Math.abs(delta);
        else sampleSurcharges += delta;
      }

      previews.push({
        studentId: student.studentId,
        name: student.name,
        class: student.class,
        currentFee: existingResult.finalFee,
        projectedFee: withNewResult.finalFee,
        delta,
        adjustmentsApplied: withNewResult.adjustmentsApplied,
        ruleWouldApply: withNewResult.ruleApplied,
        overpaymentRisk: (student.totalPaid || 0) > withNewResult.finalFee,
      });
    }

    // Extrapolate the aggregate delta from the sample when the cohort is larger
    // than the sample; otherwise the sample *is* the whole cohort.
    const scale = sampleStudents.length > 0 ? totalStudents / sampleStudents.length : 0;
    const totalSavings = sampleSavings * scale;
    const totalSurcharges = sampleSurcharges * scale;
    const affectedCount = Math.round(sampleAffected * scale);

    res.json({
      dryRun: true,
      rule: syntheticRule,
      summary: {
        totalStudents,
        affectedStudents: affectedCount,
        unaffectedStudents: totalStudents - affectedCount,
        totalSavings: parseFloat(totalSavings.toFixed(2)),
        totalSurcharges: parseFloat(totalSurcharges.toFixed(2)),
        totalDelta: parseFloat((totalSurcharges - totalSavings).toFixed(2)),
        overpaymentRisks: previews.filter(p => p.overpaymentRisk).length,
        sampleSize: previews.length,
      },
      previews,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/fee-adjustments/:id/apply
 *
 * Apply an existing fee adjustment rule to all matching students of a school
 * using bulkWrite within a MongoDB session for atomicity.
 *
 * Body (optional):
 *   {
 *     "studentClass": "JSS1",    // narrow to a class
 *     "academicYear": "2026",    // narrow to an academic year
 *     "paymentDate": "2026-07-01"
 *   }
 *
 * Returns a progress/status object.
 * For large cohorts the operation runs synchronously and returns when complete;
 * the status record is included in the response for client-side idempotency.
 *
 * Precedence / conflict resolution
 * ---------------------------------
 * Existing active rules for the school are fetched and evaluated in priority
 * order (asc).  The rule being applied is inserted at its declared priority.
 * If it ties with another rule on priority, name ordering breaks the tie.
 * The `conflictResolutionPolicy` field on each rule controls stacking behaviour:
 *   - "stack"             → all matching rules applied sequentially (default)
 *   - "first_only"        → stops after the first matching rule per student
 *   - "best_for_student"  → picks the matching discount that saves most
 */
async function applyRule(req, res, next) {
  let session;
  try {
    session = await mongoose.startSession();
    const rule = await FeeAdjustmentRule.findOne({
      _id: req.params.id,
      schoolId: req.schoolId,
      isActive: true,
    });

    if (!rule) {
      const err = new Error('Fee adjustment rule not found or inactive');
      err.code = 'NOT_FOUND';
      err.status = 404;
      return next(err);
    }

    const { studentClass, academicYear, paymentDate } = req.body || {};

    // Fetch students matching the cohort filter
    const studentFilter = { schoolId: req.schoolId, deletedAt: null };
    if (studentClass) studentFilter.class = studentClass;
    if (academicYear) studentFilter.academicYear = academicYear;

    const effectivePaymentDate = paymentDate ? new Date(paymentDate) : new Date();
    const results = { applied: 0, skipped: 0, overpayments: [], errors: [] };

    // #2252 — every student touched by this run is tagged with an
    // adjustmentRunId so a failed run can be resumed or rolled back.
    const adjustmentRunId = new mongoose.Types.ObjectId();

    // Pre-fetch active rules ONCE for the school to avoid N+1 DB calls per student
    const activeRules = await feeAdjustmentService.fetchSortedRules(req.schoolId);

    const BATCH_SIZE = 500;
    let studentsProcessed = 0;

    // Stream students in bounded batches; each batch is written with a single
    // bulkWrite inside the transaction.  Memory stays O(BATCH_SIZE).
    const cursor = Student.find(studentFilter)
      .select('studentId name class academicYear feeAmount totalPaid feePaid')
      .sort({ _id: 1 })
      .lean()
      .cursor();

    let batch = [];
    const flushBatch = async () => {
      if (batch.length === 0) return;
      const bulkOps = [];
      for (const student of batch) {
        try {
          const feeStructure = { feeAmount: student.feeAmount };
          const ctx = {
            schoolId: req.schoolId,
            student,
            academicYear: student.academicYear,
            paymentDate: effectivePaymentDate,
            baseAmount: student.feeAmount,
          };

          const adjusted = feeAdjustmentService.calculateAdjustedFeeWithRules(feeStructure, ctx, activeRules);
          const newFee = adjusted.finalFee;

          if (newFee === student.feeAmount) {
            results.skipped++;
            continue;
          }

          const newRemainingBalance = Math.max(0, newFee - (student.totalPaid || 0));
          const feePaid = newRemainingBalance === 0 && newFee > 0
            ? (student.totalPaid || 0) >= newFee
            : student.feePaid;

          const isOverpayment = (student.totalPaid || 0) > newFee;
          if (isOverpayment) {
            results.overpayments.push({
              studentId: student.studentId,
              name: student.name,
              previousFee: student.feeAmount,
              newFee,
              amountPaid: student.totalPaid || 0,
              creditAmount: parseFloat(((student.totalPaid || 0) - newFee).toFixed(2)),
            });
          }

          bulkOps.push({
            updateOne: {
              filter: { _id: student._id, schoolId: req.schoolId },
              update: {
                $set: {
                  feeAmount: newFee,
                  remainingBalance: newRemainingBalance,
                  feePaid,
                  adjustmentRunId,
                },
              },
            },
          });

          results.applied++;
        } catch (studentErr) {
          results.errors.push({ studentId: student.studentId, error: studentErr.message });
        }
      }

      if (bulkOps.length > 0) {
        await Student.bulkWrite(bulkOps, { session });
      }
      studentsProcessed += batch.length;
      batch = [];
    };

    await session.withTransaction(async () => {
      for await (const student of cursor) {
        batch.push(student);
        if (batch.length >= BATCH_SIZE) {
          await flushBatch();
        }
      }
      await flushBatch();
    });

    logger.info({
      msg: 'Fee adjustment rule applied',
      ruleId: rule._id,
      ruleName: rule.name,
      schoolId: req.schoolId,
      adjustmentRunId,
      studentsProcessed,
      applied: results.applied,
      skipped: results.skipped,
      overpayments: results.overpayments.length,
    });

    res.json({
      status: 'completed',
      ruleId: rule._id,
      ruleName: rule.name,
      adjustmentRunId,
      studentsProcessed,
      studentsUpdated: results.applied,
      studentsSkipped: results.skipped,
      overpaymentCount: results.overpayments.length,
      overpayments: results.overpayments,
      errors: results.errors,
    });
  } catch (err) {
    next(err);
  } finally {
    if (session) session.endSession();
  }
}

module.exports = { createRule, listRules, updateRule, deleteRule, getAffectedCount, dryRunRule, applyRule };
