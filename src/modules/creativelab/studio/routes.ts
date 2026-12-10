import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { validate } from '../../../middleware/validate.js';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { AppError } from '../../../utils/AppError.js';
import { sendSuccess } from '../../../utils/response.js';
import { getTodayGeminiUsage } from '../../videolab/cacheModel.js';
import { CreativeLabAsset, CreativeLabProject } from '../model.js';
import { CreativeLabReel, CreativeLabVoice } from './model.js';
import { guardByProjectOf, guardProjectParam } from '../tenantGuard.js';
import { MAX_SCENES, MIN_SCENE_SECONDS, reelService } from './reel.js';
import { factSet, narrationDraft, placeNames, placeOptions } from './synth.js';
import { animatedAvailable } from './animated.js';
import { autoPlan } from './autoPlan.js';
import { measureFootage } from './footage.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { MAX_CHARS, MAX_LINES, VOICE_MODEL, VOICE_NAME, voiceService } from './voice.js';

/**
 * Video Studio endpoints. Mounted inside the Creative Lab router, so the platform-admin check already ran.
 * Presenter video from Google Flow is NOT here on purpose: it has no API and stays a manual step.
 */
const router = Router();
// the parent router's checks do not run for this child router's parameters, so repeat them here
router.param('id', guardProjectParam);
router.param('voiceId', guardByProjectOf(CreativeLabVoice as never, 'Voice'));
router.param('reelId', guardByProjectOf(CreativeLabReel as never, 'Reel'));

const lineSchema = z.object({ text: z.string().trim().max(600), caption: z.string().trim().max(220).optional() });
const voiceSchema = z.object({
  lines: z.array(lineSchema).min(1).max(MAX_LINES),
  pace: z.enum(['slow', 'normal', 'brisk']).default('normal'),
  language: z.enum(['pa', 'hi', 'en']).default('pa'),
  confirmFreeRequest: z.boolean().default(false),
});
const voiceStatusSchema = z.object({ status: z.enum(['APPROVED', 'REJECTED', 'READY']) });
const reelSchema = z.object({
  title: z.string().trim().min(1, 'Give the reel a title').max(160),
  template: z.enum(['dark-gold', 'clean']).default('dark-gold'),
  captions: z.boolean().default(true),
  voiceId: z.string().optional(),
  transition: z.enum(['fade', 'wipe', 'reveal', 'blur']).default('fade'),
  endCard: z.boolean().default(true),
  engine: z.enum(['classic', 'animated']).default('classic'),
  music: z.object({ key: z.string().max(200), volume: z.number().min(0).max(1).optional(), startSeconds: z.number().min(0).max(3600).optional() }).optional(),
  scenes: z
    .array(
      z.object({
        kind: z.enum(['media', 'map', 'facts', 'amenities', 'price']).default('media'),
        priceConfirmed: z.boolean().optional(),
        assetId: z.string().optional(),
        placeIds: z.array(z.string().max(40)).max(6).optional(),
        source: z.enum(['original', 'cleaned']).default('original'),
        startSeconds: z.number().min(0).max(3600).default(0),
        durationSeconds: z.number().min(MIN_SCENE_SECONDS).max(12).default(4),
        motion: z.enum(['push', 'pull', 'drift', 'tilt']).default('push'),
        label: z.string().trim().max(40).optional(),
        caption: z.string().trim().max(220).optional(),
      })
    )
    .min(1)
    .max(MAX_SCENES),
});

/** What the Studio can and cannot do on this server, for the page to show honestly */
router.get(
  '/studio/capabilities',
  asyncHandler(async (_req: Request, res: Response) => {
    const usage = await getTodayGeminiUsage();
    sendSuccess(res, {
      voice: { available: true, voice: VOICE_NAME, model: VOICE_MODEL, maxLines: MAX_LINES, maxCharacters: MAX_CHARS, freeTierOnly: true, usd: 0, geminiToday: usage },
      reel: { available: true, animated: animatedAvailable(), templates: ['dark-gold', 'clean'], maxScenes: MAX_SCENES, minSceneSeconds: MIN_SCENE_SECONDS, usd: 0, note: 'Rendered on this server with ffmpeg. No paid service.' },
      presenter: {
        available: false,
        mode: 'manual',
        reason: 'The presenter video is made on the Google Flow website (free credits, no API). Make it there and keep the file. Adding that clip to a reel here is not built yet.',
      },
      imageEnhance: {
        available: true,
        mode: 'manual-or-paid',
        reason: 'Free: edit on the Gemini website and attach the photo. Paid: the Gemini image API, off unless the server turns it on.',
      },
    });
  })
);

