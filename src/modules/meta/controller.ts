import { Request, Response } from 'express';
import { metaConnectionService } from './metaConnectionService.js';
import { sendSuccess } from '../../utils/response.js';
import { AppError } from '../../utils/AppError.js';

/** Connected, but never reported as fully ready when Reel permissions are missing */
const connectedMessage = (status: { reelPermissions?: { missing: string[]; message?: string } }): string =>
  status.reelPermissions?.missing.length
    ? `Facebook is connected, but it is not ready for Reels. ${status.reelPermissions.message ?? ''}`.trim()
    : 'Meta account connected successfully';

export class MetaController {
  async getConnectUrl(req: Request, res: Response) {
    const orgId = req.organizationId || (req.headers['x-organization-id'] as string);
    if (!orgId) {
      throw AppError.badRequest('Organization context is required');
    }
    const result = await metaConnectionService.getConnectUrl(orgId);
    return sendSuccess(res, result, 200, { message: 'Meta connect URL generated' });
  }

  async handleCallback(req: Request, res: Response) {
    const orgId = req.organizationId || (req.headers['x-organization-id'] as string);
    if (!orgId) {
      throw AppError.badRequest('Organization context is required');
    }
    const { code, state } = req.body;
    if (!code) {
      throw AppError.badRequest('Authorization code is required');
    }

    const outcome = await metaConnectionService.handleCallback(orgId, code, typeof state === 'string' ? state : undefined);
    if (outcome.kind === 'select_page') {
      // Several Pages were shared: the person chooses one next (names only, never tokens)
      return sendSuccess(
        res,
        { selectionRequired: true, selectionId: outcome.selectionId, pages: outcome.pages },
        200,
        { message: 'Choose the Facebook Page to connect' }
      );
    }
    // Return the safe status view, never the saved record (it holds the encrypted token)
    const status = await metaConnectionService.getConnectionStatus(orgId);
    return sendSuccess(res, status, 200, { message: connectedMessage(status) });
  }

  async selectPage(req: Request, res: Response) {
    const orgId = req.organizationId || (req.headers['x-organization-id'] as string);
    if (!orgId) {
      throw AppError.badRequest('Organization context is required');
    }
    const { selectionId, pageId } = req.body ?? {};
    if (typeof selectionId !== 'string' || typeof pageId !== 'string' || !selectionId || !pageId) {
      throw AppError.badRequest('selectionId and pageId are required');
    }
    await metaConnectionService.selectPage(orgId, selectionId, pageId);
    const status = await metaConnectionService.getConnectionStatus(orgId);
    return sendSuccess(res, status, 200, { message: connectedMessage(status) });
  }

  async getStatus(req: Request, res: Response) {
    const orgId = req.organizationId || (req.headers['x-organization-id'] as string);
    if (!orgId) {
      throw AppError.badRequest('Organization context is required');
    }
    const status = await metaConnectionService.getConnectionStatus(orgId);
    return sendSuccess(res, status, 200, { message: 'Meta connection status retrieved' });
  }

  /** Asks Facebook (read-only) whether the saved connection is still healthy. Never returns a token. */
  async checkConnection(req: Request, res: Response) {
    const orgId = req.organizationId || (req.headers['x-organization-id'] as string);
    if (!orgId) {
      throw AppError.badRequest('Organization context is required');
    }
    const health = await metaConnectionService.checkConnection(orgId);
    return sendSuccess(res, health, 200, { message: health.summary });
  }

  async disconnect(req: Request, res: Response) {
    const orgId = req.organizationId || (req.headers['x-organization-id'] as string);
    if (!orgId) {
      throw AppError.badRequest('Organization context is required');
    }
    await metaConnectionService.disconnect(orgId);
    return sendSuccess(res, { disconnected: true }, 200, {
      message: 'Meta accounts disconnected successfully',
    });
  }
}

export const metaController = new MetaController();
