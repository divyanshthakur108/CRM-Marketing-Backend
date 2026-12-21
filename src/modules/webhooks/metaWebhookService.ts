import crypto from 'crypto';
import { Types } from 'mongoose';
import { Lead, ILead, computeLeadDedupeKey, normalizePhone, normalizeEmail } from '../../models/Lead.js';
import { decryptTokenWithFallback } from '../../utils/crypto.js';
import { LeadActivity } from '../../models/LeadActivity.js';
import { MetaConnection, IMetaConnection } from '../../models/MetaConnection.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';
import { appSecretProof, consentCheckboxKeys, graphBaseUrl, whatsappCheckboxKey } from '../meta/leadAdsConfig.js';

export interface MetaLeadgenChangeValue {
  leadgen_id: string;
  page_id?: string;
  form_id?: string;
  ad_id?: string;
  campaign_id?: string;
  created_time?: number;
  lead_data?: {
    name?: string;
    phone?: string;
    email?: string;
    projectName?: string;
    budget?: number;
    notes?: string;
  };
}

export interface DirectLeadWebhookPayload {
  organizationId?: string;
  leadgen_id: string;
  name: string;
  phone: string;
  email?: string;
  projectName?: string;
  projectId?: string;
  campaignId?: string;
  adId?: string;
  budget?: number;
  notes?: string;
  /** Internal/test format only. Real Facebook deliveries never carry this; their consent is read from the form. */
  consentGiven?: boolean;
  whatsappOptIn?: boolean;
}

/** The token goes in `init.headers.Authorization`, never in the address */
export type GraphFetch = (
  url: string,
  init?: { headers?: Record<string, string> }
) => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>;

export interface GraphLead {
  name: string;
  phone: string;
  email: string;
  projectName: string;
}

/** What the person actually agreed to on the form. Nothing is assumed: no answer means no consent. */
export interface LeadConsent {
  /** May be contacted (from the form's custom-disclaimer checkbox answers) */
  given: boolean;
  /** May be contacted on WhatsApp (a separate checkbox, never implied by `given`) */
  whatsappOptIn: boolean;
}

export const NO_CONSENT: LeadConsent = { given: false, whatsappOptIn: false };

export interface FetchedLead extends GraphLead {
  consent: LeadConsent;
  campaignId?: string;
  adId?: string;
  formId?: string;
}

/** Turns Meta's lead-form answers ([{ name, values }]) into our fields. Missing answers stay empty, never invented. */
export function parseGraphLead(fieldData: unknown): GraphLead {
  const answers = new Map<string, string>();
  if (Array.isArray(fieldData)) {
    for (const f of fieldData as Array<{ name?: string; values?: unknown[] }>) {
      const value = Array.isArray(f?.values) && typeof f.values[0] === 'string' ? f.values[0].trim() : '';
      if (f?.name && value) answers.set(f.name.toLowerCase(), value);
    }
  }
  const pick = (...keys: string[]) => keys.map((k) => answers.get(k)).find(Boolean) || '';
  const full = pick('full_name', 'name');
  const joined = [pick('first_name'), pick('last_name')].filter(Boolean).join(' ');
  return {
    name: full || joined,
    phone: pick('phone_number', 'phone', 'mobile'),
    email: pick('email', 'email_address'),
    projectName: pick('project', 'project_name', 'property'),
  };
}

const isTicked = (value: unknown): boolean => value === true || value === 1 || value === '1' || value === 'true';

/**
 * Reads the form's custom-disclaimer checkbox answers: `custom_disclaimer_responses` is a list of
 * { checkbox_key, is_checked }. Meta leaves these OUT of `field_data`, and an empty value means not ticked.
 *
 * - WhatsApp opt-in: only the checkbox named by META_LEADADS_WHATSAPP_CHECKBOX_KEY, and only when ticked.
 * - General consent: a ticked checkbox among META_LEADADS_CONSENT_CHECKBOX_KEYS if that is set, otherwise any ticked
 *   checkbox other than the WhatsApp one.
 * - No answers at all (no checkbox on the form, or none returned) means NOT consented.
 */
