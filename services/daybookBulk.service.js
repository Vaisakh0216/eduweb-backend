const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const Daybook = require('../models/Daybook');
const Branch = require('../models/Branch');
const Voucher = require('../models/Voucher');
const Cashbook = require('../models/Cashbook');
const DaybookService = require('./daybook.service');
const AppError = require('../utils/AppError');
const { DAYBOOK_CATEGORIES_CONFIG } = require('../utils/constants');
const { reserveVoucherNumbers } = require('../utils/helpers');

/**
 * Monthly expense bulk upload from an Excel sheet laid out as:
 *   MONTH | SALARY | E-BILL | ... | TOTAL
 *   JAN   | 34884  | 5290   | ... | 73331
 * One daybook entry is created per month × category with a non-zero amount.
 */

// Daybook category → sheet headers it accepts (compared after normalising)
const COLUMNS = [
  { category: 'salary', label: 'Salary', header: 'SALARY', aliases: ['SALARY', 'SALARIES'] },
  { category: 'electricity_bill', label: 'Electricity Bill', header: 'E-BILL', aliases: ['EBILL', 'ELECTRICITY', 'ELECTRICITYBILL', 'CURRENTBILL'] },
  { category: 'wifi_phone_bill', label: 'WiFi & Phone Bill', header: 'WIFI-BILL', aliases: ['WIFIBILL', 'WIFI', 'PHONEBILL', 'WIFIPHONEBILL', 'INTERNET'] },
  { category: 'office_rent', label: 'Office Rent', header: 'RENT', aliases: ['RENT', 'OFFICERENT'] },
  { category: 'recharge', label: 'Recharge', header: 'RECHARGE', aliases: ['RECHARGE'] },
  { category: 'water_bill', label: 'Water Bill', header: 'WATER BILL', aliases: ['WATERBILL', 'WTTERBILL', 'WATER'] },
  { category: 'food_refreshment', label: 'Food & Refreshment', header: 'FOOD', aliases: ['FOOD', 'FOODREFRESHMENT', 'REFRESHMENT'] },
  { category: 'investment', label: 'Investment', header: 'INVESTMENT', aliases: ['INVESTMENT', 'INVESTMENTS'] },
  { category: 'donation', label: 'Donation', header: 'DONATION', aliases: ['DONATION', 'DONATIONS'] },
  { category: 'stationery', label: 'Stationery', header: 'STATIONERY', aliases: ['STATIONERY', 'STATONARY', 'STATIONARY'] },
  { category: 'data_collection', label: 'Data Collection', header: 'DATA COLLECTION', aliases: ['DATACOLLECTION'] },
  { category: 'maintenance', label: 'Maintenance', header: 'MAINTENANCE', aliases: ['MAINTENANCE', 'MAINTANANCE', 'MAINTENENCE', 'MAINTAINCE', 'MAINTAINANCE', 'MAINTENACE'] },
  { category: 'printing', label: 'Printing', header: 'PRINTING', aliases: ['PRINTING'] },
  { category: 'advertisement_marketing', label: 'Advertisement & Marketing', header: 'ADVERTISEMENT & MARKETING', aliases: ['ADVERTISEMENTMARKETING', 'ADVERTISMENTMARKETING', 'ADVERTIMENTMARKETING', 'ADVERTISEMENT', 'ADVERTISMENT', 'ADVERTIMENT', 'ADVERTISING', 'MARKETING'] },
  { category: 'college_visit', label: 'College Visit', header: 'COLLEGE VISIT', aliases: ['COLLEGEVISIT', 'COLLAGEVISIT', 'COLEGEVISIT'] },
  { category: 'field_work', label: 'Field Work', header: 'FIELD WORK', aliases: ['FIELDWORK'] },
  { category: 'daily_wage', label: 'Daily Wage of Staff', header: 'DAILY WAGE OF STAFF', aliases: ['DAILYWAGEOFSTAFF', 'DAILYWAGOFSTAFF', 'DAILYWAGE', 'DAILYWAGES'] },
  { category: 'legal_expense', label: 'Legal Expense', header: 'LEGAL EXPENSE', aliases: ['LEGALEXPENSE', 'LEAGALEXPENSE', 'LEGALEXPENSES', 'LEAGALEXPENSES', 'LEGAL', 'LEAGAL', 'LEGALFEE', 'LEGALFEES'] },
  { category: 'misc', label: 'Miscellaneous', header: 'MISCELLANEOUS', aliases: ['MISCELLANEOUS', 'MISCELLANOUS', 'MISC', 'OTHERS'] },
];
const IGNORED_HEADERS = ['TOTAL', 'GRANDTOTAL', 'SLNO', 'SINO', 'NO'];
const MONTH_NAMES = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
const ALLOWED_CATEGORIES = new Set(COLUMNS.map((c) => c.category));
const LABELS = Object.fromEntries(COLUMNS.map((c) => [c.category, c.label]));

