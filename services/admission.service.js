const Admission = require('../models/Admission');
const Payment = require('../models/Payment');
const Daybook = require('../models/Daybook');
const AgentPayment = require('../models/AgentPayment');
const Journal = require('../models/Journal');
const Voucher = require('../models/Voucher');
const AppError = require('../utils/AppError');
const {
  getPaginationOptions,
  formatPaginationResponse,
  buildDateRangeFilter,
  cleanObject,
} = require('../utils/helpers');
const { ROLES } = require('../utils/constants');
const gocService = require('./goc.service');

// GOC accrues once an admission's commission is fully received. A GOC sync
// failure must never break the payment/admission operation that triggered it.
const syncGoc = async (admission) => {
  try {
    await gocService.syncAdmission(admission);
  } catch (err) {
    console.error(`GOC sync failed for admission ${admission?._id || admission}:`, err.message);
  }
};

class AdmissionService {
  async create(data, createdBy) {
    const admission = await Admission.create({
      ...data,
      createdBy,
    });

    return admission.populate([
      { path: 'branchId', select: 'name code' },
      { path: 'collegeId', select: 'name code' },
      { path: 'courseId', select: 'name code' },
      { path: 'agent.agentId', select: 'name agentType' },
    ]);
  }

  async findAll(query, branchFilter, hideServiceCharge = false) {
    const { page, limit, skip } = getPaginationOptions(query);
    const filter = this.buildListFilter(query, branchFilter);

    let selectFields = '-__v';
    if (hideServiceCharge) {
      selectFields += ' -serviceCharge';
    }

    const [admissions, total] = await Promise.all([
      Admission.find(filter)
        .select(selectFields)
        .populate('branchId', 'name code')
        .populate('collegeId', 'name code')
        .populate('courseId', 'name code')
        .populate('agent.agentId', 'name agentType')
        .populate('createdBy', 'firstName lastName')
        .sort({ admissionDate: -1 })
        .skip(skip)
        .limit(limit),
      Admission.countDocuments(filter),
    ]);

    return formatPaginationResponse(admissions, total, page, limit);
  }

  /** Same filters as the admissions list (search, branch, status, dates...). */
  buildListFilter(query, branchFilter) {
    let filter = { ...branchFilter };

    // Search
    if (query.search) {
      const searchRegex = new RegExp(query.search, 'i');
      filter.$or = [
        { admissionNo: searchRegex },
        { 'student.firstName': searchRegex },
        { 'student.lastName': searchRegex },
        { 'student.phone': searchRegex },
        { 'student.email': searchRegex },
      ];
    }

    // Filter by branch
    if (query.branchId) {
      filter.branchId = query.branchId;
    }

    // Filter by status
    if (query.admissionStatus) {
      filter.admissionStatus = query.admissionStatus;
    }

    // Filter by college
    if (query.collegeId) {
      filter.collegeId = query.collegeId;
    }

    // Filter by course
    if (query.courseId) {
      filter.courseId = query.courseId;
    }

    // Filter by academic year
    if (query.academicYear) {
      filter.academicYear = query.academicYear;
    }

    // Filter by state
    if (query.state) {
      filter['student.address.state'] = query.state;
    }

    // Filter by district
    if (query.district) {
      filter['student.address.district'] = query.district;
    }

    // Date range filter
    const dateFilter = buildDateRangeFilter(
      query.startDate,
      query.endDate,
      'admissionDate'
    );
    filter = { ...filter, ...dateFilter };

    // Converted (confirmed) date range filter
    const confirmedDateFilter = buildDateRangeFilter(
      query.confirmedStartDate,
      query.confirmedEndDate,
      'confirmedAt'
    );
    filter = { ...filter, ...confirmedDateFilter };

    return filter;
  }

