import crypto from 'crypto';

/**
 * Short-lived server-side copy of a generated presenter script, so approving the cost of a paid voice does not
 * run the AI script writer again (double cost, and a different script from the one that was approved).
 *
 * The browser only ever holds the draft id. The script itself stays on the server, so a caller can't swap in
 * its own text and bypass the facts-only rules the script was generated under. Kept in memory: a draft is lost
 * on a server restart (the person is asked to start again) and is not shared between server processes.
 */
export const SCRIPT_DRAFT_TTL_MS = 20 * 60 * 1000;
const MAX_DRAFTS = 200;

export interface ScriptDraftScope {
  organizationId: string;
  projectId: string;
  unitId?: string;
  language: string;
}

interface Draft<T> {
  scope: ScriptDraftScope;
  script: T;
  expiresAt: number;
}

const drafts = new Map<string, Draft<unknown>>();

const sameScope = (a: ScriptDraftScope, b: ScriptDraftScope) =>
  a.organizationId === b.organizationId && a.projectId === b.projectId && (a.unitId ?? '') === (b.unitId ?? '') && a.language === b.language;

function prune(now: number) {
  for (const [id, draft] of drafts) if (draft.expiresAt <= now) drafts.delete(id);
  // never grow without bound: drop the oldest first
  while (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value as string);
}

export function saveScriptDraft<T>(scope: ScriptDraftScope, script: T, now = Date.now()): string {
  prune(now);
  const id = crypto.randomUUID();
  drafts.set(id, { scope, script, expiresAt: now + SCRIPT_DRAFT_TTL_MS });
  return id;
}

/** The draft, only for the same organization, project, unit and language, and only while it is fresh. */
export function getScriptDraft<T>(id: string, scope: ScriptDraftScope, now = Date.now()): T | null {
  const draft = drafts.get(id);
  if (!draft || draft.expiresAt <= now || !sameScope(draft.scope, scope)) return null;
  return draft.script as T;
}

export function deleteScriptDraft(id: string): void {
  drafts.delete(id);
}
