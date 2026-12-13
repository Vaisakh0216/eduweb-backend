const express = require('express');
const multer = require('multer');
const router = express.Router();
const AppError = require('../utils/AppError');
const { daybookController } = require('../controllers');
const {
  authenticate,
  authorize,
  validate,
  filterByBranch,
  checkBranchAccess,
} = require('../middlewares');
const { daybook: daybookValidator } = require('../validators');
const { ROLES } = require('../utils/constants');
const { createS3Upload } = require('../utils/s3');

const upload = createS3Upload('daybook');

// Excel files for bulk upload are parsed in memory, never stored
const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /\.xlsx$/i.test(file.originalname);
    cb(ok ? null : new AppError('Please upload an Excel (.xlsx) file', 400), ok);
  },
});

router.get(
  '/:id/attachments/:attachmentId',
  daybookController.getAttachment
);

router.use(authenticate);

router.get(
  '/summary',
  filterByBranch,
  daybookController.getSummary
);

router.get(
  '/category-breakdown',
  filterByBranch,
  daybookController.getCategoryBreakdown
);

router.get(
  '/export',
  filterByBranch,
  daybookController.exportCSV
);

router.post(
  '/opening-balance',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN),
  daybookController.setOpeningBalance
);

router.get(
  '/opening-balance/:branchId',
  daybookController.getOpeningBalance
);

// Monthly expense bulk upload (Excel). Multer runs before checkBranchAccess so
// branchId in the multipart body is available to it.
router.get(
  '/bulk-expenses/template',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN),
  daybookController.bulkExpenseTemplate
);

router.post(
  '/bulk-expenses/preview',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN),
  excelUpload.single('file'),
  checkBranchAccess('branchId'),
  daybookController.bulkExpensePreview
);

// Clear only the sheet's expense categories (super admin, like Clear Daybook)
router.get(
  '/clear-expenses/summary',
  authorize(ROLES.SUPER_ADMIN),
  daybookController.expenseClearSummary
);

router.delete(
  '/clear-expenses',
  authorize(ROLES.SUPER_ADMIN),
  daybookController.clearExpenses
);

router.post(
  '/bulk-expenses/import',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN),
  checkBranchAccess('branchId'),
  daybookController.bulkExpenseImport
);

router.post(
  '/',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.STAFF),
  checkBranchAccess('branchId'),
  validate(daybookValidator.createDaybookSchema),
  daybookController.create
);

router.get(
  '/',
  filterByBranch,
  daybookController.findAll
);

router.get(
  '/petty-cash',
  filterByBranch,
  daybookController.getPettyCashData
);

router.get(
  '/:id',
  daybookController.findById
);

router.put(
  '/:id',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.STAFF),
  validate(daybookValidator.updateDaybookSchema),
  daybookController.update
);

router.delete(
  '/clear',
  authorize(ROLES.SUPER_ADMIN),
  daybookController.clearAll
);

router.delete(
  '/hard-clear',
  authorize(ROLES.SUPER_ADMIN),
  daybookController.hardClearAll
);

router.delete(
  '/:id',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN),
  daybookController.remove
);

router.post(
  '/:id/attachments',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.STAFF),
  upload.single('file'),
  daybookController.addAttachment
);

router.delete(
  '/:id/attachments/:attachmentId',
  authorize(ROLES.SUPER_ADMIN, ROLES.ADMIN),
  daybookController.removeAttachment
);

module.exports = router;
