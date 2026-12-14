/**
 * Properties. In Creative Lab a "project" is one property of a client workspace: its details, files, voices,
 * reels and results all belong to it and to no other. This file adds what a client needs to manage several:
 * archive and restore (reversible, nothing is deleted), the editable detail fields, and the last property a
 * user had open. Every function here is handed a project the caller was already checked against.
 */
import { FilterQuery, Types } from 'mongoose';
import { AppError } from '../../utils/AppError.js';
import { cleanBrief, type ProjectBrief } from './knowledge.js';
import { CreativeLabAsset, CreativeLabPreference, CreativeLabProject, ICreativeLabProject } from './model.js';
import { CreativeLabReel, CreativeLabVoice } from './studio/model.js';
import { CreativeLabJob } from './clips/model.js';
import { CreativeLabTimeline } from './clips/timeline.js';

export type PropertyView = 'active' | 'archived' | 'all';

export const parseView = (v: unknown): PropertyView => (v === 'archived' || v === 'all' ? v : 'active');

/** A list filter narrowed to active or archived properties. Older records have no status and count as active */
export function withView(base: FilterQuery<ICreativeLabProject>, view: PropertyView): FilterQuery<ICreativeLabProject> {
  if (view === 'all') return base;
  return { $and: [base, view === 'archived' ? { status: 'ARCHIVED' } : { status: { $ne: 'ARCHIVED' } }] };
}

async function getDoc(projectId: string): Promise<ICreativeLabProject> {
  const project = Types.ObjectId.isValid(projectId) ? await CreativeLabProject.findById(projectId) : null;
  if (!project) throw AppError.notFound('Project not found');
  return project;
}

/** Hides a property from the lists. Refused while something is still being made for it */
export async function archiveProject(projectId: string): Promise<ICreativeLabProject> {
  const project = await getDoc(projectId);
  const [analysing, voices, reels, clipJobs, timelines] = await Promise.all([
    CreativeLabAsset.exists({ projectId: project._id, status: { $in: ['QUEUED', 'ANALYZING'] } }),
    CreativeLabVoice.exists({ projectId: project._id, status: 'WORKING' }),
    CreativeLabReel.exists({ projectId: project._id, status: { $in: ['QUEUED', 'RENDERING'] } }),
    CreativeLabJob.exists({ projectId: project._id, status: { $in: ['QUEUED', 'RUNNING'] } }),
    CreativeLabTimeline.exists({ projectId: project._id, status: { $in: ['QUEUED', 'RENDERING'] } }),
  ]);
  if (analysing || voices || reels || clipJobs || timelines) {
    throw AppError.conflict('Something is still being made for this property. Archive it when that has finished.', 'PROPERTY_BUSY');
  }
  project.status = 'ARCHIVED';
  project.archivedAt = new Date();
  await project.save();
  return project;
}

export async function restoreProject(projectId: string): Promise<ICreativeLabProject> {
  const project = await getDoc(projectId);
  project.status = 'ACTIVE';
  project.archivedAt = undefined;
  await project.save();
  return project;
}

export interface DetailsPatch {
  name?: string;
  developer?: string | null;
  locality?: string | null;
  city?: string | null;
  propertyType?: string | null;
  configurations?: string[];
  highlights?: string[];
  amenities?: string[];
}

const text = (v: string | null | undefined) => (v?.trim() ? v.trim() : null);
const list = (v: string[]) => [...new Set(v.map((x) => x.trim()).filter(Boolean))];

/**
 * Saves the fields a person typed into the details form. They are kept as `briefOverrides` as well, so reading
 * the typed text again later never replaces what was entered by hand. No AI request.
 */
export async function updateDetails(projectId: string, patch: DetailsPatch): Promise<ICreativeLabProject> {
  const project = await getDoc(projectId);
  const edits: Partial<ProjectBrief> = {};
  if (patch.name !== undefined) {
    project.name = patch.name.trim();
    edits.projectName = project.name;
  }
  if (patch.developer !== undefined) edits.developer = text(patch.developer);
  if (patch.locality !== undefined) edits.locality = text(patch.locality);
  if (patch.city !== undefined) edits.city = text(patch.city);
  if (patch.propertyType !== undefined) edits.propertyType = text(patch.propertyType);
  if (patch.configurations) edits.configurations = list(patch.configurations);
  if (patch.highlights) edits.highlights = list(patch.highlights);
  if (patch.amenities) edits.amenities = list(patch.amenities);
  project.briefOverrides = { ...(project.briefOverrides || {}), ...edits };
  project.brief = { ...(project.brief || cleanBrief({})), ...edits };
  project.briefStatus = 'DONE';
  project.briefError = undefined;
  project.markModified('briefOverrides');
  project.markModified('brief');
  await project.save();
  return project;
}

/** The property this user last had open in this client workspace, if it is still there and not archived */
export async function lastProperty(userId: string, organizationId: string, visible: FilterQuery<ICreativeLabProject>): Promise<string | null> {
  const pref = await CreativeLabPreference.findOne({ userId: new Types.ObjectId(userId), organizationId: new Types.ObjectId(organizationId) }).lean();
  if (!pref?.lastProjectId) return null;
  const still = await CreativeLabProject.exists({ $and: [visible, { _id: pref.lastProjectId }, { status: { $ne: 'ARCHIVED' } }] });
  return still ? String(pref.lastProjectId) : null;
}

export async function rememberProperty(userId: string, organizationId: string, visible: FilterQuery<ICreativeLabProject>, projectId: string | null): Promise<void> {
  if (projectId !== null) {
    // only a property this caller can see, and not an archived one
    const ok = Types.ObjectId.isValid(projectId) && (await CreativeLabProject.exists({ $and: [visible, { _id: projectId }, { status: { $ne: 'ARCHIVED' } }] }));
    if (!ok) throw AppError.notFound('Project not found');
  }
  await CreativeLabPreference.updateOne(
    { userId: new Types.ObjectId(userId), organizationId: new Types.ObjectId(organizationId) },
    { $set: { lastProjectId: projectId ? new Types.ObjectId(projectId) : null } },
    { upsert: true }
  );
}
