const mongoose = require('mongoose');
const { GOC_CONTRIBUTION_STATUS, PAYMENT_MODES } = require('../utils/constants');

// One record per admission: the GOC share of that admission's net profit.
// Created automatically once the admission's commission is fully received.
const gocContributionSchema = new mongoose.Schema(
  {
    admissionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admission',
      required: true,
      unique: true,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Branch',
      required: true,
    },
    // Profit breakdown (snapshot at the time the commission was received)
    commissionReceived: { type: Number, default: 0, min: 0 },
    agentCommission: { type: Number, default: 0, min: 0 },
    netProfit: { type: Number, default: 0, min: 0 },
    gocPercentage: { type: Number, required: true, min: 0, max: 100 },
    gocAmount: { type: Number, default: 0, min: 0 },
    companyAmount: { type: Number, default: 0, min: 0 },

    status: {
      type: String,
      enum: Object.values(GOC_CONTRIBUTION_STATUS),
      default: GOC_CONTRIBUTION_STATUS.PENDING,
    },
    // When the admission's commission became fully received
    eligibleAt: { type: Date, default: Date.now },

    // Transfer of the GOC amount to the GOC account
    transfer: {
      transactionRef: { type: String, trim: true },
      transferDate: Date,
      paymentMode: { type: String, enum: PAYMENT_MODES },
      notes: { type: String, trim: true },
      isAutomatic: { type: Boolean, default: false },
      daybookEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Daybook' },
      transferredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    },

    // Last reversal, kept so the history shows why it is not in the GOC account
    reversal: {
      reversedAt: Date,
      reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      reason: { type: String, trim: true },
    },

    distributionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'GocDistribution',
    },
  },
  { timestamps: true }
);

gocContributionSchema.index({ status: 1 });
gocContributionSchema.index({ branchId: 1 });
gocContributionSchema.index({ eligibleAt: -1 });

module.exports = mongoose.model('GocContribution', gocContributionSchema);
