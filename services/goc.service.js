const mongoose = require('mongoose');
const Admission = require('../models/Admission');
const Journal = require('../models/Journal');
const Payment = require('../models/Payment');
const GocContribution = require('../models/GocContribution');
const GocDistribution = require('../models/GocDistribution');
const DaybookService = require('./daybook.service');
const AppError = require('../utils/AppError');
const { getPaginationOptions, formatPaginationResponse } = require('../utils/helpers');
const {
  ADMISSION_STATUS,
  GOC_CONFIG,
  GOC_CONTRIBUTION_STATUS,
  PAYMENT_MODES,
} = require('../utils/constants');

const { PENDING, TRANSFERRED, DISTRIBUTED } = GOC_CONTRIBUTION_STATUS;

class GocService {
  /**
   * Net profit of one admission:
   *   commission received by the company − commission owed to agents.
   * SC collected by an agent (journal) is counted as received: it is the agent's
   * fee, self-paid, and is also part of the agent commission subtracted below.
   */
  calculateBreakdown(admission) {
    const sc = admission.serviceCharge || {};
    const commissionReceived = (sc.received || 0) + (sc.collectedByAgent || 0);
    const agentCommission = admission.agents?.totalAgentFee || admission.agent?.agentFee || 0;
    const netProfit = Math.max(0, commissionReceived - agentCommission);
    const gocAmount = Math.round((netProfit * GOC_CONFIG.PERCENTAGE) / 100);

    return {
      commissionReceived,
      agentCommission,
      netProfit,
      gocPercentage: GOC_CONFIG.PERCENTAGE,
      gocAmount,
      companyAmount: netProfit - gocAmount,
    };
  }

  /**
   * An admission's commission counts as received by the company when it is not
   * cancelled, has an agreed commission, nothing is due, and agents are not
   * holding any SC that belongs to the company.
   *
   * SC an agent collected (unsettled sc_collected_by_agent journal) is first kept
   * by the agent as their own commission; only the part beyond that is still
   * owed to the company.
   */
  async isCommissionReceived(admission) {
    if (admission.isDeleted) return false;
    if (admission.admissionStatus === ADMISSION_STATUS.CANCELLED) return false;
    const sc = admission.serviceCharge || {};
    if (!(sc.agreed > 0) || (sc.due || 0) > 0) return false;

    const journals = await Journal.find({
      admissionId: admission._id,
      type: 'sc_collected_by_agent',
      isDeleted: false,
    }).select('amount status');
    const journalTotal = journals.reduce((sum, j) => sum + (j.amount || 0), 0);
    const heldByAgent = journals
      .filter((j) => j.status === 'pending')
      .reduce((sum, j) => sum + (j.amount || 0), 0);
    if (heldByAgent <= 0) return true;

    // Agent commission not already paid through other channels may be kept from held SC
    const agentCommission = admission.agents?.totalAgentFee || admission.agent?.agentFee || 0;
    const paidOtherwise = Math.max(0, (admission.paymentSummary?.agentPaid || 0) - journalTotal);
    const keptAsCommission = Math.max(0, agentCommission - paidOtherwise);
    return heldByAgent <= keptAsCommission;
  }

  /** Best estimate of when the commission was completed: latest commission-related entry. */
  async commissionReceivedDate(admission) {
    const [payment, journal] = await Promise.all([
      Payment.findOne({
        admissionId: admission._id,
        isDeleted: false,
        $or: [
          { serviceChargeDeducted: { $gt: 0 } },
          { agentFeeDeducted: { $gt: 0 } },
          { isServiceChargePayment: true },
        ],
      }).sort({ paymentDate: -1 }).select('paymentDate'),
      Journal.findOne({ admissionId: admission._id, type: 'sc_collected_by_agent', isDeleted: false })
        .sort({ date: -1, createdAt: -1 }).select('date createdAt'),
    ]);
    const dates = [payment?.paymentDate, journal?.date || journal?.createdAt].filter(Boolean);
    return dates.length ? new Date(Math.max(...dates.map((d) => new Date(d).getTime()))) : new Date();
  }

