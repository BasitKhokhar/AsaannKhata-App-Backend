const express = require('express');
const { verifyAdminToken } = require('../middleware/authMiddleware');
const controller = require('../controllers/tutorialImageController');

const router = express.Router();
router.get('/stock-modes', verifyAdminToken, controller.listForMobile);

module.exports = router;