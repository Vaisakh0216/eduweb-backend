const mongoose = require('mongoose');
const gocService = require('../services/goc.service');

const getSummary = async (req, res, next) => {
  try {
    const branchFilter = req.query.branchId
      ? { branchId: new mongoose.Types.ObjectId(req.query.branchId) }
      : {};
    const summary = await gocService.getSummary(branchFilter);
    res.status(200).json({ success: true, data: summary });
  } catch (error) { next(error); }
};

const getContributions = async (req, res, next) => {
  try {
    const result = await gocService.getContributions(req.query);
    res.status(200).json({ success: true, ...result });
  } catch (error) { next(error); }
};

const recordTransfer = async (req, res, next) => {
  try {
    const contribution = await gocService.recordTransfer(req.params.id, req.body, req.user._id);
    res.status(200).json({ success: true, message: 'GOC transfer recorded', data: contribution });
  } catch (error) { next(error); }
};

const updateTransfer = async (req, res, next) => {
  try {
    const contribution = await gocService.updateTransfer(req.params.id, req.body, req.user._id);
    res.status(200).json({ success: true, message: 'GOC transfer updated', data: contribution });
  } catch (error) { next(error); }
};

const reverseTransfer = async (req, res, next) => {
  try {
    const contribution = await gocService.reverseTransfer(req.params.id, req.user._id, req.body?.reason);
    res.status(200).json({ success: true, message: 'GOC transfer reversed', data: contribution });
  } catch (error) { next(error); }
};

const sync = async (req, res, next) => {
  try {
    const result = await gocService.syncAll(req.user._id);
    res.status(200).json({ success: true, message: 'GOC contributions synced', data: result });
  } catch (error) { next(error); }
};

const createDistribution = async (req, res, next) => {
  try {
    const distribution = await gocService.createDistribution(req.body, req.user._id);
    res.status(201).json({ success: true, message: 'GOC distributed', data: distribution });
  } catch (error) { next(error); }
};

const getDistributions = async (req, res, next) => {
  try {
    const distributions = await gocService.getDistributions();
    res.status(200).json({ success: true, data: distributions });
  } catch (error) { next(error); }
};

const getDistributionById = async (req, res, next) => {
  try {
    const result = await gocService.getDistributionById(req.params.id);
    res.status(200).json({ success: true, data: result });
  } catch (error) { next(error); }
};

const deleteDistribution = async (req, res, next) => {
  try {
    await gocService.deleteDistribution(req.params.id);
    res.status(200).json({ success: true, message: 'GOC distribution deleted' });
  } catch (error) { next(error); }
};

module.exports = {
  getSummary,
  getContributions,
  recordTransfer,
  updateTransfer,
  reverseTransfer,
  sync,
  createDistribution,
  getDistributions,
  getDistributionById,
  deleteDistribution,
};
