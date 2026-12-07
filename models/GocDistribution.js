const mongoose = require('mongoose');

// Final split of the accumulated GOC account balance across the GOC shares.
const gocDistributionSchema = new mongoose.Schema(
  {
    distributionDate: {
      type: Date,
      required: true,
      default: Date.now,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: [1, 'Nothing to distribute'],
    },
    shares: [
      {
        _id: false,
        key: { type: String, required: true },
        name: { type: String, required: true },
        percentage: { type: Number, required: true },
        amount: { type: Number, required: true },
      },
    ],
    contributionCount: { type: Number, default: 0 },
    notes: { type: String, trim: true },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

gocDistributionSchema.index({ distributionDate: -1 });

module.exports = mongoose.model('GocDistribution', gocDistributionSchema);