/** Everything the page needs for one project in one call: voices and reels (progress included) */
router.get(
  '/projects/:id/studio',
  asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!(await CreativeLabProject.exists({ _id: id }))) throw AppError.notFound('Project not found');
    await reelService.markStale(id);
    const [voices, reels] = await Promise.all([voiceService.list(id), reelService.list(id)]);
    sendSuccess(res, { voices, reels });
  })
);

/**
 * What the project's own details offer to the drawn scenes: nearby places with a distance, counters, closing-card details.
 * Read from the project, never from the browser, so another client's details can not appear here.
 */
router.get(
  '/projects/:id/studio/sources',
  asyncHandler(async (req: Request, res: Response) => {
    const project = await CreativeLabProject.findById(req.params.id).lean();
    if (!project) throw AppError.notFound('Project not found');
    const like = project as unknown as { brief?: Record<string, unknown>; places?: Array<{ name?: string; distance?: { value?: number; unit?: string } }> };
    const f = factSet(like);
    const typedIgnored = !!(like.places?.length) && placeOptions(like).some((p) => p.source === 'details');
    sendSuccess(res, {
      places: placeOptions(like),
      placeNames: placeNames(like),
      amenities: f.amenities.slice(0, 8),
      price: String((like.brief as { price?: unknown } | undefined)?.price ?? '').trim() || null,
      typedPlacesIgnored: typedIgnored,
      facts: { counters: f.counters, chips: f.chips, amenities: f.amenities.length },
      endCard: { contact: f.contact || null, rera: f.rera || null, logo: Boolean((project as { brand?: { logoKey?: string } }).brand?.logoKey) },
      name: f.name || project.name,
      where: [f.locality, f.city].filter(Boolean).join(', '),
    });
  })
);

/** Lines in the chosen language built from the project's own facts (templates, no AI, no cost). Empty line = nothing verified to say. */
router.post(
  '/projects/:id/studio/narration-draft',
  validate({ body: z.object({ language: z.enum(['pa', 'hi', 'en']).default('pa'), scenes: z.array(z.object({ kind: z.enum(['media', 'map', 'facts', 'amenities', 'price']), placeIds: z.array(z.string().max(40)).max(6).optional() })).min(1).max(MAX_SCENES) }) }),
  asyncHandler(async (req: Request, res: Response) => {
    const project = await CreativeLabProject.findById(req.params.id).lean();
    if (!project) throw AppError.notFound('Project not found');
    sendSuccess(res, { lines: narrationDraft(project as never, req.body.scenes, req.body.language) });
  })
);

/**
 * A suggested scene order from what the AI already read in this project's files, matched to the narration
 * if one is given, preferring sharp and steady footage. No new AI request; files are only read.
 */
router.post(
  '/projects/:id/studio/auto-plan',
  validate({ body: z.object({ engine: z.enum(['classic', 'animated']).default('classic'), voiceId: z.string().regex(/^[a-f0-9]{24}$/i).optional() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    const project = await CreativeLabProject.findById(req.params.id).lean();
    if (!project) throw AppError.notFound('Project not found');
    const voice = req.body.voiceId ? await CreativeLabVoice.findOne({ _id: req.body.voiceId, projectId: req.params.id }).select('lines').lean() : null;
    if (req.body.voiceId && !voice) throw AppError.notFound('Voice not found');
    const assets = await CreativeLabAsset.find({ projectId: req.params.id }).select('kind key status sha256 knowledge cleaned.status').sort({ createdAt: 1 }).lean();
    const footage = await measureFootage(assets as never, (key) => defaultStorage.ensureLocal(key));
    sendSuccess(res, autoPlan(project as never, assets as never, req.body.engine === 'animated', { footage, lines: voice?.lines.map((l) => l.text) }));
  })
);

/** Cost and limit information shown before a voice is made */
router.post(
  '/projects/:id/studio/voice/estimate',
  validate({ body: z.object({ lines: z.array(lineSchema).min(1).max(MAX_LINES) }) }),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await voiceService.estimate(req.body.lines));
  })
);

router.post(
  '/projects/:id/studio/voice',
  validate({ body: voiceSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await voiceService.create(req.params.id, req.user!.userId, req.body as z.infer<typeof voiceSchema>), 202);
  })
);

router.post(
  '/studio/voices/:voiceId/status',
  validate({ body: voiceStatusSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await voiceService.setStatus(req.params.voiceId, (req.body as z.infer<typeof voiceStatusSchema>).status));
  })
);

router.delete(
  '/studio/voices/:voiceId',
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await voiceService.remove(req.params.voiceId));
  })
);

router.post(
  '/projects/:id/studio/reels',
  validate({ body: reelSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await reelService.create(req.params.id, req.user!.userId, req.body as z.infer<typeof reelSchema>), 202);
  })
);

router.delete(
  '/studio/reels/:reelId',
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await reelService.remove(req.params.reelId));
  })
);

export default router;
