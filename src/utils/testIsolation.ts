/**
 * For test entry points only (tests/setup.ts and scripts/e2eServer.ts). Import it FIRST,
 * before anything that reads the environment.
 *
 * 1. Replaces outside-service credentials from .env or the shell with empty or test values.
 * 2. Refuses network connections that leave this machine.
 * So automated tests cannot spend paid API credits, send email or touch shared data.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';
import dotenv from 'dotenv';

const SERVICE_SETTINGS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'FAL_KEY',
  'REPLICATE_API_TOKEN',
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_VOICE_ID',
  'SARVAM_API_KEY',
  'KLING_API_KEY',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_PASSWORD',
  'ENCRYPTION_KEY',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
];

/** Also catches credentials added to .env later */
const LOOKS_SECRET = /(KEY|SECRET|TOKEN|PASS|PASSWORD)$/;

const envFile = path.resolve(process.cwd(), '.env');
const fromFile = fs.existsSync(envFile) ? Object.keys(dotenv.parse(fs.readFileSync(envFile))) : [];

// Set to empty rather than deleted: dotenv never overwrites a variable that already exists
for (const name of new Set([...SERVICE_SETTINGS, ...fromFile.filter((n) => LOOKS_SECRET.test(n)), ...Object.keys(process.env).filter((n) => LOOKS_SECRET.test(n))])) {
  process.env[name] = '';
}

Object.assign(process.env, {
  MONGODB_URI: 'mongodb://127.0.0.1:27017/realcrm_test_isolated',
  ADMIN_EMAIL: 'admin@realcrm.in',
  ADMIN_PASSWORD: 'AdminPassword123!',
  META_ADAPTER: 'mock',
  META_ADS_ENABLED: 'false',
  META_ADS_WRITES_ENABLED: 'false',
  META_ADS_ACTIVATION_ENABLED: 'false',
  META_ADS_SCHEDULER_ENABLED: 'false',
  META_ADS_ALLOWED_ACCOUNT_IDS: '',
  META_ORGANIC_PUBLISH_ENABLED: 'false',
  META_ORGANIC_ALLOWED_PAGE_IDS: '',
  META_ORGANIC_DAILY_LIMIT: '',
  META_LEADADS_ENABLED: 'false',
  META_LEADADS_CONSENT_CHECKBOX_KEYS: '',
  META_LEADADS_WHATSAPP_CHECKBOX_KEY: '',
  TTS_PROVIDER: 'google',
  ELEVENLABS_ENABLED: 'false',
  IMAGE_TO_IMAGE_PROVIDER: 'auto',
  CREATIVE_LAB_AI_CLEAN: 'false',
});

/** MongoMemoryServer downloads its (free) database program from here on a new machine */
const ALLOWED_HOSTS = new Set(['localhost', '::1', '::', '0.0.0.0', 'fastdl.mongodb.org']);
const isAllowed = (host?: string) => !host || ALLOWED_HOSTS.has(host) || host.startsWith('127.');

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first ? (first.path ? undefined : first.host) : typeof args[1] === 'string' ? args[1] : undefined;
  if (!isAllowed(host)) {
    console.warn(`[network blocked in tests] ${host}`);
    process.nextTick(() => this.destroy(new Error(`Network blocked in tests: ${host}`)));
    return this;
  }
  return realConnect.apply(this, args as any);
} as typeof net.Socket.prototype.connect;