const normalise = (text) => String(text ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Edit distance between two strings (for tolerating spelling mistakes in headers)
const editDistance = (a, b) => {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = temp;
    }
  }
  return prev[b.length];
};

const matchColumn = (header) => {
  const key = normalise(header);
  if (!key) return null;
  const exact = COLUMNS.find((c) => c.aliases.includes(key));
  if (exact || key.length < 5) return exact || null;

  // Misspelt header: accept the closest category if it is clearly the closest
  // (a few letters off, scaled to length) and no other category is as close
  const allowed = Math.max(1, Math.floor(key.length / 4));
  const ranked = COLUMNS
    .map((c) => ({ c, d: Math.min(...c.aliases.map((a) => editDistance(key, a))) }))
    .sort((x, y) => x.d - y.d);
  const [best, next] = ranked;
  return best.d <= allowed && (!next || next.d > best.d) ? best.c : null;
};

const matchMonth = (value) => {
  const key = normalise(value);
  if (key.length < 3) return null;
  const index = MONTH_NAMES.findIndex((m) => m.startsWith(key) || key.startsWith(m.slice(0, 3)));
  return index === -1 ? null : index + 1;
};

// Plain value of an exceljs cell (formulas give their cached result)
const cellValue = (cell) => {
  const v = cell?.value;
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    if (v instanceof Date) return v;
    if ('result' in v) return v.result ?? null;
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('text' in v) return v.text;
    if ('error' in v) return null;
  }
  return v;
};

