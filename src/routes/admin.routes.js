const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { roleGuard } = require('../middleware/roleGuard');
const { mustChangePassword } = require('../middleware/mustChangePassword');
const admin = require('../controllers/admin.controller');

router.use(authenticate);
router.use(mustChangePassword);
router.use(roleGuard('SUPER_ADMIN', 'ADMIN'));

router.get('/dashboard', admin.getDashboard);
router.get('/mentors/pending', admin.getPendingMentors);
router.get('/mentors/:id', admin.getMentorDetail);
router.post('/mentors/:id/approve', admin.approveMentorHandler);
router.post('/mentors/:id/reject', admin.rejectMentorHandler);
router.get('/mentors', admin.getAllMentors);
router.delete('/mentors/:id', admin.deleteMentorHandler);
// Irreversible bulk wipe (bookings, earnings, reviews): super admins only.
router.post('/mentors/delete-all', roleGuard('SUPER_ADMIN'), admin.deleteAllMentorsHandler);
router.put('/mentors/:id/toggle-active', admin.toggleMentorActive);
router.post('/mentors/:id/toggle-active', admin.toggleMentorActive);
router.patch('/mentors/:id/price', admin.updateMentorPrice);
router.put('/mentors/:id/price', admin.updateMentorPrice);
router.post('/mentors/:id/price', admin.updateMentorPrice);
router.get('/users', admin.getAllUsers);
router.post('/users/:id/status', admin.setUserStatusHandler);
router.post('/users/:id/request-deletion', admin.requestUserDeletionHandler);
router.get('/users/deletion-requests', admin.getAdminDeletionRequestsHandler);
router.get('/bookings', admin.getAllBookings);
router.get('/categories', admin.getCategories);
router.post('/categories', admin.createCategory);
router.put('/categories/:id', admin.updateCategory);
const { viewAuditLogs } = require('../controllers/superAdmin.controller');

router.get('/audit-logs', viewAuditLogs);
router.get('/earnings', admin.getEarnings);
router.get('/reviews', admin.getAllReviews);
router.get('/chats/stats', admin.getChatStats);

module.exports = router;
