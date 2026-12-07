/**
 * One-off backfill: set confirmedAt on Confirmed admissions created before the field existed.
 * Uses the earliest audit log showing the admission as Confirmed when one exists,
 * otherwise falls back to the admission date.
 *
 * Usage: node seeds/backfillConfirmedAt.js [--dry-run]
 */
require('dotenv').config();
const mongoose = require('mongoose');
const config = require('../config');
const { ADMISSION_STATUS } = require('../utils/constants');
const Admission = require('../models/Admission');
const AuditLog = require('../models/AuditLog');

const dryRun = process.argv.includes('--dry-run');

const run = async () => {
  await mongoose.connect(config.mongodbUri);
  console.log(`Connected to MongoDB${dryRun ? ' (dry run)' : ''}`);

  const admissions = await Admission.find({
    admissionStatus: ADMISSION_STATUS.CONFIRMED,
    confirmedAt: { $exists: false },
  }).select('_id admissionNo admissionDate');

  let fromAudit = 0;
  for (const admission of admissions) {
    const log = await AuditLog.findOne({
      entityId: admission._id,
      'changes.after.admissionStatus': ADMISSION_STATUS.CONFIRMED,
    })
      .sort({ createdAt: 1 })
      .select('createdAt');

    const confirmedAt = log?.createdAt || admission.admissionDate;
    if (log) fromAudit++;

    if (!dryRun) {
      // updateOne skips the save hooks, so other derived fields are left untouched
      await Admission.updateOne({ _id: admission._id }, { $set: { confirmedAt } });
    }
  }

  console.log(
    `${dryRun ? 'Would update' : 'Updated'} ${admissions.length} admissions ` +
      `(${fromAudit} from audit log, ${admissions.length - fromAudit} from admission date)`
  );
  await mongoose.disconnect();
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
