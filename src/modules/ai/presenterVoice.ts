import { AppError } from '../../utils/AppError.js';
import { SCRIPT_DRAFT_TTL_MS, deleteScriptDraft, getScriptDraft, saveScriptDraft, type ScriptDraftScope } from './scriptDrafts.js';

export const VOICE_COST_APPROVAL_REQUIRED = 'VOICE_COST_APPROVAL_REQUIRED';

interface HasActs {
  acts: Array<{ speech: string }>;
}

/**
 * Writes the presenter script and turns it into a voiceover, with the cost approval in between:
 *
 * - First request, paid voice: the script is written once, kept on the server as a draft, and the request stops
 *   with 409 VOICE_COST_APPROVAL_REQUIRED carrying the estimate, the script and a `scriptDraftId`.
 * - Approved resend with that `scriptDraftId`: the SAME script is used, with no new script request, so the voice
 *   is exactly what was approved and the AI script cost is not paid twice.
 * - Free voices, or a cached paid voice, go straight through and never need a draft.
 */
export async function prepareVoiceover<S extends HasActs, V>(options: {
  scope: ScriptDraftScope;
  scriptDraftId?: string;
  approved?: boolean;
  generateScript: () => Promise<S>;
  synthesize: (speech: string, approved: boolean) => Promise<V>;
}): Promise<{ script: S; speech: string; voiceover: V }> {
  const { scope, scriptDraftId } = options;

  let script: S;
  if (scriptDraftId) {
    const draft = getScriptDraft<S>(scriptDraftId, scope);
    if (!draft) {
      throw new AppError(
        410,
        'SCRIPT_DRAFT_EXPIRED',
        'The script you approved is no longer available (drafts are kept for 20 minutes). Start again to get a new script and estimate.'
      );
    }
    script = draft;
  } else {
    script = await options.generateScript();
  }

  const speech = script.acts.map((a) => a.speech).join('. ');
  try {
    const voiceover = await options.synthesize(speech, options.approved === true);
    if (scriptDraftId) deleteScriptDraft(scriptDraftId);
    return { script, speech, voiceover };
  } catch (err) {
    if (err instanceof AppError && err.code === VOICE_COST_APPROVAL_REQUIRED) {
      const id = scriptDraftId ?? saveScriptDraft(scope, script);
      throw new AppError(409, VOICE_COST_APPROVAL_REQUIRED, err.message, {
        ...(err.details as object),
        scriptDraftId: id,
        scriptText: speech,
        script,
        draftExpiresInSeconds: SCRIPT_DRAFT_TTL_MS / 1000,
      });
    }
    throw err;
  }
}
