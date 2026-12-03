import { Router } from 'express';
import { getFinancialReport } from '../controllers/report.controller.js';
import { verifyJWT } from '../middlewares/auth.js';
import { requireTenant } from '../middlewares/tenant.js';
import { requireActiveSaaS } from '../middlewares/saasGuard.js';
import { requirePermission } from '../middlewares/rbac.js';

const router = Router();
router.use(verifyJWT, requireTenant, requireActiveSaaS);

router.get('/financial', requirePermission('view_reports'), getFinancialReport);

export default router;
