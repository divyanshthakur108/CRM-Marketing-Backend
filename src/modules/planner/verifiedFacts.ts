/**
 * Verified property facts for the AI Monthly Planner.
 *
 * The AI may only use what is in here. The record is built from the project, its available units, its APPROVED media and
 * the organization's brand profile. It is an allow-list: private owner contacts, private documents, private notes, storage
 * keys and file URLs are never copied in, so they cannot reach a prompt or a stored draft.
 */
import { Types } from 'mongoose';
import { Project } from '../../models/Project.js';
import { PropertyUnit } from '../../models/PropertyUnit.js';
import { MediaAsset, IMediaAsset } from '../../models/MediaAsset.js';
import { BrandProfile } from '../../models/BrandProfile.js';
import { AppError } from '../../utils/AppError.js';
import { FactChecker, VerifiedProjectFacts, FactCheckResult } from '../ai/factChecker.js';
import { buildFactsBlock, NO_INVENTION_RULES } from '../ai/captionService.js';
import type { MonthlyPlan } from './planSchema.js';

/**
 * The label the media library STORES for a file. The library has no field that says "enhanced", so the planner never
 * claims it. (`originalMediaId` is not proof: see assetLabelOf.)
 */
export type AssetLabel = 'ACTUAL' | 'ILLUSTRATIVE';

export interface PlannerMediaFact {
  mediaId: string;
  type: 'IMAGE' | 'VIDEO';
  category: string;
  room?: string;
  /** Exactly as stored in the media library; never inferred or upgraded */
  label: AssetLabel;
  /**
   * True when an untouched original is linked to this file. This does NOT mean the file is enhanced (see assetLabelOf):
   * it is shown to the reviewer so they can confirm the label themselves.
   */
  hasLinkedOriginal: boolean;
  aspectRatio: string;
  durationSeconds?: number;
  tags: string[];
}

/** A type of home (e.g. "2 BHK") and what is known about its current availability */
export interface PlannerInventory {
  /** The property's configurations: its declared BHK list plus every unit type on record, whatever the units' status */
  configurations: string[];
  /** Configurations with at least one AVAILABLE unit right now */
  available: string[];
  /** Configurations whose units are ALL sold or blocked: valid for the property, but never to be advertised as available */
  noneAvailable: string[];
  /** Declared configurations with no unit records at all: availability is simply not recorded */
  notTracked: string[];
}

export interface PlannerUnitSummary {
  unitType: string;
  availableCount: number;
  carpetAreaSqFt: { min: number; max: number };
  price: { min: number; max: number };
}

export interface PlannerFacts {
  project: {
    id: string;
    name: string;
    category: string;
    subtype?: string;
    status: string;
    reraNumber?: string;
    location: { address?: string; city?: string; microMarket?: string; state?: string; pincode?: string };
    priceRange?: { min?: number; max?: number; display?: string };
    amenities: string[];
    bhkConfigs: string[];
  };
  /** Configuration vs availability: kept apart on purpose (sold and blocked units are never "available") */
  inventory: PlannerInventory;
  /** Only AVAILABLE units, grouped by type: no unit numbers, no per-unit records */
  units: PlannerUnitSummary[];
  /** Only approved images and videos of this project, each with its ACTUAL / ENHANCED / ILLUSTRATIVE label */
  media: PlannerMediaFact[];
  brand: { tone?: string; languages: string[]; defaultDisclaimer?: string };
  /** The existing fact checker's baseline for this project (allowed BHK, amenities, price, RERA) */
  checker: VerifiedProjectFacts;
  /** Plain-text facts, ready for a prompt */
  factsBlock: string;
  /** The existing no-invention rules, to be placed after the facts block */
  rules: string;
}

/**
 * The label to show for a media file: exactly what the library stores (ACTUAL or ILLUSTRATIVE).
 *
 * Why ENHANCED is NOT inferred from `originalMediaId` (checked against every place that writes it):
 *  - Uploads and the editor never set it, and the media API does not accept it.
 *  - Only the Facebook photo post flow writes it, and it writes it in two different situations: on a badged "feed-copy"
 *    made for one post (a delivery artifact, an ACTUAL file with a link back), and on a library photo the moment a person
 *    calls it ENHANCED in one post. That label belongs to that post (PlanItem.photo.assetLabel), and the same photo can be
 *    posted later as ACTUAL.
 *  - An enhanced photo uploaded without that step has no link at all.
 * So the link is neither necessary nor sufficient. Guessing could put an "AI-enhanced" or "actual" claim on the wrong file.
 */
export function assetLabelOf(m: Pick<IMediaAsset, 'actualOrIllustrative'>): AssetLabel {
  return m.actualOrIllustrative === 'ILLUSTRATIVE' ? 'ILLUSTRATIVE' : 'ACTUAL';
}