export function parseConsent(responses: unknown): LeadConsent {
  if (!Array.isArray(responses)) return { ...NO_CONSENT };
  const waKey = whatsappCheckboxKey();
  const consentKeys = consentCheckboxKeys();
  let given = false;
  let whatsappOptIn = false;
  for (const r of responses as Array<{ checkbox_key?: unknown; is_checked?: unknown }>) {
    const key = typeof r?.checkbox_key === 'string' ? r.checkbox_key : '';
    if (!key || !isTicked(r.is_checked)) continue;
    if (waKey && key === waKey) whatsappOptIn = true;
    else if (consentKeys.length === 0 || consentKeys.includes(key)) given = true;
  }
  return { given, whatsappOptIn };
}

/** Reads one lead from Meta with the connected page's token (sent in a header, never in the address or logs) */
export async function fetchGraphLead(
  leadgenId: string,
  pageToken: string,
  fetchImpl: GraphFetch = (url, init) => fetch(url, init) as unknown as ReturnType<GraphFetch>
): Promise<FetchedLead> {
  const query = new URLSearchParams({
    fields: 'field_data,custom_disclaimer_responses,campaign_id,ad_id,form_id,created_time',
    ...appSecretProof(pageToken),
  });
  const url = `${graphBaseUrl()}/${encodeURIComponent(leadgenId)}?${query.toString()}`;

  let res: Awaited<ReturnType<GraphFetch>>;
  try {
    res = await fetchImpl(url, { headers: { Authorization: `Bearer ${pageToken}` } });
  } catch (err) {
    // Only the kind of failure: the error object could carry request details
    logger.warn({ leadgenId, reason: err instanceof Error ? err.name : 'unknown' }, 'Could not reach Meta to read a lead');
    throw new AppError(502, 'LEAD_FETCH_FAILED', 'Could not read the lead from Meta. Meta will retry the delivery.');
  }

  if (!res.ok) {
    let metaCode: number | undefined;
    let metaMessage: string | undefined;
    try {
      const body = (await res.json()) as { error?: { code?: number; message?: string } };
      metaCode = body?.error?.code;
      metaMessage = typeof body?.error?.message === 'string' ? body.error.message.slice(0, 200) : undefined;
    } catch {
      /* the body was not JSON: the status is enough */
    }
    logger.warn({ leadgenId, httpStatus: res.status, metaCode, metaMessage }, 'Meta refused the lead request');
    throw new AppError(
      502,
      'LEAD_FETCH_FAILED',
      `Could not read the lead from Meta${metaCode ? ` (Meta error ${metaCode})` : ''}. Meta will retry the delivery.`
    );
  }

  let body: { field_data?: unknown; custom_disclaimer_responses?: unknown; campaign_id?: unknown; ad_id?: unknown; form_id?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new AppError(502, 'LEAD_FETCH_FAILED', 'Could not read the lead from Meta. Meta will retry the delivery.');
  }
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return {
    ...parseGraphLead(body.field_data),
    consent: parseConsent(body.custom_disclaimer_responses),
    campaignId: str(body.campaign_id),
    adId: str(body.ad_id),
    formId: str(body.form_id),
  };
}

export interface LeadWebhookResult {
  success: boolean;
  deduplicated: boolean;
  lead?: ILead;
  leadId?: string;
  message: string;
  /** Set when a delivery carried several leads: one result per lead, in order. The fields above describe the first. */
  results?: LeadWebhookResult[];
}

interface ParsedLead {
  leadgenId: string;
  pageId: string;
  name: string;
  phone: string;
  email: string;
  projectName: string;
  budget?: number;
  explicitOrgId: string;
  needsGraphFetch: boolean;
  formId?: string;
  adId?: string;
  campaignId?: string;
  consent: LeadConsent;
}

