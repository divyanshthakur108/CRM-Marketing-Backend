/**
 * Public endpoints that Facebook calls itself (no login, no cookies). Each one is trusted only after the
 * `signed_request` signature is verified with the app secret.
 *
 *   POST /api/v1/meta-callbacks/data-deletion   -> { url, confirmation_code }   (Meta's required reply shape)
 *   POST /api/v1/meta-callbacks/deauthorize     -> {}
 *   GET  /api/v1/meta-callbacks/deletion-status?code=...   -> what was done, for the status page
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/AppError.js';
import { sendSuccess } from '../../utils/response.js';
import { env } from '../../config/env.js';
import { dataDeletionService, parseSignedRequest } from './dataDeletionService.js';

export const metaCallbacksRouter = Router();

metaCallbacksRouter.post(
  '/data-deletion',
  asyncHandler(async (req: Request, res: Response) => {
    const { userId } = parseSignedRequest(req.body?.signed_request);
    const result = await dataDeletionService.deleteUserData(userId);
    const base = (env.CLIENT_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '');
    // Meta wants exactly these two keys, not the app's usual response envelope
    res.status(200).json({ url: `${base}/data-deletion?code=${result.confirmationCode}`, confirmation_code: result.confirmationCode });
  })
);

metaCallbacksRouter.post(
  '/deauthorize',
  asyncHandler(async (req: Request, res: Response) => {
    const { userId } = parseSignedRequest(req.body?.signed_request);
    await dataDeletionService.deauthorize(userId);
    res.status(200).json({});
  })
);

metaCallbacksRouter.get(
  '/deletion-status',
  asyncHandler(async (req: Request, res: Response) => {
    const status = await dataDeletionService.status(req.query.code);
    if (!status) throw new AppError(404, 'NOT_FOUND', 'No request found for that confirmation code');
    sendSuccess(res, status);
  })
);
