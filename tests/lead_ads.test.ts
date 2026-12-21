/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Lead Ads: the webhook, consent read from the form, batches, duplicates, no tokens in addresses or logs,
 * and the owner-only Page subscription. fetch is replaced in every test, so nothing leaves this computer.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { Organization, User, Membership, Lead, MetaConnection, AuditLog } from '../src/models/index.js';
import { encryptToken } from '../src/utils/crypto.js';
import { whatsAppService } from '../src/modules/whatsapp/whatsAppService.js';
import { parseConsent } from '../src/modules/webhooks/metaWebhookService.js';

const SECRET = 'test-app-secret';
const PAGE_TOKEN = 'EAAB_PAGE_TOKEN_B_MUST_NEVER_LEAK_0123456789';
const sign = (raw: string) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');

type Change = { field: string; value: Record<string, unknown> };
const leadChange = (leadgenId: string, extra: Record<string, unknown> = {}): Change => ({ field: 'leadgen', value: { leadgen_id: leadgenId, page_id: 'PAGE_B', ...extra } });
const delivery = (...entries: Array<{ id?: string; changes: Change[] }>) => ({ object: 'page', entry: entries.map((e) => ({ id: e.id ?? 'PAGE_B', ...e })) });
const tick = (key: string, on = true) => ({ checkbox_key: key, is_checked: on ? '1' : '' });