export class MetaWebhookService {
  /**
   * Verifies the X-Hub-Signature-256 header sent by Meta
   */
  verifySignature(rawBody: string | Buffer, signatureHeader?: string, secret?: string): boolean {
    const appSecret = secret || process.env.META_APP_SECRET;
    if (!signatureHeader) {
      // Only the automated test suite may send unsigned webhooks
      return process.env.NODE_ENV === 'test';
    }
    if (!appSecret) {
      // Without the real app secret no signature can be trusted
      return false;
    }

    const [algorithm, signature] = signatureHeader.split('=');
    if (algorithm !== 'sha256' || !signature) {
      return false;
    }

    const hmac = crypto.createHmac('sha256', appSecret);
    // Hash the exact bytes Meta signed (a Buffer is hashed as-is, not re-encoded)
    const digest = hmac.update(rawBody).digest('hex');

    try {
      return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(digest, 'hex'));
    } catch {
      return false;
    }
  }

  /**
   * Ingests a Meta leadgen delivery and strictly deduplicates repeated deliveries.
   * A Facebook delivery can carry several entries and several changes: every leadgen change is processed.
   */
  async processLeadWebhook(
    payload: Record<string, unknown>,
    deps: { fetchImpl?: GraphFetch } = {}
  ): Promise<LeadWebhookResult> {
    // Direct / normalized format (used by tests and internal tools)
    if (payload.leadgen_id) {
      const direct = payload as unknown as DirectLeadWebhookPayload;
      logger.info({ leadgenId: direct.leadgen_id }, 'Processing Meta leads webhook');
      return this.ingest(
        {
          leadgenId: direct.leadgen_id,
          pageId: '',
          name: direct.name,
          phone: direct.phone,
          email: direct.email || '',
          projectName: direct.projectName || '',
          budget: direct.budget,
          // Choosing the organization from the body is only allowed outside production. A real Meta delivery
          // is routed by the Facebook page that received the lead, never by a field the sender picks.
          explicitOrgId: process.env.NODE_ENV === 'production' ? '' : direct.organizationId || '',
          needsGraphFetch: false,
          campaignId: direct.campaignId,
          adId: direct.adId,
          consent: { given: direct.consentGiven === true, whatsappOptIn: direct.whatsappOptIn === true },
        },
        deps
      );
    }

    // Meta Graph API format
    // { object: 'page', entry: [{ id, changes: [{ field: 'leadgen', value: { leadgen_id, page_id } }] }] }
    const parsed: ParsedLead[] = [];
    if (Array.isArray(payload.entry)) {
      for (const entry of payload.entry as Array<{ id?: string; changes?: Array<{ field?: string; value?: MetaLeadgenChangeValue }> } | null>) {
        if (!entry || typeof entry !== 'object' || !Array.isArray(entry.changes)) continue;
        for (const change of entry.changes) {
          const value = change?.value;
          if (change?.field !== 'leadgen' || !value?.leadgen_id) continue;
          const data = value.lead_data;
          parsed.push({
            leadgenId: value.leadgen_id,
            pageId: value.page_id || entry.id || '',
            name: data?.name || '',
            phone: data?.phone || '',
            email: data?.email || '',
            projectName: data?.projectName || '',
            budget: data?.budget,
            explicitOrgId: '',
            // Meta only sends the lead's id; the contact details are fetched with the page's token
            needsGraphFetch: !data,
            formId: value.form_id,
            adId: value.ad_id,
            campaignId: value.campaign_id,
            consent: { ...NO_CONSENT },
          });
        }
      }
    }

    if (parsed.length === 0) {
      throw AppError.badRequest('Missing leadgen_id in webhook payload', 'INVALID_WEBHOOK_PAYLOAD');
    }
    logger.info({ leads: parsed.length }, 'Processing Meta leads webhook');

    const results: LeadWebhookResult[] = [];
    const errors: unknown[] = [];
    for (const item of parsed) {
      try {
        results.push(await this.ingest(item, deps));
      } catch (err) {
        errors.push(err);
        logger.warn({ leadgenId: item.leadgenId, code: err instanceof AppError ? err.code : 'ERROR' }, 'One lead in a Meta delivery could not be stored');
      }
    }

    // Nothing stored: fail the delivery, as a single lead always did
    if (results.length === 0) throw errors[0];
    // Some stored, some not. A read failure at Meta's side is worth a retry (already-stored leads dedupe); an unusable lead is not.
    const retryable = errors.find((e) => e instanceof AppError && e.statusCode >= 500);
    if (retryable) throw retryable;

    return { ...results[0], ...(results.length > 1 || errors.length > 0 ? { results } : {}) };
  }

  /** Stores one lead (or recognises it as one we already have) */
  private async ingest(item: ParsedLead, deps: { fetchImpl?: GraphFetch }): Promise<LeadWebhookResult> {
    const { leadgenId, pageId, explicitOrgId } = item;
    let { name, phone, email, projectName } = item;
    const { budget } = item;
    let { consent, formId, adId, campaignId } = item;

    // Resolve the target organization. No fallback: a lead is never put in an organization by guesswork.
    let targetOrgId: Types.ObjectId | null = null;
    let connection: IMetaConnection | null = null;
    if (explicitOrgId && Types.ObjectId.isValid(explicitOrgId)) {
      targetOrgId = new Types.ObjectId(explicitOrgId);
    } else if (pageId) {
      connection = await MetaConnection.findOne({ 'facebookPage.pageId': pageId, 'facebookPage.connected': true });
      if (connection) targetOrgId = connection.organizationId;
    }

    if (!targetOrgId) {
      logger.warn({ leadgenId, pageId }, 'Meta lead ignored: no organization has this Facebook page connected');
      return {
        success: false,
        deduplicated: false,
        message: 'No organization has this Facebook page connected; the lead was not stored',
      };
    }

    if (item.needsGraphFetch) {
      const token = connection?.facebookPage.accessToken ? decryptTokenWithFallback(connection.facebookPage.accessToken) : '';
      if (!token) {
        throw new AppError(502, 'LEAD_FETCH_FAILED', 'The page has no access token to read the lead from Meta');
      }
      const fetched = await fetchGraphLead(leadgenId, token, deps.fetchImpl);
      name = fetched.name;
      phone = fetched.phone;
      email = fetched.email;
      projectName = fetched.projectName;
      consent = fetched.consent;
      formId = formId || fetched.formId;
      adId = adId || fetched.adId;
      campaignId = campaignId || fetched.campaignId;
    }

    // Contact details are never invented: a lead needs at least a phone or an email from the sender
    if (!normalizePhone(phone) && !normalizeEmail(email)) {
      throw AppError.badRequest('The lead has no phone number or email', 'INVALID_WEBHOOK_PAYLOAD');
    }
    name = name || `Meta Lead ${leadgenId}`;

    const dedupeKey = computeLeadDedupeKey(phone, email);

    // DEDUPLICATION CHECK 1: Check by metaLeadId
    const existingByMetaId = await Lead.findOne({
      organizationId: targetOrgId,
      metaLeadId: leadgenId,
    });

    if (existingByMetaId) {
      logger.info(
        { organizationId: targetOrgId, leadgenId, leadId: existingByMetaId._id },
        'Meta webhook duplicate delivery detected via metaLeadId - Deduplicated successfully'
      );
      return {
        success: true,
        deduplicated: true,
        lead: existingByMetaId,
        leadId: existingByMetaId._id.toString(),
        message: 'Duplicate delivery acknowledged without duplicate lead creation (matched metaLeadId)',
      };
    }

    // DEDUPLICATION CHECK 2: Check by tenant-scoped normalized dedupeKey
    const existingByDedupe = await Lead.findOne({
      organizationId: targetOrgId,
      dedupeKey,
    });

    if (existingByDedupe) {
      // Update the existing lead with metaLeadId if missing
      let changed = false;
      if (!existingByDedupe.metaLeadId) {
        existingByDedupe.metaLeadId = leadgenId;
        changed = true;
      }
      // A new form submission is real evidence: it can add consent, but never takes consent away
      if (consent.given && !existingByDedupe.consentGiven) {
        existingByDedupe.consentGiven = true;
        existingByDedupe.consentTimestamp = new Date();
        existingByDedupe.consentSource = 'META_LEADGEN_FORM';
        changed = true;
      }
      if (consent.whatsappOptIn && !existingByDedupe.whatsappOptIn) {
        existingByDedupe.whatsappOptIn = true;
        existingByDedupe.whatsappOptInAt = new Date();
        changed = true;
      }
      if (changed) await existingByDedupe.save();

      await LeadActivity.create({
        organizationId: targetOrgId,
        leadId: existingByDedupe._id,
        authorName: 'Meta Ads Webhook',
        type: 'INBOUND_SUBMISSION',
        summary: `Repeat Meta ad form submission detected [Form ID: ${leadgenId}]. Contact history updated.`,
        details: { leadgenId, source: 'META_AD' },
      });

      logger.info(
        { organizationId: targetOrgId, dedupeKey, leadId: existingByDedupe._id },
        'Meta webhook duplicate delivery detected via dedupeKey - Deduplicated successfully'
      );

      return {
        success: true,
        deduplicated: true,
        lead: existingByDedupe,
        leadId: existingByDedupe._id.toString(),
        message: 'Duplicate delivery acknowledged without duplicate lead creation (matched dedupeKey)',
      };
    }

    // Create New Lead. Consent is only what the form recorded; without an answer the lead is NOT consented.
    const newLead = await Lead.create({
      organizationId: targetOrgId,
      dedupeKey,
      name,
      phone,
      email: email || undefined,
      projectName: projectName || undefined,
      budget,
      budgetDisplay: budget ? `₹ ${(budget / 100000).toFixed(2)} L` : undefined,
      stage: 'New',
      source: 'META_AD',
      metaLeadId: leadgenId,
      metaPageId: pageId || undefined,
      metaFormId: formId,
      metaAdId: adId,
      metaCampaignId: campaignId,
      consentGiven: consent.given,
      // null (not undefined) so the model's "now" default is not applied to a lead that gave no consent
      consentTimestamp: consent.given ? new Date() : (null as unknown as Date),
      consentSource: 'META_LEADGEN_FORM',
      whatsappOptIn: consent.whatsappOptIn,
      whatsappOptInAt: consent.whatsappOptIn ? new Date() : undefined,
      tags: ['Meta LeadGen', 'Digital Inbound'],
    });

    await LeadActivity.create({
      organizationId: targetOrgId,
      leadId: newLead._id,
      authorName: 'Meta Ads Webhook',
      type: 'INBOUND_SUBMISSION',
      summary: `Inbound buyer lead captured via Meta Ad Form (Lead ID: ${leadgenId})`,
      details: {
        leadgenId,
        pageId,
        consentSource: 'META_LEADGEN_FORM',
        consentGiven: consent.given,
        whatsappOptIn: consent.whatsappOptIn,
      },
    });

    logger.info(
      { organizationId: targetOrgId, leadId: newLead._id, leadgenId, consentGiven: consent.given },
      'Successfully created new lead from Meta webhook'
    );

    return {
      success: true,
      deduplicated: false,
      lead: newLead,
      leadId: newLead._id.toString(),
      message: 'Lead created successfully from Meta webhook',
    };
  }
}

export const metaWebhookService = new MetaWebhookService();
