const express = require('express');
const router = express.Router();
const {
    createPlan,
    getAllPlans,
    updatePlan,
    deactivatePlan,
    assignSubscription,
    getAllAdmins,
    setAdminStatus,
} = require('../controllers/superAdminController');
const { verifySuperAdminToken } = require('../middleware/authMiddleware');
const platform = require('../controllers/platformDashboardController');
const engagement = require('../controllers/engagementController');
const support = require('../controllers/supportController');

const tutorialImages = require('../controllers/tutorialImageController');
const imageUpload = require('../middleware/imageUpload');

router.use(verifySuperAdminToken);

// Platform console reads. Keep these behind the superadmin role gate; none
// of these endpoints may be called with a shop-owner token.
router.get('/me', platform.me);
router.get('/overview', platform.overview);
router.get('/shops', platform.shops);
router.get('/shops/:id', platform.shop);
router.get('/owners', platform.owners);
router.get('/owners/:id', platform.owner);
router.get('/payments', platform.payments);
router.get('/rewards', platform.rewards);
router.get('/support-requests', platform.supportRequests);
router.patch('/support-requests/:id', support.updateStatus);
router.get('/support-content/faqs', support.listFaqs);
router.post('/support-content/faqs', support.createFaq);
router.put('/support-content/faqs/:id', support.updateFaq);
router.delete('/support-content/faqs/:id', support.deleteFaq);
router.get('/support-content/contact', support.getContact);
router.put('/support-content/contact', support.updateContact);

// Remote home-popup campaigns. Only superadmins can manage them.
router.get('/stock-mode-tutorial-images', tutorialImages.listForSuperAdmin);
router.post('/stock-mode-tutorial-images/:stockType/image', imageUpload.single('image'), tutorialImages.upload);
router.put('/stock-mode-tutorial-images/:stockType', tutorialImages.save);
router.delete('/stock-mode-tutorial-images/:stockType', tutorialImages.remove);

router.get('/app-popups', engagement.list);
router.post('/app-popups', engagement.save);
router.put('/app-popups/:id', engagement.save);
router.delete('/app-popups/:id', engagement.remove);

// Plan CRUD
router.post('/plans/add', createPlan);
router.get('/plans/all', getAllPlans);
router.put('/plans/update/:id', updatePlan);
router.delete('/plans/deactivate/:id', deactivatePlan);

// Manual subscription assignment (bank transfer sales, goodwill extensions)
router.post('/subscriptions/assign', assignSubscription);

// Admin (tenant) management
router.get('/admins', getAllAdmins);
router.put('/admins/:id/status', setAdminStatus);

module.exports = router;