describe('Lead Ads', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgB: Types.ObjectId;
  let ownerToken = '';
  let managerToken = '';
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['META_LEADADS_ENABLED', 'META_LEADADS_CONSENT_CHECKBOX_KEYS', 'META_LEADADS_WHATSAPP_CHECKBOX_KEY', 'META_APP_SECRET', 'META_APP_ID', 'META_GRAPH_VERSION', 'META_WEBHOOK_VERIFY_TOKEN'];
  const before = { adapter: env.META_ADAPTER };

  /** What "Facebook" answers for each lead id; anything not listed answers 404 */
  let facebookLeads: Record<string, any>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let logSpies: Array<ReturnType<typeof vi.spyOn>>;

  const stubFetch = (impl?: (url: string, init?: any) => any) => {
    fetchMock = vi.fn(async (url: string, init?: any) => {
      if (impl) return impl(url, init);
      const id = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
      const body = facebookLeads[id];
      return body
        ? ({ ok: true, status: 200, json: async () => body } as Response)
        : ({ ok: false, status: 404, json: async () => ({ error: { code: 100, message: 'Unsupported get request' } }) } as Response);
    });
    vi.stubGlobal('fetch', fetchMock);
  };
  const fieldData = (name: string, phone: string, email = '') => [
    { name: 'full_name', values: [name] },
    { name: 'phone_number', values: [phone] },
    ...(email ? [{ name: 'email', values: [email] }] : []),
  ];
  const post = (body: object, signed = true) => {
    const raw = JSON.stringify(body);
    const r = request(app).post('/webhooks/meta-leads').set('Content-Type', 'application/json');
    return (signed ? r.set('x-hub-signature-256', sign(raw)) : r).send(raw);
  };
  const logged = () => JSON.stringify(logSpies.flatMap((s) => s.mock.calls));
  const owner = () => ({ Authorization: `Bearer ${ownerToken}`, 'X-Organization-Id': String(orgB) });
  const manager = () => ({ Authorization: `Bearer ${managerToken}`, 'X-Organization-Id': String(orgB) });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    orgB = (await Organization.create({ name: 'B', slug: 'b', status: 'ACTIVE' }))._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgB, facebookPage: { pageId: 'PAGE_B', pageName: 'B page', connected: true, accessToken: encryptToken(PAGE_TOKEN) } });
    const hash = await bcrypt.hash('Password123!', 10);
    for (const [who, role] of [['owner', 'org_owner'], ['manager', 'marketing_manager']] as const) {
      const u = await User.create({ email: `${who}@leadads.test`, passwordHash: hash, fullName: who, isEmailVerified: true });
      await Membership.create({ organizationId: orgB, userId: u._id, role, status: 'ACTIVE', isDefault: true });
    }
    const login = async (who: string) => (await request(app).post('/api/v1/auth/login').send({ email: `${who}@leadads.test`, password: 'Password123!' })).body.data.accessToken as string;
    ownerToken = await login('owner');
    managerToken = await login('manager');
    for (const k of KEYS) saved[k] = process.env[k];
  });
  afterAll(async () => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await Lead.deleteMany({});
    await AuditLog.deleteMany({});
    facebookLeads = {};
    process.env.META_APP_SECRET = SECRET;
    process.env.META_LEADADS_ENABLED = 'true';
    delete process.env.META_LEADADS_CONSENT_CHECKBOX_KEYS;
    delete process.env.META_LEADADS_WHATSAPP_CHECKBOX_KEY;
    delete process.env.META_GRAPH_VERSION;
    stubFetch();
    logSpies = (['info', 'warn', 'error', 'debug'] as const).map((l) => vi.spyOn(logger as any, l));
  });
  afterEach(() => {
    env.META_ADAPTER = before.adapter;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('switch OFF (the default)', () => {
    beforeEach(() => {
      process.env.META_LEADADS_ENABLED = 'false';
    });

    it('acknowledges a correctly signed delivery with 200, reads nothing, stores nothing, and logs that lead ads are disabled', async () => {
      facebookLeads.L1 = { field_data: fieldData('Asha', '+919800000001') };
      const res = await post(delivery({ changes: [leadChange('L1')] }));
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ success: false, disabled: true });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await Lead.countDocuments()).toBe(0);
      expect(logged()).toContain('lead ads are disabled');
      expect(logged()).not.toContain(PAGE_TOKEN);
      expect(logged()).not.toContain(SECRET);
    });

    it('still refuses a wrong or missing signature', async () => {
      const raw = JSON.stringify(delivery({ changes: [leadChange('L1')] }));
      const wrong = await request(app).post('/webhooks/meta-leads').set('Content-Type', 'application/json').set('x-hub-signature-256', 'sha256=' + '0'.repeat(64)).send(raw);
      expect(wrong.status).toBe(403);
      process.env.META_APP_SECRET = '';
      const noSecret = await post(delivery({ changes: [leadChange('L1')] }));
      expect(noSecret.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('the verify handshake still works', async () => {
      process.env.META_WEBHOOK_VERIFY_TOKEN = 'handshake-token-xyz';
      const ok = await request(app).get('/webhooks/meta-leads').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'handshake-token-xyz', 'hub.challenge': 'c123' });
      expect(ok.status).toBe(200);
      expect(ok.text).toBe('c123');
    });
  });

  describe('safety fixes (work with the switch on)', () => {
    it('processes every entry and every leadgen change in one delivery', async () => {
      facebookLeads.L1 = { field_data: fieldData('One', '+919800000001') };
      facebookLeads.L2 = { field_data: fieldData('Two', '+919800000002') };
      facebookLeads.L3 = { field_data: fieldData('Three', '+919800000003') };
      const res = await post(
        delivery(
          { changes: [leadChange('L1'), { field: 'feed', value: { item: 'post' } }, leadChange('L2')] },
          { changes: [leadChange('L3')] }
        )
      );
      expect(res.status).toBe(200);
      expect((await Lead.find({}).sort({ metaLeadId: 1 })).map((l) => l.metaLeadId)).toEqual(['L1', 'L2', 'L3']);
      expect(res.body.data.results).toHaveLength(3);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('reads the Graph version from META_GRAPH_VERSION (default v27.0) and sends the token only in a header', async () => {
      facebookLeads.L1 = { field_data: fieldData('One', '+919800000001') };
      await post(delivery({ changes: [leadChange('L1')] }));
      let [url, init] = fetchMock.mock.calls[0] as [string, any];
      expect(url.startsWith('https://graph.facebook.com/v27.0/L1?')).toBe(true);

      process.env.META_GRAPH_VERSION = 'v31.0';
      facebookLeads.L2 = { field_data: fieldData('Two', '+919800000002') };
      await post(delivery({ changes: [leadChange('L2')] }));
      [url, init] = fetchMock.mock.calls[1] as [string, any];
      expect(url.startsWith('https://graph.facebook.com/v31.0/L2?')).toBe(true);

      expect(init.headers.Authorization).toBe(`Bearer ${PAGE_TOKEN}`);
      expect(url).not.toContain(PAGE_TOKEN);
      expect(url).not.toContain('access_token');
      expect(url).toContain('custom_disclaimer_responses'); // consent answers are not in field_data, so they are asked for
      expect(url).toContain('appsecret_proof='); // a derived proof, not the token
    });

    it('keeps the campaign, ad and form ids Facebook reports', async () => {
      facebookLeads.L1 = { field_data: fieldData('One', '+919800000001'), campaign_id: 'C9', ad_id: 'A9', form_id: 'F9' };
      await post(delivery({ changes: [leadChange('L1')] }));
      expect(await Lead.findOne({ metaLeadId: 'L1' })).toMatchObject({ metaCampaignId: 'C9', metaAdId: 'A9', metaFormId: 'F9', metaPageId: 'PAGE_B' });
    });

    it('a Facebook read failure for one lead: the rest are stored, Facebook is told to retry, and the retry creates no duplicates', async () => {
      facebookLeads.L10 = { field_data: fieldData('Ten', '+919800000010') };
      const body = delivery({ changes: [leadChange('L10'), leadChange('L11')] });
      const first = await post(body);
      expect(first.status).toBe(502);
      expect(first.body.error.code).toBe('LEAD_FETCH_FAILED');
      expect(await Lead.countDocuments()).toBe(1);

      facebookLeads.L11 = { field_data: fieldData('Eleven', '+919800000011') };
      const retry = await post(body);
      expect(retry.status).toBe(200);
      expect((await Lead.find({}).sort({ metaLeadId: 1 })).map((l) => l.metaLeadId)).toEqual(['L10', 'L11']);
    });

    it('a lead with no phone or email does not block the good leads next to it', async () => {
      facebookLeads.L20 = { field_data: [{ name: 'full_name', values: ['No contact'] }] };
      facebookLeads.L21 = { field_data: fieldData('Good', '+919800000021') };
      const res = await post(delivery({ changes: [leadChange('L20'), leadChange('L21')] }));
      expect(res.status).toBe(200);
      expect((await Lead.find({})).map((l) => l.metaLeadId)).toEqual(['L21']);
    });
  });

  describe('consent comes from the form, and defaults to NOT consented', () => {
    const consentOf = async (leadgenId: string, responses?: unknown) => {
      facebookLeads[leadgenId] = { field_data: fieldData(`P ${leadgenId}`, `+9198${leadgenId.replace(/\D/g, '').padStart(8, '0')}`), ...(responses === undefined ? {} : { custom_disclaimer_responses: responses }) };
      const res = await post(delivery({ changes: [leadChange(leadgenId)] }));
      expect(res.status).toBe(200);
      return (await Lead.findOne({ metaLeadId: leadgenId }))!;
    };

    it('a ticked consent checkbox means consented, with a timestamp', async () => {
      const lead = await consentOf('L101', [tick('agree_contact')]);
      expect(lead.consentGiven).toBe(true);
      expect(lead.consentTimestamp).toBeInstanceOf(Date);
      expect(lead.consentSource).toBe('META_LEADGEN_FORM');
    });

    it('no checkbox answers at all means NOT consented, and no consent timestamp is invented', async () => {
      const lead = await consentOf('L102');
      expect(lead.consentGiven).toBe(false);
      expect(lead.consentTimestamp).toBeFalsy();
      expect(lead.whatsappOptIn).toBe(false);
    });

    it('an empty list, or only un-ticked boxes, means NOT consented', async () => {
      expect((await consentOf('L103', [])).consentGiven).toBe(false);
      expect((await consentOf('L104', [tick('agree_contact', false)])).consentGiven).toBe(false);
    });

    it('with META_LEADADS_CONSENT_CHECKBOX_KEYS set, only those boxes count', async () => {
      process.env.META_LEADADS_CONSENT_CHECKBOX_KEYS = 'agree_contact';
      expect((await consentOf('L105', [tick('newsletter')])).consentGiven).toBe(false);
      expect((await consentOf('L106', [tick('newsletter'), tick('agree_contact')])).consentGiven).toBe(true);
    });

    it('WhatsApp opt-in is separate: agreeing to be contacted never implies it', async () => {
      process.env.META_LEADADS_WHATSAPP_CHECKBOX_KEY = 'wa_optin';
      const contactOnly = await consentOf('L107', [tick('agree_contact'), tick('wa_optin', false)]);
      expect(contactOnly).toMatchObject({ consentGiven: true, whatsappOptIn: false });
      const both = await consentOf('L108', [tick('agree_contact'), tick('wa_optin')]);
      expect(both).toMatchObject({ consentGiven: true, whatsappOptIn: true });
      const waOnly = await consentOf('L109', [tick('wa_optin')]);
      expect(waOnly.consentGiven).toBe(false);
    });

    it('with no WhatsApp checkbox configured, WhatsApp opt-in is never assumed', async () => {
      expect((await consentOf('L110', [tick('agree_contact'), tick('wa_optin')])).whatsappOptIn).toBe(false);
    });

    it('parseConsent copes with junk', () => {
      expect(parseConsent(undefined)).toEqual({ given: false, whatsappOptIn: false });
      expect(parseConsent('nope')).toEqual({ given: false, whatsappOptIn: false });
      expect(parseConsent([null, {}, { checkbox_key: 5, is_checked: '1' }])).toEqual({ given: false, whatsappOptIn: false });
    });

    it('WhatsApp promotions need the separate opt-in for a lead from a Facebook form', async () => {
      process.env.META_LEADADS_WHATSAPP_CHECKBOX_KEY = 'wa_optin';
      const noConsent = await consentOf('L111');
      const contactOnly = await consentOf('L112', [tick('agree_contact')]);
      const withWa = await consentOf('L113', [tick('agree_contact'), tick('wa_optin')]);
      const promo = (lead: any) => whatsAppService.startConversation(orgB, { contactPhone: lead.phone, contactName: lead.name, initialMessage: 'Hello', isPromotional: true, leadId: String(lead._id) });

      await expect(promo(noConsent)).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
      await expect(promo(contactOnly)).rejects.toMatchObject({ code: 'WHATSAPP_OPT_IN_REQUIRED' });
      await expect(promo(withWa)).resolves.toBeTruthy();

      // other lead sources keep working as before
      const manual = await Lead.create({ organizationId: orgB, dedupeKey: 'phone:+919811111111', name: 'Walk-in', phone: '+919811111111', source: 'MANUAL', consentGiven: true });
      await expect(promo(manual)).resolves.toBeTruthy();
    });
  });

  describe('duplicates', () => {
    it('the same delivery sent twice creates one lead', async () => {
      facebookLeads.L1 = { field_data: fieldData('One', '+919800000001') };
      const body = delivery({ changes: [leadChange('L1')] });
      const a = await post(body);
      const b = await post(body);
      expect(a.body.data.deduplicated).toBe(false);
      expect(b.body.data.deduplicated).toBe(true);
      expect(await Lead.countDocuments()).toBe(1);
    });

    it('the same person on a new submission stays one lead, and the new form can add consent but never remove it', async () => {
      facebookLeads.L1 = { field_data: fieldData('One', '+919800000001') };
      await post(delivery({ changes: [leadChange('L1')] }));
      expect((await Lead.findOne({}))!.consentGiven).toBe(false);

      facebookLeads.L2 = { field_data: fieldData('One again', '+91 98000 00001'), custom_disclaimer_responses: [tick('agree_contact')] };
      await post(delivery({ changes: [leadChange('L2')] }));
      expect(await Lead.countDocuments()).toBe(1);
      expect((await Lead.findOne({}))!.consentGiven).toBe(true);

      facebookLeads.L3 = { field_data: fieldData('One third', '+919800000001') }; // no consent answer this time
      await post(delivery({ changes: [leadChange('L3')] }));
      expect(await Lead.countDocuments()).toBe(1);
      expect((await Lead.findOne({}))!.consentGiven).toBe(true);
    });
  });

  describe('no tokens in addresses or logs', () => {
    it('across a success, a Facebook refusal and a network failure', async () => {
      facebookLeads.L1 = { field_data: fieldData('One', '+919800000001') };
      await post(delivery({ changes: [leadChange('L1')] })); // success
      await post(delivery({ changes: [leadChange('L404')] })); // Facebook answers an error
      stubFetch(() => {
        throw new TypeError('fetch failed');
      });
      await post(delivery({ changes: [leadChange('L500')] })); // network failure

      const text = logged();
      expect(text).not.toContain(PAGE_TOKEN);
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(/access_token/);
      expect(text).not.toMatch(/appsecret_proof/);
      expect(text).not.toContain('+919800000001'); // contact details stay out of the log too
      for (const [url] of fetchMock.mock.calls as Array<[string]>) expect(url).not.toContain(PAGE_TOKEN);
    });
  });

  describe('Page subscription (owner only, refuses while the switch is off)', () => {
    it('refuses while META_LEADADS_ENABLED is off, and sends nothing', async () => {
      process.env.META_LEADADS_ENABLED = 'false';
      env.META_ADAPTER = 'meta';
      const sub = await request(app).post('/api/v1/meta/leadads/subscribe').set(owner());
      const stat = await request(app).get('/api/v1/meta/leadads/subscription').set(owner());
      expect(sub.status).toBe(403);
      expect(sub.body.error.code).toBe('LEADADS_DISABLED');
      expect(stat.body.error.code).toBe('LEADADS_DISABLED');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('is owner-only: a marketing manager cannot subscribe the Page', async () => {
      env.META_ADAPTER = 'meta';
      const res = await request(app).post('/api/v1/meta/leadads/subscribe').set(manager());
      expect(res.status).toBe(403);
      expect(res.body.error.code).not.toBe('LEADADS_DISABLED');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('simulated mode sends nothing to Facebook', async () => {
      env.META_ADAPTER = 'mock';
      const res = await request(app).post('/api/v1/meta/leadads/subscribe').set(owner());
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ simulated: true, subscribed: true });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('real mode subscribes to leadgen, then confirms with a GET, showing only the app name and fields', async () => {
      env.META_ADAPTER = 'meta';
      process.env.META_APP_ID = 'APP_1';
      stubFetch((url: string, init: any) =>
        init?.method === 'POST'
          ? ({ ok: true, status: 200, json: async () => ({ success: true }) } as Response)
          : ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'APP_1', name: 'RealCRM Automation', subscribed_fields: ['leadgen'] }] }) } as Response)
      );
      const res = await request(app).post('/api/v1/meta/leadads/subscribe').set(owner());
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ pageId: 'PAGE_B', subscribed: true, simulated: false, apps: [{ appId: 'APP_1', appName: 'RealCRM Automation', fields: ['leadgen'] }] });

      const [[postUrl, postInit], [getUrl, getInit]] = fetchMock.mock.calls as Array<[string, any]>;
      expect(postUrl).toBe('https://graph.facebook.com/v27.0/PAGE_B/subscribed_apps');
      expect(postInit.method).toBe('POST');
      expect(String(postInit.body)).toContain('subscribed_fields=leadgen');
      expect(getUrl).toContain('/PAGE_B/subscribed_apps?');
      expect(getUrl).toContain('fields=id%2Cname%2Csubscribed_fields');
      for (const [u, i] of [[postUrl, postInit], [getUrl, getInit]] as Array<[string, any]>) {
        expect(u).not.toContain(PAGE_TOKEN);
        expect(String(i.body ?? '')).not.toContain(PAGE_TOKEN);
        expect(i.headers.Authorization).toBe(`Bearer ${PAGE_TOKEN}`);
      }
      expect(JSON.stringify(res.body)).not.toContain(PAGE_TOKEN);
      expect(logged()).not.toContain(PAGE_TOKEN);
      expect(await AuditLog.countDocuments({ action: 'LEADADS_SUBSCRIBE' })).toBe(1);
    });

    it('shows Meta\'s error code and message when Facebook refuses, without a token', async () => {
      env.META_ADAPTER = 'meta';
      stubFetch(() => ({ ok: false, status: 400, json: async () => ({ error: { code: 200, message: 'Requires pages_manage_metadata permission' } }) }) as Response);
      const res = await request(app).post('/api/v1/meta/leadads/subscribe').set(owner());
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('LEADADS_SUBSCRIBE_FAILED');
      expect(res.body.error.message).toContain('Meta error 200');
      expect(res.body.error.message).toContain('pages_manage_metadata');
      expect(JSON.stringify(res.body)).not.toContain(PAGE_TOKEN);
    });
  });
});
