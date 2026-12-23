import { Router } from 'express';
import { calendarSettingsController } from './controller.js';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { authorize } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);
router.use(resolveTenant);

// Personal preferences: anyone who can see the calendar can keep their own settings (never anyone else's)
router.get('/', authorize('plans:read'), asyncHandler(calendarSettingsController.get));
router.put('/', authorize('plans:read'), asyncHandler(calendarSettingsController.save));

export default router;