  /**
   * Create / refresh / drop the GOC contribution for an admission.
   * Called whenever an admission's payments or commission change.
   * Contributions already transferred are never changed automatically,
   * because that money has already moved.
   */
  async syncAdmission(admissionOrId) {
    const admission = admissionOrId instanceof Admission
      ? admissionOrId
      : await Admission.findById(admissionOrId).setOptions({ includeDeleted: true });
    if (!admission) return null;

    const existing = await GocContribution.findOne({ admissionId: admission._id });
    if (existing && existing.status !== PENDING) return existing;
    if (!admission.branchId) return null;

    const eligible = await this.isCommissionReceived(admission);
    const breakdown = eligible ? this.calculateBreakdown(admission) : null;

    // No longer eligible (payment removed, status changed...) or nothing to share
    if (!eligible || breakdown.gocAmount <= 0) {
      if (existing) await existing.deleteOne();
      return null;
    }

    if (existing) {
      Object.assign(existing, breakdown, { branchId: admission.branchId });
      return existing.save();
    }

    return GocContribution.create({
      admissionId: admission._id,
      branchId: admission.branchId,
      ...breakdown,
      eligibleAt: await this.commissionReceivedDate(admission),
    });
  }

  /** Re-check every admission that has a commission (backfill / repair). */
  async syncAll() {
    const ids = await Admission.distinct('_id', {
      admissionStatus: { $ne: ADMISSION_STATUS.CANCELLED },
      'serviceCharge.agreed': { $gt: 0 },
    });
    // Also revisit admissions that have a pending contribution but may no longer qualify
    const pendingIds = await GocContribution.distinct('admissionId', { status: PENDING });
    const all = [...new Set([...ids, ...pendingIds].map(String))];

    let active = 0;
    for (const id of all) {
      if (await this.syncAdmission(id)) active++;
    }
    return { checked: all.length, contributions: active };
  }

  async getContributions(query = {}, branchFilter = {}) {
    const { page, limit, skip } = getPaginationOptions(query);
    const filter = { ...branchFilter };
    if (query.status) filter.status = query.status;
    if (query.branchId) filter.branchId = query.branchId;

    const [data, total] = await Promise.all([
      GocContribution.find(filter)
        .populate('admissionId', 'admissionNo student.firstName student.lastName academicYear')
        .populate('branchId', 'name code')
        .populate('transfer.transferredBy', 'firstName lastName')
        .sort({ eligibleAt: -1 })
        .skip(skip)
        .limit(limit),
      GocContribution.countDocuments(filter),
    ]);

    return formatPaginationResponse(data, total, page, limit);
  }

  /**
   * Record the transfer of a contribution's GOC amount to the GOC account.
   * Reference number, date and mode of payment are mandatory.
   */
  async recordTransfer(id, data, userId) {
    const { transactionRef, transferDate, paymentMode, notes } = data;
    if (!transactionRef?.trim()) throw new AppError('Transaction reference number is required', 400);
    if (!transferDate) throw new AppError('Transfer date is required', 400);
    if (!PAYMENT_MODES.includes(paymentMode)) {
      throw new AppError(`Payment mode must be one of: ${PAYMENT_MODES.join(', ')}`, 400);
    }

    const contribution = await GocContribution.findById(id).populate('admissionId', 'admissionNo');
    if (!contribution) throw new AppError('GOC contribution not found', 404);
    if (contribution.status !== PENDING) throw new AppError('This GOC amount has already been transferred', 400);

    const date = new Date(transferDate);
    const daybookEntry = await DaybookService.create({
      date,
      branchId: contribution.branchId,
      category: 'goc_transfer',
      transactionType: 'expense',
      account: paymentMode === 'Cash' ? 'Cash' : 'Bank',
      amount: contribution.gocAmount,
      transactionRef: transactionRef.trim(),
      admissionId: contribution.admissionId._id,
      description: `GOC transfer (${contribution.gocPercentage}% of net profit) - ${contribution.admissionId.admissionNo}`,
      remarks: notes,
    }, userId);

    contribution.status = TRANSFERRED;
    contribution.transfer = {
      transactionRef: transactionRef.trim(),
      transferDate: date,
      paymentMode,
      notes,
      daybookEntryId: daybookEntry._id,
      transferredBy: userId,
    };
    return contribution.save();
  }

  /** Undo a transfer recorded by mistake (only before it is distributed). */
  async reverseTransfer(id, userId) {
    const contribution = await GocContribution.findById(id);
    if (!contribution) throw new AppError('GOC contribution not found', 404);
    if (contribution.status === DISTRIBUTED) {
      throw new AppError('Already distributed; delete the distribution first', 400);
    }
    if (contribution.status !== TRANSFERRED) throw new AppError('This GOC amount has not been transferred', 400);

    if (contribution.transfer?.daybookEntryId) {
      await DaybookService.delete(contribution.transfer.daybookEntryId.toString(), userId);
    }
    contribution.status = PENDING;
    contribution.transfer = undefined;
    await contribution.save();

    // Amounts may have changed while it was locked as transferred
    return this.syncAdmission(contribution.admissionId);
  }

