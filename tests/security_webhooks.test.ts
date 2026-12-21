import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { Organization, Lead, MetaConnection, Conversation } from '../src/models/index.js';
import { encryptToken } from '../src/utils/crypto.js';
import { metaWebhookService, parseGraphLead } from '../src/modules/webhooks/metaWebhookService.js';
import { whatsAppService } from '../src/modules/whatsapp/whatsAppService.js';

const SECRET = 'test-app-secret';
const sign = (raw: string) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
const graphPayload = (pageId: string, leadgenId: string, lead_data?: object) => ({
  object: 'page',
  entry: [{ id: pageId, changes: [{ field: 'leadgen', value: { leadgen_id: leadgenId, page_id: pageId, ...(lead_data ? { lead_data } : {}) } }] }],
});

describe('Meta / WhatsApp webhooks', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let orgA: mongoose.Types.ObjectId;
  let orgB: mongoose.Types.ObjectId;
  const saved = { secret: process.env.META_APP_SECRET, vt: process.env.META_WEBHOOK_VERIFY_TOKEN, wvt: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN, env: process.env.NODE_ENV };

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
    // Lead Ads is off by default; these tests exercise the lead webhook itself
    process.env.META_LEADADS_ENABLED = 'true';
    // org A is created first on purpose: the old code sent every unmatched lead to "the first organization"
    orgA = (await Organization.create({ name: 'A', slug: 'a', status: 'ACTIVE' }))._id as mongoose.Types.ObjectId;
    orgB = (await Organization.create({ name: 'B', slug: 'b', status: 'ACTIVE' }))._id as mongoose.Types.ObjectId;
    await MetaConnection.create({ organizationId: orgB, facebookPage: { pageId: 'PAGE_B', pageName: 'B page', connected: true, accessToken: encryptToken('page-token-b') } });
  });
  afterAll(async () => {
    process.env.META_LEADADS_ENABLED = 'false';
    await mongoose.disconnect();
    await mongo.stop();
  });
  afterEach(async () => {
    process.env.META_APP_SECRET = saved.secret;
    process.env.META_WEBHOOK_VERIFY_TOKEN = saved.vt;
    process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = saved.wvt;
    process.env.NODE_ENV = saved.env;
    await Lead.deleteMany({});
    await Conversation.deleteMany({});
  });

  describe('handshake tokens', () => {
    it('has no built-in default: with no token configured, even the old public default is refused', async () => {
      delete process.env.META_WEBHOOK_VERIFY_TOKEN;
      delete process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
      for (const path of ['/webhooks/meta-leads', '/webhooks/whatsapp']) {
        const res = await request(app).get(path).query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'realcrm_webhook_verify_token_2026', 'hub.challenge': 'abc' });
        expect(res.status).toBe(403);
      }
    });
    it('answers the challenge only for the configured token', async () => {
      process.env.META_WEBHOOK_VERIFY_TOKEN = 'configured-token-1';
      const ok = await request(app).get('/webhooks/meta-leads').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'configured-token-1', 'hub.challenge': 'abc123' });
      expect(ok.status).toBe(200);
      expect(ok.text).toBe('abc123');
      const bad = await request(app).get('/webhooks/meta-leads').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'configured-token-2', 'hub.challenge': 'abc123' });
      expect(bad.status).toBe(403);
    });
  });

  describe('signature is checked on the exact bytes received', () => {
    it('accepts a correctly signed body even when its JSON is formatted differently from JSON.stringify', async () => {
      process.env.META_APP_SECRET = SECRET;
      // extra spaces and a line break: JSON.stringify(parsed) would NOT reproduce these bytes
      const raw = `{ "object": "page",\n  "entry": [ { "id": "PAGE_B", "changes": [ { "field": "leadgen", "value": { "leadgen_id": "L1", "page_id": "PAGE_B", "lead_data": { "name": "Asha", "phone": "+91 90000 00001" } } } ] } ] }`;
      expect(raw).not.toBe(JSON.stringify(JSON.parse(raw)));
      const res = await request(app).post('/webhooks/meta-leads').set('Content-Type', 'application/json').set('x-hub-signature-256', sign(raw)).send(raw);
      expect(res.status).toBe(200);
      expect((await Lead.findOne({ metaLeadId: 'L1' }))?.organizationId.toString()).toBe(orgB.toString());
    });
    it('rejects a wrong signature, and a signature made over re-serialised JSON instead of the real bytes', async () => {
      process.env.META_APP_SECRET = SECRET;
      const raw = `{ "leadgen_id": "L2", "name": "X", "phone": "+91 90000 00002" }`;
      const wrong = await request(app).post('/webhooks/meta-leads').set('Content-Type', 'application/json').set('x-hub-signature-256', 'sha256=' + '0'.repeat(64)).send(raw);
      expect(wrong.status).toBe(403);
      const reserialised = await request(app).post('/webhooks/meta-leads').set('Content-Type', 'application/json').set('x-hub-signature-256', sign(JSON.stringify(JSON.parse(raw)))).send(raw);
      expect(reserialised.status).toBe(403);
      expect(await Lead.countDocuments()).toBe(0);
    });
    it('rejects a signed delivery when no app secret is configured', async () => {
      delete process.env.META_APP_SECRET;
      const raw = `{ "leadgen_id": "L3", "name": "X", "phone": "+91 90000 00003" }`;
      const res = await request(app).post('/webhooks/meta-leads').set('Content-Type', 'application/json').set('x-hub-signature-256', sign(raw)).send(raw);
      expect(res.status).toBe(403);
    });
  });

  describe('which organization gets the lead', () => {
    it('routes by the connected Facebook page (organization B), not to the first organization (A)', async () => {
      const res = await request(app).post('/webhooks/meta-leads').send(graphPayload('PAGE_B', 'L10', { name: 'Ravi', phone: '+91 91111 00010' }));
      expect(res.status).toBe(200);
      const lead = await Lead.findOne({ metaLeadId: 'L10' });
      expect(lead?.organizationId.toString()).toBe(orgB.toString());
      expect(await Lead.countDocuments({ organizationId: orgA })).toBe(0);
    });
    it('a page nobody has connected stores nothing (it does not fall back to the first organization)', async () => {
      const res = await request(app).post('/webhooks/meta-leads').send(graphPayload('PAGE_UNKNOWN', 'L11', { name: 'Ghost', phone: '+91 91111 00011' }));
      expect(res.status).toBe(200);
      expect(res.body.data.success).toBe(false);
      expect(await Lead.countDocuments()).toBe(0);
    });
    it('in production the body cannot choose the organization', async () => {
      process.env.NODE_ENV = 'production';
      const result = await metaWebhookService.processLeadWebhook({ organizationId: orgA.toString(), leadgen_id: 'L12', name: 'Sneaky', phone: '+91 91111 00012' });
      expect(result.success).toBe(false);
      expect(await Lead.countDocuments()).toBe(0);
    });
    it('a disconnected page no longer receives leads', async () => {
      await MetaConnection.updateOne({ organizationId: orgB }, { $set: { 'facebookPage.connected': false } });
      const r = await metaWebhookService.processLeadWebhook(graphPayload('PAGE_B', 'L13', { name: 'Late', phone: '+91 91111 00013' }));
      await MetaConnection.updateOne({ organizationId: orgB }, { $set: { 'facebookPage.connected': true } });
      expect(r.success).toBe(false);
    });
  });

  describe('contact details are never invented', () => {
    it('a lead with neither phone nor email is rejected (no placeholder number)', async () => {
      await expect(metaWebhookService.processLeadWebhook(graphPayload('PAGE_B', 'L20', { name: 'No contact' }))).rejects.toMatchObject({ statusCode: 400 });
      expect(await Lead.countDocuments()).toBe(0);
    });
    it('reads the real contact details from Meta when the webhook carries only the lead id', async () => {
      let url = '';
      let auth = '';
      const fetchImpl = async (u: string, init?: { headers?: Record<string, string> }) => {
        url = u;
        auth = init?.headers?.Authorization ?? '';
        return { ok: true, json: async () => ({ field_data: [{ name: 'full_name', values: ['Meera Rao'] }, { name: 'phone_number', values: ['+919822200001'] }, { name: 'email', values: ['Meera@Example.com'] }] }) };
      };
      const r = await metaWebhookService.processLeadWebhook(graphPayload('PAGE_B', 'L21'), { fetchImpl });
      expect(r.success).toBe(true);
      expect(url).toContain('/L21?');
      // the page token travels in the Authorization header, never in the address
      expect(url).not.toContain('page-token-b');
      expect(url).not.toContain('access_token');
      expect(auth).toBe('Bearer page-token-b');
      const lead = await Lead.findOne({ metaLeadId: 'L21' });
      expect(lead).toMatchObject({ name: 'Meera Rao', phone: '+919822200001', email: 'meera@example.com' });
    });
    it('when Meta cannot be read, the delivery fails with 502 so Meta retries, and nothing is stored', async () => {
      await expect(metaWebhookService.processLeadWebhook(graphPayload('PAGE_B', 'L22'), { fetchImpl: async () => ({ ok: false, json: async () => ({}) }) })).rejects.toMatchObject({ statusCode: 502, code: 'LEAD_FETCH_FAILED' });
      expect(await Lead.countDocuments()).toBe(0);
    });
    it('parseGraphLead maps answers and leaves missing ones empty', () => {
      expect(parseGraphLead([{ name: 'first_name', values: ['A'] }, { name: 'last_name', values: ['B'] }, { name: 'mobile', values: ['123'] }])).toEqual({ name: 'A B', phone: '123', email: '', projectName: '' });
      expect(parseGraphLead(undefined)).toEqual({ name: '', phone: '', email: '', projectName: '' });
    });
  });

  describe('WhatsApp: no guessing between organizations', () => {
    const PHONE = '+91 98000 55555';
    it('refuses a message from a phone that two organizations know, and stores nothing', async () => {
      await Lead.create({ organizationId: orgA, dedupeKey: 'phone:+919800055555', name: 'Shared', phone: PHONE });
      await Lead.create({ organizationId: orgB, dedupeKey: 'phone:+919800055555', name: 'Shared', phone: PHONE });
      await expect(whatsAppService.processInboundWebhook({ phone: PHONE, text: 'hello' })).rejects.toMatchObject({ code: 'ORG_NOT_RESOLVED' });
      expect(await Conversation.countDocuments()).toBe(0);
    });
    it('routes a message from a phone that exactly one organization knows', async () => {
      await Lead.create({ organizationId: orgB, dedupeKey: 'phone:+919800055555', name: 'Only B', phone: PHONE });
      const r = await whatsAppService.processInboundWebhook({ phone: PHONE, text: 'hello' });
      expect((await Conversation.findById(r.conversationId))?.organizationId.toString()).toBe(orgB.toString());
    });
    it('in production the body cannot choose the organization', async () => {
      process.env.NODE_ENV = 'production';
      await expect(whatsAppService.processInboundWebhook({ phone: PHONE, text: 'hello', organizationId: orgA.toString() })).rejects.toMatchObject({ code: 'ORG_NOT_RESOLVED' });
    });
  });
});