/** Unit types are compared ignoring case and spaces: "2 BHK" = "2bhk" */
const typeKey = (s: string): string => s.toLowerCase().replace(/\s+/g, '');
const bhkNumber = (s: string): number | undefined => {
  const m = /(\d+)\s*(?:BHK|Bed)/i.exec(s);
  return m ? parseInt(m[1], 10) : undefined;
};

const asString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Builds the verified facts. Throws 404 when the project is not in this organization. */
export async function buildPlannerFacts(organizationId: Types.ObjectId | string, projectId: Types.ObjectId | string): Promise<PlannerFacts> {
  if (!Types.ObjectId.isValid(String(projectId))) throw AppError.badRequest('Invalid project.', 'INVALID_PROJECT');
  const orgId = new Types.ObjectId(String(organizationId));
  const projId = new Types.ObjectId(String(projectId));

  const project = await Project.findOne({ _id: projId, organizationId: orgId });
  if (!project) throw AppError.notFound('Project not found', 'PROJECT_NOT_FOUND');

  const [units, mediaDocs, brand, checker] = await Promise.all([
    // Every unit, so configuration and availability can be told apart below
    PropertyUnit.find({ organizationId: orgId, projectId: projId }).select('unitType status carpetAreaSqFt price').lean(),
    MediaAsset.find({
      organizationId: orgId,
      projectId: projId,
      type: { $in: ['IMAGE', 'VIDEO'] },
      isApproved: true,
      approvalStatus: 'APPROVED',
      // "feed-copy" files are one-off badged copies made for a single Facebook post, not library photos
      tags: { $ne: 'feed-copy' },
    })
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean(),
    BrandProfile.findOne({ organizationId: orgId }).lean(),
    FactChecker.buildVerifiedFacts(project),
  ]);

  const byType = new Map<string, PlannerUnitSummary>();
  const everyType = new Map<string, string>(); // key -> display name, any status
  for (const u of units) {
    const k0 = typeKey(u.unitType);
    if (!everyType.has(k0)) everyType.set(k0, u.unitType.trim());
    if (u.status !== 'AVAILABLE') continue; // sold and blocked units are never counted as available
    const cur = byType.get(u.unitType);
    if (!cur) {
      byType.set(u.unitType, {
        unitType: u.unitType,
        availableCount: 1,
        carpetAreaSqFt: { min: u.carpetAreaSqFt, max: u.carpetAreaSqFt },
        price: { min: u.price, max: u.price },
      });
    } else {
      cur.availableCount += 1;
      cur.carpetAreaSqFt.min = Math.min(cur.carpetAreaSqFt.min, u.carpetAreaSqFt);
      cur.carpetAreaSqFt.max = Math.max(cur.carpetAreaSqFt.max, u.carpetAreaSqFt);
      cur.price.min = Math.min(cur.price.min, u.price);
      cur.price.max = Math.max(cur.price.max, u.price);
    }
  }

  const media: PlannerMediaFact[] = mediaDocs.map((m) => ({
    mediaId: String(m._id),
    type: m.type as 'IMAGE' | 'VIDEO',
    category: m.category,
    room: asString(m.room) || asString(m.roomType),
    label: assetLabelOf(m),
    hasLinkedOriginal: Boolean(m.originalMediaId),
    aspectRatio: m.aspectRatio,
    durationSeconds: typeof m.duration === 'number' ? m.duration : undefined,
    tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
  }));

  // `details` is free-form, so only the one key the planner understands is taken from it
  const rawBhk = (project.details as Record<string, unknown> | undefined)?.bhkConfigs;
  const bhkConfigs = Array.isArray(rawBhk) ? rawBhk.filter((x): x is string => typeof x === 'string') : [];

  // Configuration (what the property offers) is separate from availability (what can be sold today)
  const declared = new Map<string, string>();
  for (const c of bhkConfigs) if (c.trim() && !declared.has(typeKey(c))) declared.set(typeKey(c), c.trim());
  const configMap = new Map<string, string>([...declared, ...everyType]);
  const availableKeys = new Set([...byType.keys()].map(typeKey));
  const inventory: PlannerInventory = {
    configurations: [...configMap.values()],
    available: [...configMap].filter(([k]) => availableKeys.has(k)).map(([, v]) => v),
    noneAvailable: [...configMap].filter(([k]) => everyType.has(k) && !availableKeys.has(k)).map(([, v]) => v),
    notTracked: [...configMap].filter(([k]) => !everyType.has(k)).map(([, v]) => v),
  };

  const facts: PlannerFacts['project'] = {
    id: String(project._id),
    name: project.name,
    category: project.category,
    subtype: asString(project.subtype),
    status: project.status,
    reraNumber: asString(project.reraNumber),
    location: {
      address: asString(project.location?.address),
      city: asString(project.location?.city),
      microMarket: asString(project.location?.microMarket),
      state: asString(project.location?.state),
      pincode: asString(project.location?.pincode),
    },
    priceRange: project.priceRange
      ? { min: project.priceRange.min, max: project.priceRange.max, display: asString(project.priceRange.display) }
      : undefined,
    amenities: (project.amenities || []).map(String),
    bhkConfigs,
  };

  const brandFacts = {
    tone: asString(brand?.tone),
    languages: (brand?.supportedLanguages as string[] | undefined) ?? [],
    defaultDisclaimer: asString(brand?.defaultDisclaimer),
  };

  const factsBlock = buildFactsBlock({
    'Project name': facts.name,
    Category: [facts.category, facts.subtype].filter(Boolean).join(' '),
    Status: facts.status,
    'RERA number': facts.reraNumber,
    Location: [facts.location.microMarket, facts.location.city, facts.location.state].filter(Boolean).join(', '),
    'Price range': facts.priceRange?.display,
    'Configurations (types of home in this property)': inventory.configurations,
    Amenities: facts.amenities,
    'Available units now': [...byType.values()].map(
      (u) => `${u.availableCount} x ${u.unitType} (${u.carpetAreaSqFt.min}-${u.carpetAreaSqFt.max} sq ft carpet)`
    ),
    'No unit currently available (do not say these are available)': inventory.noneAvailable,
    'Availability not recorded for': inventory.notTracked,
    'Approved photos and videos': media.map((m) => `${m.mediaId}: ${m.type.toLowerCase()} ${m.category.toLowerCase()}${m.room ? ' ' + m.room : ''} [${m.label}]${m.hasLinkedOriginal ? ' (original linked)' : ''}`),
    'Brand tone': brandFacts.tone,
    'Required disclaimer': brandFacts.defaultDisclaimer,
  });

  return { project: facts, inventory, units: [...byType.values()], media, brand: brandFacts, checker, factsBlock, rules: NO_INVENTION_RULES };
}

