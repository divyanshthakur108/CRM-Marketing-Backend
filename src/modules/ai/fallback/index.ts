import sharp from 'sharp';
import { env } from '../../../config/env.js';
import { getTodayGeminiUsage } from '../../videolab/cacheModel.js';
import type { IAIProvider } from '../providers/provider.interface.js';
import { chatVision, redactContacts } from './providers.js';
import { FallbackRouter, type VisionRequest } from './router.js';

export * from './router.js';

/** A smaller copy is enough to describe a photo, and keeps the fallbacks inside their free token limits */
const smaller = (images: VisionRequest['images']) =>
  Promise.all(
    images.slice(0, 3).map(async (i) => ({
      data: await sharp(i.data).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer(),
      mimeType: 'image/jpeg',
    }))
  );

export function createVisionRouter(gemini: Pick<IAIProvider, 'generateJson'> & { isConfigured: () => boolean }): FallbackRouter {
  return new FallbackRouter([
    {
      id: 'gemini',
      label: 'Gemini',
      model: () => env.GEMINI_TEXT_MODEL,
      configured: () => gemini.isConfigured(),
      // Counted and limited inside the Gemini provider
      dailyLimit: () => null,
      usedToday: async () => {
        const u = await getTodayGeminiUsage();
        return { used: u.totalCount, limit: u.limit };
      },
      call: (r) => gemini.generateJson(r.prompt, { images: r.images, feature: r.feature }),
    },
    {
      id: 'groq',
      label: 'Groq',
      model: () => env.GROQ_VISION_MODEL,
      configured: () => env.AI_FALLBACK_ENABLED && Boolean(env.GROQ_API_KEY),
      dailyLimit: () => env.GROQ_DAILY_LIMIT,
      call: async (r) =>
        chatVision({
          url: 'https://api.groq.com/openai/v1/chat/completions',
          key: env.GROQ_API_KEY,
          model: env.GROQ_VISION_MODEL,
          prompt: redactContacts(r.prompt),
          images: await smaller(r.images),
          // Qwen "thinks" by default, which spends the free tokens for no benefit here
          extra: env.GROQ_VISION_MODEL.startsWith('qwen/') ? { reasoning_effort: 'none' } : undefined,
        }),
    },
    {
      id: 'openrouter',
      label: 'OpenRouter (free)',
      model: () => env.OPENROUTER_VISION_MODEL,
      // Only free models: this never spends credit
      configured: () => env.AI_FALLBACK_ENABLED && Boolean(env.OPENROUTER_API_KEY) && env.OPENROUTER_VISION_MODEL.endsWith(':free'),
      dailyLimit: () => env.OPENROUTER_DAILY_LIMIT,
      call: async (r) =>
        chatVision({
          url: 'https://openrouter.ai/api/v1/chat/completions',
          key: env.OPENROUTER_API_KEY,
          model: env.OPENROUTER_VISION_MODEL,
          prompt: redactContacts(r.prompt),
          images: await smaller(r.images),
          // Never route a client's photo to a host that may train on it
          extra: { provider: { data_collection: 'deny' } },
        }),
    },
  ]);
}
