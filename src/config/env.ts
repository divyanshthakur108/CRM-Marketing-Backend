import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { z } from 'zod';
import { INSECURE_DEFAULTS, assertSecretsSafe, loginSecretFallback } from './secretGuard.js';

// Ensure environment variables are loaded
const candidateEnvPaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), 'backend', '.env'),
  path.resolve(process.cwd(), '..', '.env'),
];
for (const p of candidateEnvPaths) {
  if (fs.existsSync(p)) {
    dotenv.config({ path: p });
    break;
  }
}
dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().default(5000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  CLIENT_URL: z.string().default('http://localhost:5173'),
  CORS_ORIGIN: z.string().optional(),
  // Google sign-in: the OAuth client id the ID token must have been issued for. Unset = Google sign-in is off.
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GEMINI_API_KEY: z.string().optional().default(''),
  // 'none' turns AI off; requests then fail with a clear "not configured" error
  AI_PROVIDER: z.enum(['gemini', 'none']).default('gemini'),
  GEMINI_TEXT_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_IMAGE_MODEL: z.string().default('gemini-3.1-flash-image'),
  // Creative Lab AI photo cleaning (paid): off unless switched on; total spend stops at the cap
  CREATIVE_LAB_AI_CLEAN: z.boolean().default(false),
  CREATIVE_LAB_AI_BUDGET_USD: z.coerce.number().default(5),
  IMAGE_TO_IMAGE_PROVIDER: z.enum(['fal', 'replicate', 'gemini', 'local', 'auto']).default('auto'),
  FAL_KEY: z.string().optional().default(''),
  REPLICATE_API_TOKEN: z.string().optional().default(''),
  CONTROLNET_MODEL: z.string().default('fal-ai/flux/dev/image-to-image'),
  GEMINI_VIDEO_MODEL: z.string().default('veo-2.0-generate-001'),
  AI_DAILY_COST_CAP_USD: z.coerce.number().default(25.0),
  GEMINI_DAILY_LIMIT: z.coerce.number().default(20),
  // Free fallback services for photo analysis when Gemini cannot answer. Off unless switched on.
  AI_FALLBACK_ENABLED: z.boolean().default(false),
  GROQ_API_KEY: z.string().default(''),
  GROQ_VISION_MODEL: z.string().default('qwen/qwen3.8-27b'),
  GROQ_DAILY_LIMIT: z.coerce.number().default(200),
  OPENROUTER_API_KEY: z.string().default(''),
  OPENROUTER_VISION_MODEL: z.string().default('google/gemma-4-31b-it:free'),
  OPENROUTER_DAILY_LIMIT: z.coerce.number().default(45),
  // Property location lookup. Empty = OpenStreetMap (free, no key)
  GOOGLE_MAPS_API_KEY: z.string().default(''),
  // Folder for large temporary video files. Empty = the system temp folder
  RENDER_TEMP_DIR: z.string().optional(),
  // Animated reel style (Remotion). Off unless true. REMOTION_BROWSER = path to Chrome if it is not in the usual place
  CREATIVE_LAB_ANIMATED: z.boolean().default(false),
  REMOTION_BROWSER: z.string().optional(),
  AI_MAX_VIDEO_SECONDS_PER_REEL: z.coerce.number().default(25),
  REEL_MUSIC_PATH: z.string().optional(),
  FFMPEG_PATH: z.string().optional(),
  // Text-to-speech: one fixed ElevenLabs voice for every voiceover keeps the narrator consistent
  TTS_PROVIDER: z.enum(['elevenlabs', 'google', 'sarvam']).default('google'),
  // Sarvam text-to-speech (Hindi / English / Punjabi). The key is optional: without it Sarvam is never used.
  SARVAM_API_KEY: z.string().optional().default(''),
  SARVAM_TTS_MODEL: z.string().default('bulbul:v3'),
  SARVAM_TTS_SPEAKER: z.string().default('shubh'),
  // Rupees per 10,000 characters, for the cost estimate shown before a paid call (bulbul:v3 = 30, bulbul:v4-flash = 20).
  SARVAM_TTS_PRICE_PER_10K_INR: z.coerce.number().default(30),
  ELEVENLABS_ENABLED: z.string().optional().default('false'),
  ELEVENLABS_API_KEY: z.string().optional().default(''),
  ELEVENLABS_VOICE_ID: z.string().optional().default(''),
  ELEVENLABS_MODEL_ID: z.string().default('eleven_multilingual_v2'),
  GENERATION_LEAD_DAYS: z.coerce.number().default(7),
  META_ADAPTER: z.enum(['mock', 'meta']).default('mock'),
  ENCRYPTION_KEY: z.string().default(INSECURE_DEFAULTS.ENCRYPTION_KEY),
  JWT_SECRET: z.string().default(INSECURE_DEFAULTS.JWT_SECRET),
  JWT_REFRESH_SECRET: z.string().default(INSECURE_DEFAULTS.JWT_REFRESH_SECRET),
  JWT_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
  ADMIN_EMAIL: z.string().email().default('admin@realcrm.in'),
  ADMIN_PASSWORD: z.string().min(8).default(INSECURE_DEFAULTS.ADMIN_PASSWORD),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().default('RealCRM Platform <no-reply@realcrm.in>'),
  MEDIA_MAX_IMAGE_MB: z.coerce.number().default(10),
  MEDIA_MAX_VIDEO_MB: z.coerce.number().default(200),
  /** Creative Lab clip library: biggest original video accepted through the chunked upload, and longest it may run */
  SOURCE_VIDEO_MAX_MB: z.coerce.number().default(1024),
  SOURCE_VIDEO_MAX_MINUTES: z.coerce.number().default(20),
  MEDIA_MAX_PDF_MB: z.coerce.number().default(20),
  MEDIA_MAX_FILES_PER_PROJECT: z.coerce.number().default(100),
  MEDIA_UPLOAD_RATE_LIMIT: z.coerce.number().default(120),
  CLOUDINARY_CLOUD_NAME: z.string().default(''),
  CLOUDINARY_API_KEY: z.string().default(''),
  CLOUDINARY_API_SECRET: z.string().default(''),
  CLOUDINARY_FOLDER: z.string().default('realcrm'),
  CLOUDFLARE_ACCOUNT_ID: z.string().default(''),
  CLOUDFLARE_API_TOKEN: z.string().default(''),
  CLOUDFLARE_IMAGE_MODEL: z.string().default('@cf/black-forest-labs/flux-1-schnell'),
});

