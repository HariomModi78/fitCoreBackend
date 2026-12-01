import { Router } from 'express';
import {
  getPlatformStats,
  getAllGyms,
  updateGymStatus,
  getPlatformUsers,
  getPlatformAuditLogs,
  getCheckoutAttempts,
  resolveUserCheckoutAttempts,
} from '../controllers/superadmin.controller.js';
import {
  getSaaSPlans,
  createSaaSPlan,
  updateSaaSPlan,
  deleteSaaSPlan,
  getSaaSCoupons,
  createSaaSCoupon,
  updateSaaSCoupon,
  deleteSaaSCoupon,
} from '../controllers/saas.controller.js';
import { verifyJWT, verifySuperAdmin } from '../middlewares/auth.js';

const router = Router();

// Strict security enforcement: All superadmin routes require valid JWT + isSuperAdmin: true
router.use(verifyJWT, verifySuperAdmin);

// Platform Overview & KPIs
router.get('/stats', getPlatformStats);

// Gym Tenants Management
router.get('/gyms', getAllGyms);
router.patch('/gyms/:id/status', updateGymStatus);

// SaaS Pricing Plans Management
router.get('/plans', getSaaSPlans);
router.post('/plans', createSaaSPlan);
router.patch('/plans/:id', updateSaaSPlan);
router.delete('/plans/:id', deleteSaaSPlan);

// SaaS Coupon Codes Management
router.get('/coupons', getSaaSCoupons);
router.post('/coupons', createSaaSCoupon);
router.patch('/coupons/:id', updateSaaSCoupon);
router.delete('/coupons/:id', deleteSaaSCoupon);

// Users & Audit Logs & Checkout Leads
router.get('/users', getPlatformUsers);
router.get('/audit-logs', getPlatformAuditLogs);
router.get('/checkout-leads', getCheckoutAttempts);
router.delete('/checkout-leads/user/:userId', resolveUserCheckoutAttempts);

export default router;
