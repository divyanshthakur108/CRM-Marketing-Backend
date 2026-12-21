import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { metaWebhookService } from './metaWebhookService.js';
import { sendSuccess } from '../../utils/response.js';
import { AppError } from '../../utils/AppError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { logger } from '../../config/logger.js';
import { isLeadAdsEnabled } from '../meta/leadAdsConfig.js';

export const webhooksRouter = Router();

declare module 'http' {
  interface IncomingMessage {
    /** The exact bytes received; set by the JSON parser for webhook paths so signatures can be checked */
    rawBody?: Buffer;
  }
}

/** Meta signs the exact bytes it sends, so the signature is checked on those bytes, not on re-serialised JSON */
const signedBytes = (req: Request): Buffer => req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));

/** The handshake token comes only from the environment. No built-in default: unset means the handshake fails. */
const tokenMatches = (given: unknown, expected: string | undefined): boolean => {
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * Meta Webhook Verification Handshake (GET)
 */
webhooksRouter.get('/meta-leads', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && tokenMatches(token, process.env.META_WEBHOOK_VERIFY_TOKEN)) {
    res.status(200).send(challenge);
    return;
  }

  res.status(403).json({ error: 'Webhook verification token mismatch' });
});

/**
 * Meta Webhook Inbound Lead Receiver (POST)
 */
webhooksRouter.post(
  '/meta-leads',
  asyncHandler(async (req: Request, res: Response) => {
    const signature = req.headers['x-hub-signature-256'] as string | undefined;

    // Verify signature
    const isValid = metaWebhookService.verifySignature(signedBytes(req), signature);
    if (!isValid) {
      throw AppError.forbidden('Invalid Meta webhook signature', 'INVALID_SIGNATURE');
    }

    // Lead Ads is switched off: the delivery is genuine and acknowledged (so Facebook does not keep retrying),
    // but no lead is read from Facebook and nothing is stored.
    if (!isLeadAdsEnabled()) {
      logger.info('Meta lead webhook received but lead ads are disabled (META_LEADADS_ENABLED is off); nothing fetched or stored');
      sendSuccess(res, { success: false, disabled: true }, 200, { message: 'Lead ads are disabled; the delivery was acknowledged and not stored' });
      return;
    }

    const result = await metaWebhookService.processLeadWebhook(req.body);
    sendSuccess(res, result, 200, { message: result.message });
  })
);

/**
 * WhatsApp Webhook Verification Handshake (GET)
 */
webhooksRouter.get('/whatsapp', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const expected = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || process.env.META_WEBHOOK_VERIFY_TOKEN;

  if (mode === 'subscribe' && tokenMatches(token, expected)) {
    res.status(200).send(challenge);
    return;
  }

  res.status(403).json({ error: 'WhatsApp webhook verification token mismatch' });
});

/**
 * WhatsApp Inbound Message Receiver (POST)
 */
webhooksRouter.post(
  '/whatsapp',
  asyncHandler(async (req: Request, res: Response) => {
    const signature = req.headers['x-hub-signature-256'] as string | undefined;

    // Verify signature using WhatsApp adapter
    const adapter = (await import('../whatsapp/adapters/index.js')).getWhatsAppAdapter();
    const isValid = adapter.verifyWebhookSignature(signedBytes(req), signature);
    if (!isValid) {
      throw AppError.forbidden('Invalid WhatsApp webhook signature', 'INVALID_SIGNATURE');
    }

    const { whatsAppService } = await import('../whatsapp/whatsAppService.js');
    const result = await whatsAppService.processInboundWebhook(req.body);
    sendSuccess(res, result, 200, { message: 'WhatsApp message processed' });
  })
);

