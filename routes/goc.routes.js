const express = require('express');
const router = express.Router();
const gocController = require('../controllers/goc.controller');
const { authenticate, authorize } = require('../middlewares');
const { ROLES } = require('../utils/constants');

router.use(authenticate, authorize(ROLES.SUPER_ADMIN));

router.get('/summary', gocController.getSummary);
router.post('/sync', gocController.sync);

router.get('/contributions', gocController.getContributions);
router.post('/contributions/:id/transfer', gocController.recordTransfer); // manual transfer / revive
router.put('/contributions/:id/transfer', gocController.updateTransfer);  // edit ref, date, mode, notes
router.post('/contributions/:id/reverse', gocController.reverseTransfer);

router.get('/distributions', gocController.getDistributions);
router.post('/distributions', gocController.createDistribution);
router.get('/distributions/:id', gocController.getDistributionById);
router.delete('/distributions/:id', gocController.deleteDistribution);

module.exports = router;