  /**
   * Excel export of the filtered admissions list (all matching rows, not one page).
   * Staff get no commission / agent / college-settlement columns.
   */
  async exportExcel(query, branchFilter, hideFinancials = false) {
    const ExcelJS = require('exceljs');
    const filter = this.buildListFilter(query, branchFilter);

    const admissions = await Admission.find(filter)
      .select(hideFinancials ? '-serviceCharge -agents -agent.agentFee -collegePayment -bonus' : '-__v')
      .populate('branchId', 'name code')
      .populate('collegeId', 'name')
      .populate('courseId', 'name')
      .populate('agent.agentId', 'name')
      .populate('agents.mainAgent.agentId', 'name')
      .populate('agents.collegeAgent.agentId', 'name')
      .populate('agents.subAgent.agentId', 'name')
      .populate('createdBy', 'firstName lastName')
      .sort({ admissionDate: -1 })
      .lean();

    const money = { numFmt: '#,##0', width: 14 };
    const date = { numFmt: 'dd/mm/yyyy', width: 13 };
    const agentNames = (a) => [a.agents?.mainAgent?.agentId?.name, a.agents?.collegeAgent?.agentId?.name,
      a.agents?.subAgent?.agentId?.name, a.agent?.agentId?.name].filter(Boolean);

    const columns = [
      { header: 'Admission No', width: 17, value: (a) => a.admissionNo },
      { header: 'Admission Date', ...date, value: (a) => a.admissionDate },
      { header: 'Status', width: 11, value: (a) => a.admissionStatus },
      { header: 'Converted On', ...date, value: (a) => a.confirmedAt },
      { header: 'Academic Year', width: 13, value: (a) => a.academicYear },
      { header: 'Student Name', width: 24, value: (a) => `${a.student?.firstName || ''} ${a.student?.lastName || ''}`.trim() },
      { header: 'Phone', width: 14, value: (a) => a.student?.phone },
      { header: 'Parent Phone', width: 14, value: (a) => a.student?.parentsPhone },
      { header: 'Email', width: 26, value: (a) => a.student?.email },
      { header: 'Gender', width: 9, value: (a) => a.student?.gender },
      { header: 'Date of Birth', ...date, value: (a) => a.student?.dob },
      { header: 'Qualification', width: 14, value: (a) => a.student?.highestQualification },
      { header: 'City', width: 14, value: (a) => a.student?.address?.city },
      { header: 'District', width: 14, value: (a) => a.student?.address?.district },
      { header: 'State', width: 14, value: (a) => a.student?.address?.state },
      { header: 'Branch', width: 16, value: (a) => a.branchId?.name },
      { header: 'College', width: 28, value: (a) => a.collegeId?.name },
      { header: 'Course', width: 28, value: (a) => a.courseId?.name },
      { header: 'Referral Source', width: 14, value: (a) => a.referralSource },
      { header: 'Telecaller', width: 14, value: (a) => a.telecallerName },
      { header: 'Agent(s)', width: 22, value: (a) => agentNames(a).join(', ') },
      { header: 'First Year Total Fee', ...money, value: (a) => a.fees?.totalFee || 0, total: true },
      { header: 'Fee Paid', ...money, value: (a) => a.paymentSummary?.studentPaid || 0, total: true },
      { header: 'Student Due', ...money, value: (a) => a.paymentSummary?.studentDue || 0, total: true },
      ...(hideFinancials ? [] : [
        { header: 'SC Agreed', ...money, value: (a) => a.serviceCharge?.agreed || 0, total: true },
        { header: 'SC Received', ...money, value: (a) => a.serviceCharge?.received || 0, total: true },
        { header: 'SC Collected by Agent', ...money, value: (a) => a.serviceCharge?.collectedByAgent || 0, total: true },
        { header: 'SC Due', ...money, value: (a) => a.serviceCharge?.due || 0, total: true },
        { header: 'Agent Commission', ...money, value: (a) => a.agents?.totalAgentFee || a.agent?.agentFee || 0, total: true },
        { header: 'Agent Paid', ...money, value: (a) => a.paymentSummary?.agentPaid || 0, total: true },
        { header: 'Agent Due', ...money, value: (a) => a.paymentSummary?.agentDue || 0, total: true },
        { header: 'Due to College', ...money, value: (a) => a.collegePayment?.totalDueToCollege || 0, total: true },
        { header: 'Paid to College', ...money, value: (a) => a.collegePayment?.paidToCollege || 0, total: true },
        { header: 'Balance to College', ...money, value: (a) => a.collegePayment?.balanceDueToCollege || 0, total: true },
      ]),
      { header: 'Created By', width: 18, value: (a) => (a.createdBy ? `${a.createdBy.firstName} ${a.createdBy.lastName}` : '') },
      { header: 'Notes', width: 30, value: (a) => a.notes },
    ];

    const workbook = new ExcelJS.Workbook();
    workbook.calcProperties.fullCalcOnLoad = true; // totals always recalculated on open
    const sheet = workbook.addWorksheet('Admissions');
    sheet.columns = columns.map((c, i) => ({ header: c.header, key: `c${i}`, width: c.width, style: c.numFmt ? { numFmt: c.numFmt } : {} }));

    const header = sheet.getRow(1);
    header.font = { bold: true };
    header.alignment = { vertical: 'middle', wrapText: true };
    header.height = 30;
    header.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
    });

    admissions.forEach((a) => {
      sheet.addRow(Object.fromEntries(columns.map((c, i) => [`c${i}`, c.value(a) ?? ''])));
    });

    if (admissions.length) {
      const last = admissions.length + 1;
      const totals = { c0: `TOTAL (${admissions.length})` };
      columns.forEach((c, i) => {
        if (!c.total) return;
        const col = sheet.getColumn(i + 1).letter;
        totals[`c${i}`] = { formula: `SUM(${col}2:${col}${last})`, result: admissions.reduce((s, a) => s + (c.value(a) || 0), 0) };
      });
      sheet.addRow(totals).font = { bold: true };
    }

    sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: 1 }];
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

    return workbook.xlsx.writeBuffer();
  }

  async findById(id, hideServiceCharge = false) {
    let selectFields = '-__v';
    if (hideServiceCharge) {
      selectFields += ' -serviceCharge';
    }

    const admission = await Admission.findById(id)
      .select(selectFields)
      .populate('branchId', 'name code')
      .populate('collegeId', 'name code')
      .populate('courseId', 'name code degree duration')
      .populate('agent.agentId', 'name agentType phone commissionRate')
      .populate('agents.mainAgent.agentId', 'name agentType phone')
      .populate('agents.collegeAgent.agentId', 'name agentType phone')
      .populate('agents.subAgent.agentId', 'name agentType phone')
      .populate('createdBy', 'firstName lastName');

    if (!admission) {
      throw new AppError('Admission not found', 404);
    }

    return admission;
  }

  async getAdmissionDetails(id, userRole) {
    const hideServiceCharge = userRole === ROLES.STAFF;
    const admission = await this.findById(id, hideServiceCharge);

    // Get payments for this admission
    const payments = await Payment.find({
      admissionId: id,
      isDeleted: false,
    })
      .populate('voucherId', 'voucherNo')
      .populate('createdBy', 'firstName lastName')
      .sort({ paymentDate: -1 });

    // Get agent payments
    const agentPayments = await AgentPayment.find({
      admissionId: id,
      isDeleted: false,
    })
      .populate('agentId', 'name')
      .populate('voucherId', 'voucherNo')
      .populate('createdBy', 'firstName lastName')
      .sort({ paymentDate: -1 });

    // Get vouchers
    const vouchers = await Voucher.find({
      admissionId: id,
      isDeleted: false,
    })
      .sort({ voucherDate: -1 });

    return {
      admission,
      payments,
      agentPayments,
      vouchers,
    };
  }

  async update(id, data, updatedBy, userRole) {
    const admission = await Admission.findById(id);

    if (!admission) {
      throw new AppError('Admission not found', 404);
    }

    // Staff cannot update service charge
    if (userRole === ROLES.STAFF && data.serviceCharge) {
      delete data.serviceCharge;
    }

    // Deep merge for nested objects
    if (data.student) {
      data.student = { ...admission.student.toObject(), ...data.student };
    }
    if (data.fees) {
      data.fees = { ...admission.fees.toObject(), ...data.fees };
    }
    if (data.agent) {
      data.agent = { ...admission.agent.toObject(), ...data.agent };
    }
    if (data.serviceCharge && userRole !== ROLES.STAFF) {
      data.serviceCharge = { ...admission.serviceCharge.toObject(), ...data.serviceCharge };
    }

    Object.assign(admission, cleanObject(data));
    admission.updatedBy = updatedBy;
    await admission.save();
    await syncGoc(admission);

    return admission.populate([
      { path: 'branchId', select: 'name code' },
      { path: 'collegeId', select: 'name code' },
      { path: 'courseId', select: 'name code' },
      { path: 'agent.agentId', select: 'name agentType' },
    ]);
  }

  async updatePaymentSummary(admissionId, paymentInfo = null) {
    const mongoose = require('mongoose');
    const admission = await Admission.findById(admissionId);
    if (!admission) return;

    // Convert admissionId to ObjectId for aggregation
    const admissionObjectId = new mongoose.Types.ObjectId(admissionId);

    // Fix College→Consultancy SC payments: if isServiceChargePayment is true but serviceChargeDeducted=0, sync it
    await Payment.updateMany(
      {
        admissionId: admissionObjectId,
        isDeleted: false,
        payerType: 'College',
        receiverType: 'Consultancy',
        isServiceChargePayment: true,
        serviceChargeDeducted: 0,
      },
      [{ $set: { serviceChargeDeducted: '$amount' } }]
    );

    // Fix account field on all payments: Cash → 'Cash', everything else → 'Bank'
    await Payment.updateMany(
      { admissionId: admissionObjectId, isDeleted: false, paymentMode: 'Cash' },
      { $set: { account: 'Cash' } }
    );
    await Payment.updateMany(
      { admissionId: admissionObjectId, isDeleted: false, paymentMode: { $ne: 'Cash' } },
      { $set: { account: 'Bank' } }
    );

    // Sync Daybook account field to match the linked Payment's paymentMode
    const admissionPayments = await Payment.find({ admissionId: admissionObjectId, isDeleted: false });
    for (const payment of admissionPayments) {
      const daybookAccount = payment.paymentMode === 'Cash' ? 'Cash' : 'Bank';
      await Daybook.updateMany(
        { paymentId: payment._id, isDeleted: false },
        { $set: { account: daybookAccount } }
      );
    }

    // Calculate payments aggregation
    const paymentStats = await Payment.aggregate([
      {
        $match: {
          admissionId: admissionObjectId,
          isDeleted: false,
        },
      },
      {
        $group: {
          _id: null,
          // Direct student payments to consultancy
          studentToConsultancy: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$payerType', 'Student'] },
                    { $eq: ['$receiverType', 'Consultancy'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
          // Student to Agent payments (agent collects from student)
          studentToAgent: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$payerType', 'Student'] },
                    { $eq: ['$receiverType', 'Agent'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
          // Student to College payments (direct payment to college)
          studentToCollege: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$payerType', 'Student'] },
                    { $eq: ['$receiverType', 'College'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
          // Agent fee deducted when agent transfers to consultancy
          agentFeeDeducted: {
            $sum: { $ifNull: ['$agentFeeDeducted', 0] },
          },
          // Amount received from agent (after deducting their fee)
          agentToConsultancy: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$payerType', 'Agent'] },
                    { $eq: ['$receiverType', 'Consultancy'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
          // Service charge received directly from college
          serviceChargeFromCollege: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$isServiceChargePayment', true] },
                    { $eq: ['$payerType', 'College'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
          // Service charge deducted from student payments
          serviceChargeDeducted: {
            $sum: { $ifNull: ['$serviceChargeDeducted', 0] },
          },
          // Total amount due to college from student payments
          totalAmountDueToCollege: {
            $sum: { $ifNull: ['$amountDueToCollege', 0] },
          },
          // Amount paid by consultancy to college
          paidToCollege: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$payerType', 'Consultancy'] },
                    { $eq: ['$receiverType', 'College'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
          // Amount paid by consultancy to agent
          paidToAgent: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$payerType', 'Consultancy'] },
                    { $eq: ['$receiverType', 'Agent'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
        },
      },
    ]);

    // Calculate agent paid from AgentPayment collection (legacy)
    const agentPaidLegacy = await AgentPayment.aggregate([
      {
        $match: {
          admissionId: admissionObjectId,
          isDeleted: false,
        },
      },
      {
        $group: {
          _id: null,
          totalPaid: { $sum: '$amount' },
        },
      },
    ]);

    const stats = paymentStats[0] || {};

    // CORRECT CALCULATION:
    // Student Paid = direct student payments + agent-collected student money
    //
    // Agent → Consultancy represents money originally from the student (agent collected it).
    // agentFeeDeducted is the fee the agent kept, so total from student via agent =
    //   agentToConsultancy + agentFeeDeducted
    //
    // Use max(studentToAgent, agentViaStudent) to avoid double-counting when both
    // "Student → Agent" and "Agent → Consultancy" are recorded for the same transaction.
    const agentViaStudent = (stats.agentToConsultancy || 0) + (stats.agentFeeDeducted || 0);
    const agentContribution = Math.max(stats.studentToAgent || 0, agentViaStudent);
    const studentPaid = (stats.studentToConsultancy || 0) + (stats.studentToCollege || 0) + agentContribution;
    admission.paymentSummary.studentPaid = studentPaid;
    
    // Agent fee calculation:
    // Agent is "paid" when:
    // 1. Agent deducted fee while transferring to consultancy (agentFeeDeducted)
    // 2. Consultancy paid agent directly (paidToAgent)
    // 3. Legacy agent payments
    // journalCollectedTotal added below after journalPerAgent is computed
    const totalAgentPaidFromPayments = (stats.agentFeeDeducted || 0) + (stats.paidToAgent || 0) + (agentPaidLegacy[0]?.totalPaid || 0);

    // Count sc_collected_by_agent journals — per agent (used for both SC tracking and agent feePaid)
    const journalPerAgent = await Journal.aggregate([
      { $match: { admissionId: admissionObjectId, isDeleted: false, type: 'sc_collected_by_agent' } },
      { $group: { _id: '$agentId', total: { $sum: '$amount' } } },
    ]);
    const journalCollectedTotal = journalPerAgent.reduce((sum, j) => sum + j.total, 0);
    admission.serviceCharge.collectedByAgent = journalCollectedTotal;

    // SC collected by agent came out of the student's pocket — add to studentPaid
    admission.paymentSummary.studentPaid = studentPaid + journalCollectedTotal;

    // Update service charge tracking
    // Service charge comes from:
    // 1. College paying service charge directly
    // 2. Consultancy deducting from student payments
    // 3. Agent deducting fee (agent fee is part of service charge commitment)
    admission.serviceCharge.receivedFromCollege = stats.serviceChargeFromCollege || 0;
    // deductedFromStudent = SC kept directly by consultancy from student payments.
    // collectedByAgent = SC collected separately by agent (outside payments, tracked via journal).
    // These are SEPARATE — do NOT subtract one from the other.
    admission.serviceCharge.deductedFromStudent = stats.serviceChargeDeducted || 0;
    admission.serviceCharge.deductedByAgent = stats.agentFeeDeducted || 0;
    
    // Calculate how much of the "paid to college" is from the deducted service charge
    // Logic: If you deducted SC and then paid to college, that reduces your net SC received
    // paidBackToCollege = min(paidToCollege, totalSCDeducted)
    // This ensures we only count as "paid back" up to what was deducted
    const totalDeducted = (stats.serviceChargeDeducted || 0) + (stats.agentFeeDeducted || 0);
    const paidToCollege = stats.paidToCollege || 0;
    
    // The amount "paid back" is limited by:
    // 1. What was actually paid to college
    // 2. What was deducted as service charge (can't pay back more than you took)
    // 3. But we also need to consider if there was a "due to college" from student payments
    // If amountDueToCollege > 0, those payments are NOT from service charge
    const totalDueToCollege = stats.totalAmountDueToCollege || 0;
    
    // Payments to college that are NOT from the "due to college" pool are from service charge
    const paidFromServiceCharge = Math.max(0, paidToCollege - totalDueToCollege);
    admission.serviceCharge.paidBackToCollege = Math.min(paidFromServiceCharge, totalDeducted);
    
    // Total received is calculated in pre-save hook

    // Update college payment tracking
    admission.collegePayment.totalDueToCollege = totalDueToCollege;
    admission.collegePayment.paidToCollege = paidToCollege;
    // Balance is calculated in pre-save hook

    // Total agent paid = payments + SC collected via journals
    const totalAgentPaid = totalAgentPaidFromPayments + journalCollectedTotal;
    admission.paymentSummary.agentPaid = totalAgentPaid;

    // Update multiple agents payment tracking
    if (admission.agents) {
      // Calculate total agent fee
      const mainAgentFee = admission.agents.mainAgent?.agentFee || 0;
      const collegeAgentFee = admission.agents.collegeAgent?.agentFee || 0;
      const subAgentFee = admission.agents.subAgent?.agentFee || 0;
      admission.agents.totalAgentFee = mainAgentFee + collegeAgentFee + subAgentFee;
      admission.agents.totalAgentFeePaid = totalAgentPaid;
      admission.agents.totalAgentFeeDue = Math.max(0, admission.agents.totalAgentFee - totalAgentPaid);

      // Calculate feePaid per individual agent
      // Sources: (1) Consultancy→Agent payments grouped by paidToAgentId
      //          (2) agentFeeDeducted payments grouped by collectingAgentId
      //          (3) Legacy AgentPayment records grouped by agentId
      //          (4) SC collected by agent via Journal entries
      const agentPaidByAgentId = {};

      // Source 1: Consultancy paid agent directly
      const directToAgent = await Payment.aggregate([
        {
          $match: {
            admissionId: admissionObjectId,
            isDeleted: false,
            payerType: 'Consultancy',
            receiverType: 'Agent',
            paidToAgentId: { $ne: null },
          },
        },
        { $group: { _id: '$paidToAgentId', total: { $sum: '$amount' } } },
      ]);
      directToAgent.forEach(({ _id, total }) => {
        if (_id) agentPaidByAgentId[_id.toString()] = (agentPaidByAgentId[_id.toString()] || 0) + total;
      });

      // Source 2: Agent deducted fee from transfer
      const deductedByAgent = await Payment.aggregate([
        {
          $match: {
            admissionId: admissionObjectId,
            isDeleted: false,
            agentFeeDeducted: { $gt: 0 },
            collectingAgentId: { $ne: null },
          },
        },
        { $group: { _id: '$collectingAgentId', total: { $sum: '$agentFeeDeducted' } } },
      ]);
      deductedByAgent.forEach(({ _id, total }) => {
        if (_id) agentPaidByAgentId[_id.toString()] = (agentPaidByAgentId[_id.toString()] || 0) + total;
      });

      // Source 3: Legacy AgentPayment records
      const legacyPerAgent = await AgentPayment.aggregate([
        { $match: { admissionId: admissionObjectId, isDeleted: false } },
        { $group: { _id: '$agentId', total: { $sum: '$amount' } } },
      ]);
      legacyPerAgent.forEach(({ _id, total }) => {
        if (_id) agentPaidByAgentId[_id.toString()] = (agentPaidByAgentId[_id.toString()] || 0) + total;
      });

      // Source 4: SC collected by agent via Journal entries (agent's fee is self-paid from SC)
      journalPerAgent.forEach(({ _id, total }) => {
        if (_id) agentPaidByAgentId[_id.toString()] = (agentPaidByAgentId[_id.toString()] || 0) + total;
      });

      // Apply per-agent paid/due
      const applyAgentPaid = (agentSubDoc) => {
        if (!agentSubDoc?.agentId) return;
        const paid = agentPaidByAgentId[agentSubDoc.agentId.toString()] || 0;
        agentSubDoc.feePaid = paid;
        agentSubDoc.feeDue = Math.max(0, (agentSubDoc.agentFee || 0) - paid);
      };

      applyAgentPaid(admission.agents.mainAgent);
      applyAgentPaid(admission.agents.collegeAgent);
      applyAgentPaid(admission.agents.subAgent);
    }

    await admission.save();
    await syncGoc(admission);
  }

  async delete(id, deletedBy) {
    const admission = await Admission.findById(id);

    if (!admission) {
      throw new AppError('Admission not found', 404);
    }

    admission.isDeleted = true;
    admission.deletedAt = new Date();
    admission.deletedBy = deletedBy;
    await admission.save();
    await syncGoc(admission);

    return true;
  }
}

module.exports = new AdmissionService();
