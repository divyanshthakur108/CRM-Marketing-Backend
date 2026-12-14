import { NextFunction, Request, Response } from 'express';
import { FilterQuery, Types } from 'mongoose';
import { Permission, hasPermission } from '../../config/permissions.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { AppError } from '../../utils/AppError.js';
import { CreativeLabAsset, CreativeLabProject, CreativeLabResult, ICreativeLabProject } from './model.js';

/**
 * Tenant isolation for Creative Lab and the Video Studio.
 *
 * Ownership: every Creative Lab project has an `organizationId` (the same tenant id the rest of RealCRM uses).
 * Files, voices, reels and results belong to a project, so they are checked through it.
 *
 * What a caller may see:
 *  - a client user: only projects of the organization their verified membership gives them;
 *  - a platform admin: the organization picked with the `x-organization-id` header, plus the older
 *    "legacy" test projects that were made before ownership existed (they have no organizationId);
 *  - nobody else ever sees a legacy project.
 * The tenant comes from the server-side membership check (resolveTenant), never from a body field.
 * A resource that belongs to someone else answers "not found", so its existence is not revealed.
 */

const isId = (v: unknown): v is string => typeof v === 'string' && v.length === 24 && Types.ObjectId.isValid(v);

const mustLoadTenant = (req: Request) => {
  if (!req.organizationId) throw AppError.forbidden('No active client workspace was resolved for this request.', 'NO_TENANT_CONTEXT');
  return req.organizationId;
};

/** Which permission a request needs (platform admins bypass this, as everywhere else in RealCRM) */
export function permissionFor(method: string, path: string): Permission {
  if (method === 'GET' || method === 'HEAD') return 'media:read';
  if (/\/status$/.test(path)) return 'creatives:approve'; // approving or rejecting cleaned files, voices, map cards
  if (method === 'DELETE') return 'media:delete';
  return 'media:upload';
}

/** Step 1 of every Creative Lab request: who is asking, for which client, and are they allowed this kind of action */
export const labTenantAccess = [
  resolveTenant,
  (req: Request, _res: Response, next: NextFunction) => {
    mustLoadTenant(req);
    if (req.user?.isPlatformAdmin) return next();
    const role = req.membership?.role;
    const needed = permissionFor(req.method, req.path);
    if (!role || !hasPermission(role, needed)) {
      return next(AppError.forbidden(`Your role does not allow this action (${needed}).`, 'INSUFFICIENT_PERMISSIONS'));
    }
    next();
  },
];

export const platformAdminOnly = (req: Request, _res: Response, next: NextFunction) =>
  req.user?.isPlatformAdmin ? next() : next(AppError.forbidden('Platform administrator privileges required', 'PLATFORM_ADMIN_REQUIRED'));

/** Can this caller see a project? */
export function projectVisible(project: { organizationId?: Types.ObjectId | string | null }, req: Request): boolean {
  const owner = project.organizationId?.toString();
  if (owner) return owner === req.organizationId;
  return Boolean(req.user?.isPlatformAdmin); // legacy project: platform admins only
}

/** Filter for listing projects */
export function projectListFilter(req: Request): FilterQuery<ICreativeLabProject> {
  const org = mustLoadTenant(req);
  if (req.user?.isPlatformAdmin) return { $or: [{ organizationId: new Types.ObjectId(org) }, { organizationId: { $exists: false } }, { organizationId: null }] };
  return { organizationId: new Types.ObjectId(org) };
}

const notFound = (what: string) => AppError.notFound(`${what} not found`);

/** An archived property can be looked at, restored or deleted, but nothing new may be made for it */
const allowedWhenArchived = (req: Request) =>
  req.method === 'GET' || req.method === 'HEAD' || /\/projects\/[0-9a-f]{24}\/restore$/.test(req.path) || (req.method === 'DELETE' && /\/projects\/[0-9a-f]{24}$/.test(req.path));

async function projectFor(req: Request, projectId: unknown, what: string) {
  if (!isId(projectId)) throw notFound(what);
  const project = await CreativeLabProject.findById(projectId).select('organizationId status').lean();
  if (!project || !projectVisible(project, req)) throw notFound(what);
  if (project.status === 'ARCHIVED' && !allowedWhenArchived(req)) {
    throw AppError.conflict('This property is archived. Restore it to make changes.', 'PROJECT_ARCHIVED');
  }
  return project;
}

/** router.param handlers: run before any handler that has the parameter in its path */
export const guardProjectParam = async (req: Request, _res: Response, next: NextFunction, id: string) => {
  try {
    await projectFor(req, id, 'Project');
    next();
  } catch (err) {
    next(err);
  }
};
export const guardAssetParam = async (req: Request, _res: Response, next: NextFunction, id: string) => {
  try {
    if (!isId(id)) throw notFound('File');
    const asset = await CreativeLabAsset.findById(id).select('projectId').lean();
    if (!asset) throw notFound('File');
    await projectFor(req, String(asset.projectId), 'File');
    next();
  } catch (err) {
    next(err);
  }
};
export const guardResultParam = async (req: Request, _res: Response, next: NextFunction, id: string) => {
  try {
    if (!isId(id)) throw notFound('Result');
    const result = await CreativeLabResult.findById(id).select('projectId').lean();
    if (!result) throw notFound('Result');
    await projectFor(req, String(result.projectId), 'Result');
    next();
  } catch (err) {
    next(err);
  }
};
/** For documents that carry their own projectId (voices, reels) */
export const guardByProjectOf =
  (model: { findById: (id: string) => { select: (f: string) => { lean: () => Promise<{ projectId?: unknown } | null> } } }, what: string) =>
  async (req: Request, _res: Response, next: NextFunction, id: string) => {
    try {
      if (!isId(id)) throw notFound(what);
      const doc = await model.findById(id).select('projectId').lean();
      if (!doc) throw notFound(what);
      await projectFor(req, String(doc.projectId), what);
      next();
    } catch (err) {
      next(err);
    }
  };

// ── tenant-scoped storage folders ───────────────────────────────────────────────

/** New files go under creative-lab/<organizationId>/<kind>; legacy projects keep the old flat folder */
export function tenantFolder(organizationId: Types.ObjectId | string | null | undefined, kind: string): string {
  const org = organizationId?.toString();
  return org && isId(org) ? `creative-lab/${org}/${kind}` : `creative-lab/${kind}`;
}

/** Derived files (cleaned copies) stay in the same tenant folder as the file they came from */
export function tenantFolderFromKey(sourceKey: string, kind: string): string {
  const m = /^creative-lab\/([0-9a-f]{24})\//.exec(sourceKey);
  return m ? `creative-lab/${m[1]}/${kind}` : `creative-lab/${kind}`;
}
