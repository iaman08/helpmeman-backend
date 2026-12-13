const router = require('express').Router();
const { authenticate } = require('../middleware/auth');
const controller = require('../controllers/menteeOnboarding.controller');

router.use(authenticate);
router.get('/onboarding', controller.status);
router.put('/onboarding', controller.saveStep);
router.post('/onboarding/complete', controller.complete);
router.post('/onboarding/skip', controller.skip);
router.get('/recommendations', controller.recommendations);

module.exports = router;