const parseEnv = () => {
  const accessFallback = loginSecretFallback('JWT_SECRET', process.env.NODE_ENV);
  const refreshFallback = loginSecretFallback('JWT_REFRESH_SECRET', process.env.NODE_ENV);
  const result = envSchema.safeParse({
    PORT: process.env.PORT,
    NODE_ENV: process.env.NODE_ENV,
    LOG_LEVEL: process.env.LOG_LEVEL,
    MONGODB_URI: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/real_estate_ai_crm',
    CLIENT_URL: process.env.CLIENT_URL || process.env.CORS_ORIGIN || 'http://localhost:5173',
    CORS_ORIGIN: process.env.CORS_ORIGIN,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || '',
    GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
    AI_FALLBACK_ENABLED: /^(1|true|on)$/i.test(process.env.AI_FALLBACK_ENABLED || ''),
    GROQ_API_KEY: process.env.GROQ_API_KEY || '',
    GROQ_VISION_MODEL: process.env.GROQ_VISION_MODEL || undefined,
    GROQ_DAILY_LIMIT: process.env.GROQ_DAILY_LIMIT || undefined,
    GEMINI_DAILY_LIMIT: process.env.GEMINI_DAILY_LIMIT || undefined,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || '',
    OPENROUTER_VISION_MODEL: process.env.OPENROUTER_VISION_MODEL || undefined,
    OPENROUTER_DAILY_LIMIT: process.env.OPENROUTER_DAILY_LIMIT || undefined,
    GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY || '',
    RENDER_TEMP_DIR: process.env.RENDER_TEMP_DIR,
    CREATIVE_LAB_ANIMATED: process.env.CREATIVE_LAB_ANIMATED === 'true',
    REMOTION_BROWSER: process.env.REMOTION_BROWSER,
    // Legacy value 'mock' is treated as 'none': there is no fake AI mode any more
    AI_PROVIDER: process.env.AI_PROVIDER === 'mock' ? 'none' : ((process.env.AI_PROVIDER as 'gemini' | 'none') || 'gemini'),
    GEMINI_TEXT_MODEL: process.env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash-lite',
    GEMINI_IMAGE_MODEL: process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image',
    CREATIVE_LAB_AI_CLEAN: /^(1|true|on)$/i.test(process.env.CREATIVE_LAB_AI_CLEAN || ''),
    CREATIVE_LAB_AI_BUDGET_USD: process.env.CREATIVE_LAB_AI_BUDGET_USD ? parseFloat(process.env.CREATIVE_LAB_AI_BUDGET_USD) : 5,
    IMAGE_TO_IMAGE_PROVIDER: (process.env.IMAGE_TO_IMAGE_PROVIDER as 'fal' | 'replicate' | 'gemini' | 'local' | 'auto') || 'auto',
    FAL_KEY: process.env.FAL_KEY || '',
    REPLICATE_API_TOKEN: process.env.REPLICATE_API_TOKEN || '',
    CONTROLNET_MODEL: process.env.CONTROLNET_MODEL || 'fal-ai/flux/dev/image-to-image',
    GEMINI_VIDEO_MODEL: process.env.GEMINI_VIDEO_MODEL || 'veo-2.0-generate-001',
    AI_DAILY_COST_CAP_USD: process.env.AI_DAILY_COST_CAP_USD ? parseFloat(process.env.AI_DAILY_COST_CAP_USD) : 25.0,
    AI_MAX_VIDEO_SECONDS_PER_REEL: process.env.AI_MAX_VIDEO_SECONDS_PER_REEL ? parseInt(process.env.AI_MAX_VIDEO_SECONDS_PER_REEL, 10) : 25,
    REEL_MUSIC_PATH: process.env.REEL_MUSIC_PATH,
    FFMPEG_PATH: process.env.FFMPEG_PATH,
    TTS_PROVIDER: (process.env.TTS_PROVIDER as 'elevenlabs' | 'google' | 'sarvam') || 'google',
    SARVAM_API_KEY: process.env.SARVAM_API_KEY || '',
    SARVAM_TTS_MODEL: process.env.SARVAM_TTS_MODEL || 'bulbul:v3',
    SARVAM_TTS_SPEAKER: process.env.SARVAM_TTS_SPEAKER || 'shubh',
    SARVAM_TTS_PRICE_PER_10K_INR: process.env.SARVAM_TTS_PRICE_PER_10K_INR ? parseFloat(process.env.SARVAM_TTS_PRICE_PER_10K_INR) : 30,
    ELEVENLABS_ENABLED: process.env.ELEVENLABS_ENABLED || 'false',
    ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY || '',
    ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID || '',
    ELEVENLABS_MODEL_ID: process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2',
    GENERATION_LEAD_DAYS: process.env.GENERATION_LEAD_DAYS ? parseInt(process.env.GENERATION_LEAD_DAYS, 10) : 7,
    META_ADAPTER: (process.env.META_ADAPTER as 'mock' | 'meta') || 'mock',
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY || INSECURE_DEFAULTS.ENCRYPTION_KEY,
    JWT_SECRET: process.env.JWT_SECRET || accessFallback.value,
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || refreshFallback.value,
    JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '15m',
    JWT_REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
    ADMIN_EMAIL: process.env.ADMIN_EMAIL || 'admin@realcrm.in',
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || INSECURE_DEFAULTS.ADMIN_PASSWORD,
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS || process.env.SMTP_PASSWORD,
    SMTP_FROM: process.env.SMTP_FROM || 'RealCRM Platform <no-reply@realcrm.in>',
    MEDIA_MAX_IMAGE_MB: process.env.MEDIA_MAX_IMAGE_MB ? parseInt(process.env.MEDIA_MAX_IMAGE_MB, 10) : 10,
    MEDIA_MAX_VIDEO_MB: process.env.MEDIA_MAX_VIDEO_MB ? parseInt(process.env.MEDIA_MAX_VIDEO_MB, 10) : 200,
    SOURCE_VIDEO_MAX_MB: process.env.SOURCE_VIDEO_MAX_MB ? parseInt(process.env.SOURCE_VIDEO_MAX_MB, 10) : 1024,
    SOURCE_VIDEO_MAX_MINUTES: process.env.SOURCE_VIDEO_MAX_MINUTES ? parseInt(process.env.SOURCE_VIDEO_MAX_MINUTES, 10) : 20,
    MEDIA_MAX_PDF_MB: process.env.MEDIA_MAX_PDF_MB ? parseInt(process.env.MEDIA_MAX_PDF_MB, 10) : 20,
    MEDIA_MAX_FILES_PER_PROJECT: process.env.MEDIA_MAX_FILES_PER_PROJECT ? parseInt(process.env.MEDIA_MAX_FILES_PER_PROJECT, 10) : 100,
    MEDIA_UPLOAD_RATE_LIMIT: process.env.MEDIA_UPLOAD_RATE_LIMIT ? parseInt(process.env.MEDIA_UPLOAD_RATE_LIMIT, 10) : 120,
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME || '',
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY || '',
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET || '',
    CLOUDINARY_FOLDER: process.env.CLOUDINARY_FOLDER || 'realcrm',
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID || '',
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN || '',
    CLOUDFLARE_IMAGE_MODEL: process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell',
  });

  if (!result.success) {
    console.error('❌ Invalid or missing environment configuration:');
    result.error.issues.forEach((issue) => {
      console.error(` - ${issue.path.join('.')}: ${issue.message}`);
    });
    process.exit(1);
  }

  const insecure = assertSecretsSafe(result.data.NODE_ENV, {
    JWT_SECRET: result.data.JWT_SECRET,
    JWT_REFRESH_SECRET: result.data.JWT_REFRESH_SECRET,
    ENCRYPTION_KEY: result.data.ENCRYPTION_KEY,
    ADMIN_PASSWORD: result.data.ADMIN_PASSWORD,
  });
  if (insecure.length > 0 && result.data.NODE_ENV === 'development') {
    console.warn(`⚠️  Insecure secrets in use (development only): ${insecure.join('; ')}. Production will refuse to start with these.`);
  }

  if (result.data.NODE_ENV === 'development' && ((!process.env.JWT_SECRET && accessFallback.random) || (!process.env.JWT_REFRESH_SECRET && refreshFallback.random))) {
    console.warn('⚠️  JWT_SECRET or JWT_REFRESH_SECRET is not set: using a random one for this run, so everyone is signed out when the server restarts. Set both in .env (for example: openssl rand -hex 48).');
  }

  return result.data;
};

export const maskSecret = (secret?: string | null): string => {
  if (!secret) return '[NOT CONFIGURED]';
  if (secret.length <= 8) return '****';
  return `${secret.substring(0, 4)}...${secret.substring(secret.length - 4)}`;
};

export const env = parseEnv();
export type Env = z.infer<typeof envSchema>;