export interface PlanFactCheckReport {
  passed: boolean;
  checkedAt: string;
  itemsChecked: number;
  items: Array<{ itemKey: string; issues: string[] }>;
  /** Items whose label requirements are not met, e.g. an ILLUSTRATIVE image used without saying so */
  mediaNotes: Array<{ itemKey: string; mediaId: string; label: AssetLabel; note: string }>;
}

/**
 * Runs the existing fact checker over every piece of copy in a plan, and notes which labelled media each item uses.
 * A plan only "passes" when no item has an issue. Media labels are carried forward, never changed.
 */
export function factCheckPlan(plan: MonthlyPlan, facts: PlannerFacts, now: Date = new Date()): PlanFactCheckReport {
  const items: PlanFactCheckReport['items'] = [];
  const mediaNotes: PlanFactCheckReport['mediaNotes'] = [];
  const byId = new Map(facts.media.map((m) => [m.mediaId, m]));

  for (const it of plan.items) {
    const copy = [it.topic, it.contentIdea, it.creativeBrief, it.headline, it.caption].join('\n');
    const result: FactCheckResult = FactChecker.verifyText(copy, facts.checker);
    const issues = [...result.issues];
    // A claim of RERA status needs a RERA number on record
    if (!facts.project.reraNumber && /\bRERA\b/i.test(copy)) issues.push('Mentions RERA but this property has no RERA number on record.');
    // Availability: a home type whose units are all sold or blocked must not be advertised as available
    const gone = new Set(facts.inventory.noneAvailable.map(bhkNumber).filter((n): n is number => n !== undefined));
    if (gone.size) {
      for (const sentence of copy.split(/[.!?\n]+/)) {
        if (!/\b(?:available|in stock|ready to book|book(?:ing)?|last few|limited units|few units|units left)\b/i.test(sentence)) continue;
        for (const m of sentence.matchAll(/(\d+)\s*(?:BHK|Bed)/gi)) {
          if (gone.has(parseInt(m[1], 10))) issues.push(`${m[1]} BHK has no unit currently available, but the copy presents it as available.`);
        }
      }
    }
    items.push({ itemKey: it.itemKey, issues });

    if (it.suggestedMediaId) {
      const m = byId.get(it.suggestedMediaId.toLowerCase());
      if (m?.label === 'ILLUSTRATIVE') {
        mediaNotes.push({ itemKey: it.itemKey, mediaId: m.mediaId, label: m.label, note: 'Must be shown as illustrative.' });
      } else if (m?.hasLinkedOriginal) {
        mediaNotes.push({
          itemKey: it.itemKey,
          mediaId: m.mediaId,
          label: m.label,
          note: 'An original is linked to this file, so it may be an enhanced copy. The library does not record that: confirm the label (actual or enhanced) before it is posted.',
        });
      }
    }
  }
  return { passed: items.every((i) => i.issues.length === 0), checkedAt: now.toISOString(), itemsChecked: items.length, items, mediaNotes };
}
