'use strict';

/**
 * Migration 040: backfill any FeeStructure, Student or PaymentIntent documents
 * still missing `feeCurrency` to 'XLM' (#1804).
 *
 * Migration 037 introduced the field and backfilled documents from per-school
 * defaults. This migration closes any remaining gaps so every fee document
 * carries an explicit currency, matching the model default.
 */

const DEFAULT_FEE_CURRENCY = 'XLM';

async function backfillCollection(collection) {
  const result = await collection.updateMany(
    { $or: [{ feeCurrency: { $exists: false } }, { feeCurrency: null }, { feeCurrency: '' }] },
    { $set: { feeCurrency: DEFAULT_FEE_CURRENCY } }
  );
  return result.modifiedCount || 0;
}

module.exports = {
  version: '040_backfill_default_fee_currency',

  async up(db) {
    const feeStructures = await backfillCollection(db.collection('feestructures'));
    const paymentIntents = await backfillCollection(db.collection('paymentintents'));

    // Student top-level and per-category fee entries.
    const studentsCollection = db.collection('students');
    const topLevel = await studentsCollection.updateMany(
      { $or: [{ feeCurrency: { $exists: false } }, { feeCurrency: null }, { feeCurrency: '' }] },
      { $set: { feeCurrency: DEFAULT_FEE_CURRENCY } }
    );

    let feeEntries = 0;
    const cursor = studentsCollection.find(
      { 'fees.0': { $exists: true } },
      { projection: { fees: 1 } }
    );
    while (await cursor.hasNext()) {
      const student = await cursor.next();
      const fees = Array.isArray(student.fees) ? student.fees : [];
      let changed = false;
      const updated = fees.map((fee) => {
        if (!fee || typeof fee !== 'object' || fee.feeCurrency) return fee;
        changed = true;
        return { ...fee, feeCurrency: DEFAULT_FEE_CURRENCY };
      });
      if (changed) {
        await studentsCollection.updateOne(
          { _id: student._id },
          { $set: { fees: updated } }
        );
        feeEntries += 1;
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      `[migration 040] feeStructures=${feeStructures} ` +
        `paymentIntents=${paymentIntents} ` +
        `students=${topLevel.modifiedCount || 0} ` +
        `studentFeeEntries=${feeEntries}`
    );
  },

  async down() {
    // Data backfill only — leaving feeCurrency set is safe on rollback.
  },
};
