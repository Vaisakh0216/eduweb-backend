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

const { PENDING, TRANSFERRED, REVERSED, DISTRIBUTED } = GOC_CONTRIBUTION_STATUS;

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
   * Create / refresh / drop the GOC contribution for an admission and keep its
   * automatic transfer in step. Called whenever an admission's payments or
   * commission change.
   *  - Newly eligible            → created and transferred to the GOC account automatically
   *  - Transferred, amount moved → the daybook transfer is adjusted
   *  - No longer eligible        → the transfer is undone and the record removed
   *  - Reversed by a user        → amounts kept current, but never re-transferred automatically
   *  - Distributed               → never touched
   */
  async syncAdmission(admissionOrId, userId) {
    const admission = admissionOrId instanceof Admission
      ? admissionOrId
      : await Admission.findById(admissionOrId).setOptions({ includeDeleted: true });
    if (!admission) return null;
    const actor = userId || admission.updatedBy || admission.createdBy;

    const existing = await GocContribution.findOne({ admissionId: admission._id });
    if (existing?.status === DISTRIBUTED) return existing;
    if (!admission.branchId) return existing;

    const eligible = await this.isCommissionReceived(admission);
    const breakdown = eligible ? this.calculateBreakdown(admission) : null;

    // No longer eligible (payment removed, cancelled...) or nothing to share
    if (!eligible || breakdown.gocAmount <= 0) {
      if (existing) {
        if (existing.status === TRANSFERRED) await this._removeDaybookEntry(existing, actor);
        await existing.deleteOne();
      }
      return null;
    }

    let contribution = existing;
    if (!contribution) {
      try {
        contribution = await GocContribution.create({
          admissionId: admission._id,
          branchId: admission.branchId,
          ...breakdown,
          eligibleAt: await this.commissionReceivedDate(admission),
        });
      } catch (err) {
        if (err.code === 11000) return GocContribution.findOne({ admissionId: admission._id });
        throw err;
      }
    } else {
      const amountChanged = contribution.gocAmount !== breakdown.gocAmount;
      Object.assign(contribution, breakdown, { branchId: admission.branchId });
      await contribution.save();
      if (contribution.status === TRANSFERRED && amountChanged && contribution.transfer?.daybookEntryId) {
        await DaybookService.update(contribution.transfer.daybookEntryId.toString(), { amount: breakdown.gocAmount }, actor);
      }
    }

    // Transfer automatically, unless a user reversed it on purpose
    if (contribution.status === PENDING) {
      try {
        contribution = await this._transfer(contribution, this._autoTransferDetails(contribution, admission), actor, true);
      } catch (err) {
        // Stays pending; it can be transferred manually or picked up by the next sync
        console.error(`GOC auto-transfer failed for admission ${admission.admissionNo}:`, err.message);
      }
    }
    return contribution;
  }

  _autoTransferDetails(contribution, admission) {
    return {
      transactionRef: `GOC-${admission.admissionNo}`,
      transferDate: contribution.eligibleAt || new Date(),
      paymentMode: GOC_CONFIG.AUTO_TRANSFER_MODE,
      notes: 'Automatic transfer on commission received',
    };
  }

  /** Re-check every admission that has a commission (backfill / repair). */
  async syncAll(userId) {
    const ids = await Admission.distinct('_id', {
      admissionStatus: { $ne: ADMISSION_STATUS.CANCELLED },
      'serviceCharge.agreed': { $gt: 0 },
    });
    // Also revisit existing records whose admission may no longer qualify
    const existingIds = await GocContribution.distinct('admissionId', { status: { $ne: DISTRIBUTED } });
    const all = [...new Set([...ids, ...existingIds].map(String))];

    let active = 0;
    for (const id of all) {
      if (await this.syncAdmission(id, userId)) active++;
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
        .populate('reversal.reversedBy', 'firstName lastName')
        .sort({ eligibleAt: -1 })
        .skip(skip)
        .limit(limit),
      GocContribution.countDocuments(filter),
    ]);

    return formatPaginationResponse(data, total, page, limit);
  }

  _validateTransferDetails({ transactionRef, transferDate, paymentMode }) {
    if (!transactionRef?.trim()) throw new AppError('Transaction reference number is required', 400);
    if (!transferDate || Number.isNaN(new Date(transferDate).getTime())) throw new AppError('Transfer date is required', 400);
    if (!PAYMENT_MODES.includes(paymentMode)) {
      throw new AppError(`Payment mode must be one of: ${PAYMENT_MODES.join(', ')}`, 400);
    }
  }

  async _createDaybookEntry(contribution, details, userId) {
    const admission = await Admission.findById(contribution.admissionId)
      .setOptions({ includeDeleted: true }).select('admissionNo');
    return DaybookService.create({
      date: new Date(details.transferDate),
      branchId: contribution.branchId,
      category: 'goc_transfer',
      transactionType: 'expense',
      account: details.paymentMode === 'Cash' ? 'Cash' : 'Bank',
      amount: contribution.gocAmount,
      transactionRef: details.transactionRef.trim(),
      admissionId: contribution.admissionId,
      description: `GOC transfer (${contribution.gocPercentage}% of net profit) - ${admission?.admissionNo || ''}`,
      remarks: details.notes,
    }, userId);
  }

  async _removeDaybookEntry(contribution, userId) {
    if (contribution.transfer?.daybookEntryId) {
      await DaybookService.delete(contribution.transfer.daybookEntryId.toString(), userId);
    }
  }

  /**
   * Move a pending/reversed contribution to the GOC account. The status is
   * claimed atomically first so two concurrent calls can't create two entries.
   */
  async _transfer(contribution, details, userId, isAutomatic) {
    this._validateTransferDetails(details);
    const claimed = await GocContribution.findOneAndUpdate(
      { _id: contribution._id, status: { $in: [PENDING, REVERSED] } },
      { $set: { status: TRANSFERRED } },
      { new: true }
    );
    if (!claimed) throw new AppError('This GOC amount has already been transferred', 400);

    let daybookEntry;
    try {
      daybookEntry = await this._createDaybookEntry(claimed, details, userId);
    } catch (err) {
      await GocContribution.updateOne({ _id: claimed._id }, { $set: { status: contribution.status } });
      throw err;
    }

    claimed.transfer = {
      transactionRef: details.transactionRef.trim(),
      transferDate: new Date(details.transferDate),
      paymentMode: details.paymentMode,
      notes: details.notes,
      isAutomatic: !!isAutomatic,
      daybookEntryId: daybookEntry._id,
      transferredBy: userId,
    };
    return claimed.save();
  }

  /** Manual transfer of a pending amount, or revive of a reversed one. */
  async recordTransfer(id, data, userId) {
    const contribution = await GocContribution.findById(id);
    if (!contribution) throw new AppError('GOC contribution not found', 404);
    if (![PENDING, REVERSED].includes(contribution.status)) {
      throw new AppError('This GOC amount has already been transferred', 400);
    }
    return this._transfer(contribution, data, userId, false);
  }

  /** Correct the reference no, date, mode or notes of a transfer (e.g. the real bank ref). */
  async updateTransfer(id, data, userId) {
    this._validateTransferDetails(data);
    const contribution = await GocContribution.findById(id);
    if (!contribution) throw new AppError('GOC contribution not found', 404);
    if (contribution.status === DISTRIBUTED) throw new AppError('Already distributed; transfer details are locked', 400);
    if (contribution.status !== TRANSFERRED) throw new AppError('This GOC amount has not been transferred', 400);

    // Recreate the daybook entry so a Cash ↔ Bank change also fixes the cashbook
    const newEntry = await this._createDaybookEntry(contribution, data, userId);
    await this._removeDaybookEntry(contribution, userId);

    contribution.transfer = {
      ...contribution.transfer.toObject(),
      transactionRef: data.transactionRef.trim(),
      transferDate: new Date(data.transferDate),
      paymentMode: data.paymentMode,
      notes: data.notes,
      isAutomatic: false,
      daybookEntryId: newEntry._id,
      transferredBy: userId,
    };
    return contribution.save();
  }

  /**
   * Reverse a transfer (only before it is distributed). It stays reversed —
   * automatic sync will not transfer it again — until someone revives it.
   */
  async reverseTransfer(id, userId, reason) {
    const contribution = await GocContribution.findById(id);
    if (!contribution) throw new AppError('GOC contribution not found', 404);
    if (contribution.status === DISTRIBUTED) {
      throw new AppError('Already distributed; delete the distribution first', 400);
    }
    if (contribution.status !== TRANSFERRED) throw new AppError('This GOC amount has not been transferred', 400);

    await this._removeDaybookEntry(contribution, userId);
    contribution.status = REVERSED;
    contribution.transfer = undefined;
    contribution.reversal = { reversedAt: new Date(), reversedBy: userId, reason };
    await contribution.save();

    // Refresh amounts in case they changed
    await this.syncAdmission(contribution.admissionId, userId);
    return GocContribution.findById(id);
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
      pendingTransfer: byStatus[PENDING],     // automatic transfer not done yet (or failed)
      reversed: byStatus[REVERSED],           // reversed by a user, waiting to be revived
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
