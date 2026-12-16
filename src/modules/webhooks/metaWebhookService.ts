import crypto from 'crypto';
import { Types } from 'mongoose';
import { Lead, ILead, computeLeadDedupeKey, normalizePhone, normalizeEmail } from '../../models/Lead.js';
import { decryptTokenWithFallback } from '../../utils/crypto.js';
import { LeadActivity } from '../../models/LeadActivity.js';
import { MetaConnection, IMetaConnection } from '../../models/MetaConnection.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';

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
}

export type GraphFetch = (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

const GRAPH_LEAD_URL = 'https://graph.facebook.com/v19.0/';

export interface GraphLead {
  name: string;
  phone: string;
  email: string;
  projectName: string;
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

/** Reads one lead from Meta with the connected page's token */
export async function fetchGraphLead(
  leadgenId: string,
  pageToken: string,
  fetchImpl: GraphFetch = (url) => fetch(url) as unknown as ReturnType<GraphFetch>
): Promise<GraphLead> {
  try {
    const res = await fetchImpl(`${GRAPH_LEAD_URL}${encodeURIComponent(leadgenId)}?access_token=${encodeURIComponent(pageToken)}`);
    if (!res.ok) throw new Error('Meta refused the lead request');
    const body = (await res.json()) as { field_data?: unknown };
    return parseGraphLead(body.field_data);
  } catch {
    throw new AppError(502, 'LEAD_FETCH_FAILED', 'Could not read the lead from Meta. Meta will retry the delivery.');
  }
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
   * Ingests Meta leadgen payload and strictly deduplicates repeated deliveries
   */
  async processLeadWebhook(
    payload: Record<string, unknown>,
    deps: { fetchImpl?: GraphFetch } = {}
  ): Promise<{
    success: boolean;
    deduplicated: boolean;
    lead?: ILead;
    leadId?: string;
    message: string;
  }> {
    logger.info({ leadgenId: (payload as { leadgen_id?: string }).leadgen_id }, 'Processing Meta leads webhook');

    // Handle standard Meta Graph API webhook format
    // { object: 'page', entry: [{ id, changes: [{ field: 'leadgen', value: { leadgen_id, page_id } }] }] }
    let leadgenId = '';
    let pageId = '';
    let name = '';
    let phone = '';
    let email = '';
    let projectName = '';
    let budget: number | undefined;
    let explicitOrgId = '';
    let needsGraphFetch = false;

    if (payload.leadgen_id) {
      // Direct / normalized format (used by tests and internal tools)
      const direct = payload as unknown as DirectLeadWebhookPayload;
      leadgenId = direct.leadgen_id;
      name = direct.name;
      phone = direct.phone;
      email = direct.email || '';
      projectName = direct.projectName || '';
      budget = direct.budget;
      // Choosing the organization from the body is only allowed outside production. A real Meta delivery
      // is routed by the Facebook page that received the lead, never by a field the sender picks.
      explicitOrgId = process.env.NODE_ENV === 'production' ? '' : direct.organizationId || '';
    } else if (Array.isArray(payload.entry)) {
      // Meta Graph API format
      const entry = payload.entry[0] as {
        id?: string;
        changes?: Array<{ field: string; value: MetaLeadgenChangeValue }>;
      };
      pageId = entry?.id || '';
      const change = entry?.changes?.[0];
      if (change?.field === 'leadgen' && change.value) {
        leadgenId = change.value.leadgen_id;
        pageId = change.value.page_id || pageId;
        const data = change.value.lead_data;
        if (data) {
          name = data.name || '';
          phone = data.phone || '';
          email = data.email || '';
          projectName = data.projectName || '';
          budget = data.budget;
        } else {
          // Meta only sends the lead's id; the contact details are fetched below with the page's token
          needsGraphFetch = true;
        }
      }
    }

    if (!leadgenId) {
      throw AppError.badRequest('Missing leadgen_id in webhook payload', 'INVALID_WEBHOOK_PAYLOAD');
    }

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

    if (needsGraphFetch) {
      const token = connection?.facebookPage.accessToken ? decryptTokenWithFallback(connection.facebookPage.accessToken) : '';
      if (!token) {
        throw new AppError(502, 'LEAD_FETCH_FAILED', 'The page has no access token to read the lead from Meta');
      }
      const fetched = await fetchGraphLead(leadgenId, token, deps.fetchImpl);
      name = fetched.name;
      phone = fetched.phone;
      email = fetched.email;
      projectName = fetched.projectName;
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
      if (!existingByDedupe.metaLeadId) {
        existingByDedupe.metaLeadId = leadgenId;
        await existingByDedupe.save();
      }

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

    // Create New Lead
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
      consentGiven: true,
      consentTimestamp: new Date(),
      consentSource: 'META_LEADGEN_FORM',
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
      },
    });

    logger.info(
      { organizationId: targetOrgId, leadId: newLead._id, leadgenId },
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