  splitAmount(total) {
    const shares = GOC_CONFIG.SHARES.map((s) => ({
      ...s,
      amount: Math.floor((total * s.percentage) / 100),
    }));
    // Give any rounding remainder to the last share so the split adds up exactly
    const allocated = shares.reduce((sum, s) => sum + s.amount, 0);
    const totalPct = GOC_CONFIG.SHARES.reduce((sum, s) => sum + s.percentage, 0);
    if (totalPct === 100) shares[shares.length - 1].amount += total - allocated;
    return shares;
  }

  async getSummary(branchFilter = {}) {
    const totals = await GocContribution.aggregate([
      { $match: branchFilter },
      {
        $group: {
          _id: '$status',
          gocAmount: { $sum: '$gocAmount' },
          netProfit: { $sum: '$netProfit' },
          companyAmount: { $sum: '$companyAmount' },
          count: { $sum: 1 },
        },
      },
    ]);

    const byStatus = Object.fromEntries(
      Object.values(GOC_CONTRIBUTION_STATUS).map((s) => [s, { gocAmount: 0, netProfit: 0, companyAmount: 0, count: 0 }])
    );
    totals.forEach(({ _id, ...rest }) => { byStatus[_id] = rest; });

    const sum = (key) => Object.values(byStatus).reduce((acc, s) => acc + s[key], 0);
    const gocBalance = byStatus[TRANSFERRED].gocAmount;

    return {
      gocPercentage: GOC_CONFIG.PERCENTAGE,
      totalNetProfit: sum('netProfit'),
      totalGoc: sum('gocAmount'),
      totalCompany: sum('companyAmount'),
      pendingTransfer: byStatus[PENDING],     // accrued, not yet moved to the GOC account
      gocAccountBalance: byStatus[TRANSFERRED], // in the GOC account, awaiting distribution
      distributed: byStatus[DISTRIBUTED],
      distributionPreview: this.splitAmount(gocBalance),
    };
  }

  /** Split the current GOC account balance (all transferred, undistributed amounts). */
  async createDistribution(data, userId) {
    // Claim the transferred contributions first under a fresh id, then total what was
    // actually claimed, so a concurrent request can't distribute the same amount twice.
    const distributionId = new mongoose.Types.ObjectId();
    await GocContribution.updateMany(
      { status: TRANSFERRED },
      { $set: { status: DISTRIBUTED, distributionId } }
    );
    const claimed = await GocContribution.find({ distributionId }).select('gocAmount');
    const totalAmount = claimed.reduce((sum, c) => sum + c.gocAmount, 0);
    if (totalAmount <= 0) throw new AppError('GOC account has no balance to distribute', 400);

    try {
      return await GocDistribution.create({
        _id: distributionId,
        distributionDate: data.distributionDate ? new Date(data.distributionDate) : new Date(),
        totalAmount,
        shares: this.splitAmount(totalAmount),
        contributionCount: claimed.length,
        notes: data.notes,
        createdBy: userId,
      });
    } catch (err) {
      // Release the claim so the balance is not stuck
      await GocContribution.updateMany(
        { distributionId },
        { $set: { status: TRANSFERRED }, $unset: { distributionId: 1 } }
      );
      throw err;
    }
  }

  async getDistributions() {
    return GocDistribution.find()
      .sort({ distributionDate: -1 })
      .populate('createdBy', 'firstName lastName');
  }

  async getDistributionById(id) {
    const distribution = await GocDistribution.findById(id).populate('createdBy', 'firstName lastName');
    if (!distribution) throw new AppError('GOC distribution not found', 404);
    const contributions = await GocContribution.find({ distributionId: id })
      .populate('admissionId', 'admissionNo student.firstName student.lastName')
      .populate('branchId', 'name code');
    return { distribution, contributions };
  }

  /** Delete a distribution; its contributions return to the GOC account balance. */
  async deleteDistribution(id) {
    const distribution = await GocDistribution.findById(id);
    if (!distribution) throw new AppError('GOC distribution not found', 404);
    await GocContribution.updateMany(
      { distributionId: id },
      { $set: { status: TRANSFERRED }, $unset: { distributionId: 1 } }
    );
    await distribution.deleteOne();
    return true;
  }
}

module.exports = new GocService();