const toAmount = (value) => {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/[,₹\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};

// Months are counted in Indian time, matching how daybook dates are entered
const TZ = '+05:30';
// Entry date: last day of the month, midday UTC so it stays on that day in Indian time
const entryDate = (year, month) => new Date(Date.UTC(year, month, 0, 12));
const monthLabel = (month) => MONTH_NAMES[month - 1].charAt(0) + MONTH_NAMES[month - 1].slice(1).toLowerCase();

class DaybookBulkService {
  getColumns() {
    return COLUMNS.map(({ category, label, header }) => ({
      category, label, header, type: DAYBOOK_CATEGORIES_CONFIG[category]?.type || 'expense',
    }));
  }

  async parseWorkbook(buffer, sheetName) {
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(buffer);
    } catch {
      throw new AppError('Could not read the file. Please upload an Excel (.xlsx) file.', 400);
    }

    const sheetNames = workbook.worksheets.map((ws) => ws.name);
    const sheet = sheetName ? workbook.getWorksheet(sheetName) : workbook.worksheets[0];
    if (!sheet) throw new AppError(`Sheet "${sheetName}" not found`, 400);

    // Header row = first row (within the top 20) that has a MONTH cell
    let headerRowNo = null;
    let monthCol = null;
    for (let r = 1; r <= Math.min(sheet.rowCount, 20) && !headerRowNo; r++) {
      sheet.getRow(r).eachCell((cell, col) => {
        if (!headerRowNo && normalise(cellValue(cell)) === 'MONTH') {
          headerRowNo = r;
          monthCol = col;
        }
      });
    }
    if (!headerRowNo) throw new AppError('Could not find the header row. The sheet needs a "MONTH" column.', 400);

    const columns = [];
    const unmatchedColumns = [];
    sheet.getRow(headerRowNo).eachCell((cell, col) => {
      if (col === monthCol) return;
      const header = String(cellValue(cell) ?? '').trim();
      if (!header || IGNORED_HEADERS.includes(normalise(header))) return;
      const match = matchColumn(header);
      if (match) columns.push({ col, header, category: match.category, label: match.label });
      else unmatchedColumns.push(header);
    });
    if (!columns.length) throw new AppError('None of the column headers match a daybook category.', 400);

    const duplicates = columns.filter((c, i) => columns.findIndex((o) => o.category === c.category) !== i);
    if (duplicates.length) {
      throw new AppError(`More than one column maps to the same category: ${duplicates.map((d) => d.header).join(', ')}`, 400);
    }

    const rows = [];
    const errors = [];
    const seenMonths = new Set();
    for (let r = headerRowNo + 1; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      const month = matchMonth(cellValue(row.getCell(monthCol)));
      if (!month) continue; // blank rows, GRAND TOTAL, notes...
      if (seenMonths.has(month)) {
        errors.push(`${monthLabel(month)} appears more than once (row ${r})`);
        continue;
      }
      seenMonths.add(month);

      const amounts = {};
      columns.forEach(({ col, header, category }) => {
        const amount = toAmount(cellValue(row.getCell(col)));
        if (Number.isNaN(amount)) errors.push(`${monthLabel(month)} / ${header}: "${cellValue(row.getCell(col))}" is not a number`);
        else if (amount < 0) errors.push(`${monthLabel(month)} / ${header}: negative amount`);
        else if (amount > 0) amounts[category] = amount;
      });
      rows.push({ month, monthLabel: monthLabel(month), amounts });
    }
    rows.sort((a, b) => a.month - b.month);

    return {
      sheetName: sheet.name,
      sheetNames,
      columns: columns.map(({ header, category, label }) => ({
        header, category, label, type: DAYBOOK_CATEGORIES_CONFIG[category]?.type || 'expense',
      })),
      unmatchedColumns,
      rows,
      errors,
    };
  }

  /** Existing daybook entries for the branch, keyed `${month}:${category}`. */
  async findExisting(branchId, year, categories) {
    const existing = await Daybook.aggregate([
      {
        $match: {
          isDeleted: false,
          branchId: new mongoose.Types.ObjectId(branchId),
          category: { $in: categories },
          date: {
            $gte: new Date(`${year}-01-01T00:00:00${TZ}`),
            $lt: new Date(`${year + 1}-01-01T00:00:00${TZ}`),
          },
        },
      },
      {
        $group: {
          _id: { month: { $month: { date: '$date', timezone: TZ } }, category: '$category' },
          count: { $sum: 1 },
          amount: { $sum: '$amount' },
        },
      },
    ]);
    return Object.fromEntries(existing.map((e) => [`${e._id.month}:${e._id.category}`, { count: e.count, amount: e.amount }]));
  }

  validateTarget({ branchId, year }) {
    if (!branchId) throw new AppError('Branch is required', 400);
    const y = Number(year);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new AppError('A valid year is required', 400);
    return y;
  }

  async preview({ buffer, branchId, year, sheetName }) {
    if (!buffer) throw new AppError('Please choose an Excel file to upload', 400);
    const y = this.validateTarget({ branchId, year });
    const branch = await Branch.findById(branchId).select('name code');
    if (!branch) throw new AppError('Branch not found', 404);

    const parsed = await this.parseWorkbook(buffer, sheetName);
    const existing = await this.findExisting(branchId, y, parsed.columns.map((c) => c.category));

    parsed.rows.forEach((row) => {
      row.existing = {};
      Object.keys(row.amounts).forEach((category) => {
        const found = existing[`${row.month}:${category}`];
        if (found) row.existing[category] = found;
      });
    });

    const entries = parsed.rows.flatMap((r) => Object.keys(r.amounts));
    const conflicts = parsed.rows.reduce((n, r) => n + Object.keys(r.existing).length, 0);
    return {
      ...parsed,
      branch,
      year: y,
      summary: {
        months: parsed.rows.length,
        entries: entries.length,
        totalAmount: parsed.rows.reduce((sum, r) => sum + Object.values(r.amounts).reduce((a, b) => a + b, 0), 0),
        conflicts,
      },
    };
  }

  /**
   * Create the entries confirmed in the preview.
   * entries: [{ month, category, amount }]
   */
  async import({ branchId, year, account, entries, skipExisting = true }, userId) {
    const y = this.validateTarget({ branchId, year });
    if (!['Cash', 'Bank'].includes(account)) throw new AppError('Account must be Cash or Bank', 400);
    if (!Array.isArray(entries) || !entries.length) throw new AppError('Nothing to import', 400);
    if (entries.length > 12 * COLUMNS.length) throw new AppError('Too many entries', 400);

    const branch = await Branch.findById(branchId).select('name code');
    if (!branch) throw new AppError('Branch not found', 404);

    const seen = new Set();
    const clean = entries.map((e, i) => {
      const month = Number(e.month);
      const amount = Number(e.amount);
      if (!Number.isInteger(month) || month < 1 || month > 12) throw new AppError(`Row ${i + 1}: invalid month`, 400);
      if (!ALLOWED_CATEGORIES.has(e.category)) throw new AppError(`Row ${i + 1}: category "${e.category}" is not allowed`, 400);
      if (!Number.isFinite(amount) || amount <= 0) throw new AppError(`Row ${i + 1}: invalid amount`, 400);
      const key = `${month}:${e.category}`;
      if (seen.has(key)) throw new AppError(`${monthLabel(month)} / ${LABELS[e.category]} is listed twice`, 400);
      seen.add(key);
      return { month, category: e.category, amount };
    });

    const existing = await this.findExisting(branchId, y, [...new Set(clean.map((e) => e.category))]);
    const skipped = [];
    const toCreate = [];
    clean.sort((a, b) => a.month - b.month).forEach((e) => {
      if (skipExisting && existing[`${e.month}:${e.category}`]) {
        skipped.push({ ...e, reason: 'Entry already exists for this month' });
      } else {
        toCreate.push(e);
      }
    });

    if (toCreate.length) await this._insertEntries(toCreate, { branch, year: y, account }, userId);

    return {
      created: toCreate.length,
      skipped: skipped.length,
      failed: 0,
      totalAmount: toCreate.reduce((sum, e) => sum + e.amount, 0),
      skippedEntries: skipped.map((s) => ({ ...s, monthLabel: monthLabel(s.month), label: LABELS[s.category] })),
      failedEntries: [],
    };
  }

  /**
   * Same records DaybookService.create makes per entry (daybook entry, voucher,
   * cashbook line for Cash), written in a few batched inserts instead of ~9
   * round trips per entry. All-or-nothing: on failure the batch is rolled back.
   */
  async _insertEntries(entries, { branch, year, account }, userId) {
    const voucherNos = await reserveVoucherNumbers(branch.code, entries.length);
    const now = new Date();

    const rows = entries.map((e, i) => {
      const type = DAYBOOK_CATEGORIES_CONFIG[e.category]?.type || 'expense';
      const date = entryDate(year, e.month);
      const description = `${LABELS[e.category]} - ${monthLabel(e.month)} ${year}`;
      const daybookId = new mongoose.Types.ObjectId();
      const voucherId = new mongoose.Types.ObjectId();
      return {
        daybook: {
          _id: daybookId,
          date,
          branchId: branch._id,
          category: e.category,
          transactionType: type,
          account,
          amount: e.amount,
          paymentMonth: monthLabel(e.month),
          description,
          remarks: 'Monthly expense bulk upload',
          voucherId,
          createdBy: userId,
        },
        voucher: {
          _id: voucherId,
          voucherNo: voucherNos[i],
          branchId: branch._id,
          voucherType: type === 'income' ? 'receipt' : 'payment',
          amount: e.amount,
          description,
          voucherDate: date,
          referenceType: 'Daybook',
          referenceId: daybookId,
          createdBy: userId,
        },
        cashbook: account === 'Cash' ? {
          date,
          branchId: branch._id,
          category: e.category,
          description,
          credited: type === 'income' ? e.amount : 0,
          debited: type === 'expense' ? e.amount : 0,
          runningBalance: 0, // recalculated below
          remarks: 'Monthly expense bulk upload',
          voucherId,
          daybookId,
          createdBy: userId,
          createdAt: now,
        } : null,
      };
    });

    const daybookIds = rows.map((r) => r.daybook._id);
    try {
      await Daybook.insertMany(rows.map((r) => r.daybook));
      await Voucher.insertMany(rows.map((r) => r.voucher));
      const cash = rows.map((r) => r.cashbook).filter(Boolean);
      if (cash.length) await Cashbook.insertMany(cash);
    } catch (err) {
      await Promise.all([
        Daybook.deleteMany({ _id: { $in: daybookIds } }),
        Voucher.deleteMany({ _id: { $in: rows.map((r) => r.voucher._id) } }),
        Cashbook.deleteMany({ daybookId: { $in: daybookIds } }),
      ]);
      throw new AppError(`Import failed, nothing was saved: ${err.message}`, 400);
    }

    // Entries are back-dated, so rebuild the branch's cash running balances
    if (account === 'Cash') await DaybookService._recalculateCashbookBalances(branch._id);
  }

  // ── Clear expenses ───────────────────────────────────────
  // Only the expense categories of the monthly sheet. Entries created by the
  // system (college/agent payments, profit share, GOC transfers) and all income
  // are never touched.
  _expenseFilter({ branchId, year }) {
    const filter = {
      category: { $in: [...ALLOWED_CATEGORIES] },
      paymentId: null, // matches missing or null — never entries linked to a payment
      agentPaymentId: null,
    };
    if (branchId) filter.branchId = new mongoose.Types.ObjectId(branchId);
    if (year) {
      const y = Number(year);
      if (!Number.isInteger(y)) throw new AppError('Invalid year', 400);
      filter.date = {
        $gte: new Date(`${y}-01-01T00:00:00${TZ}`),
        $lt: new Date(`${y + 1}-01-01T00:00:00${TZ}`),
      };
    }
    return filter;
  }

  /** What "clear expenses" would remove, per category. */
  async expenseSummary({ branchId, year }) {
    const rows = await Daybook.aggregate([
      { $match: { ...this._expenseFilter({ branchId, year }), isDeleted: false } },
      { $group: { _id: '$category', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ]);
    const categories = rows
      .map((r) => ({ category: r._id, label: LABELS[r._id], count: r.count, amount: r.amount }))
      .sort((a, b) => b.amount - a.amount);
    return {
      count: categories.reduce((s, c) => s + c.count, 0),
      amount: categories.reduce((s, c) => s + c.amount, 0),
      categories,
    };
  }

  /** Remove expense entries plus their vouchers and cashbook lines. */
  async clearExpenses({ branchId, year, hard = false }, userId) {
    const filter = this._expenseFilter({ branchId, year });
    if (!hard) filter.isDeleted = false;

    const entries = await Daybook.find(filter)
      .setOptions({ includeDeleted: true })
      .select('_id voucherId branchId')
      .lean();
    if (!entries.length) return { deletedCount: 0, message: 'No expense entries to clear' };

    const ids = entries.map((e) => e._id);
    const voucherIds = entries.map((e) => e.voucherId).filter(Boolean);
    const branchIds = [...new Set(entries.map((e) => String(e.branchId)))];
    const stamp = { isDeleted: true, deletedAt: new Date(), deletedBy: userId };

    if (hard) {
      await Promise.all([
        Daybook.deleteMany({ _id: { $in: ids } }),
        Voucher.deleteMany({ _id: { $in: voucherIds } }),
        Cashbook.deleteMany({ daybookId: { $in: ids } }),
      ]);
    } else {
      await Promise.all([
        Daybook.updateMany({ _id: { $in: ids } }, stamp),
        Voucher.updateMany({ _id: { $in: voucherIds } }, stamp),
        Cashbook.updateMany({ daybookId: { $in: ids } }, stamp),
      ]);
    }

    // Cash expenses leave the cashbook, so rebuild running balances
    for (const id of branchIds) {
      await DaybookService._recalculateCashbookBalances(id);
    }

    return {
      deletedCount: ids.length,
      message: `${ids.length} expense entries ${hard ? 'permanently deleted' : 'cleared'}`,
    };
  }

  /** Blank template in the same layout as the branch expense sheet. */
  async template(year) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Expenses');
    const headers = ['MONTH', ...COLUMNS.map((c) => c.header), 'TOTAL'];
    const lastCol = headers.length;
    const colLetter = (n) => sheet.getColumn(n).letter;

    sheet.mergeCells(1, 1, 1, lastCol);
    const title = sheet.getCell(1, 1);
    title.value = `BRANCH EXPENSES ${year || ''}`.trim();
    title.font = { bold: true, size: 14, underline: true };
    title.alignment = { horizontal: 'center' };

    const headerRow = sheet.getRow(2);
    headers.forEach((h, i) => {
      const cell = headerRow.getCell(i + 1);
      cell.value = h;
      cell.font = { bold: true };
      cell.alignment = { wrapText: true, vertical: 'middle' };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
    });
    headerRow.height = 32;

    MONTH_NAMES.forEach((m, i) => {
      const r = i + 3;
      sheet.getCell(r, 1).value = m.slice(0, 3);
      sheet.getCell(r, 1).font = { bold: true };
      sheet.getCell(r, lastCol).value = { formula: `SUM(${colLetter(2)}${r}:${colLetter(lastCol - 1)}${r})` };
    });

    const totalRow = 3 + MONTH_NAMES.length + 1;
    sheet.getCell(totalRow, 1).value = 'GRAND TOTAL';
    for (let c = 2; c <= lastCol; c++) {
      sheet.getCell(totalRow, c).value = { formula: `SUM(${colLetter(c)}3:${colLetter(c)}${totalRow - 2})` };
    }
    sheet.getRow(totalRow).font = { bold: true };

    sheet.getColumn(1).width = 14;
    for (let c = 2; c <= lastCol; c++) {
      sheet.getColumn(c).width = 13;
      sheet.getColumn(c).numFmt = '#,##0';
    }
    sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: 2 }];

    return workbook.xlsx.writeBuffer();
  }
}

module.exports = new DaybookBulkService();
