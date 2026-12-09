import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AppError } from '../src/utils/AppError.js';
import { prepareVoiceover, VOICE_COST_APPROVAL_REQUIRED } from '../src/modules/ai/presenterVoice.js';
import { SCRIPT_DRAFT_TTL_MS, getScriptDraft, saveScriptDraft } from '../src/modules/ai/scriptDrafts.js';

const scope = { organizationId: 'org1', projectId: 'proj1', unitId: undefined, language: 'Punjabi' };
const script = { headline: 'H', acts: [{ speech: 'ਇੱਕ' }, { speech: 'ਦੋ' }, { speech: 'ਤਿੰਨ' }, { speech: 'ਚਾਰ' }] };
const estimate = { provider: 'sarvam', model: 'bulbul:v3', characters: 12, requests: 1, estimatedInr: 0.04 };

/** A paid voice: refuses until approved, like synthesizeWithSarvam for new text */
const paidVoice = () =>
  vi.fn(async (speech: string, approved: boolean) => {
    if (!approved) throw new AppError(409, VOICE_COST_APPROVAL_REQUIRED, 'approve it', estimate);
    return { audio: `voice of: ${speech}` };
  });

describe('script reuse across the cost approval', () => {
  it('writes the script ONCE across the 409 and the approved resend', async () => {
    const generateScript = vi.fn(async () => script);
    const synthesize = paidVoice();

    // 1) first request: stops for approval and hands back the estimate, the script and a draft id
    const first = await prepareVoiceover({ scope, generateScript, synthesize }).catch((e) => e);
    expect(first).toBeInstanceOf(AppError);
    expect(first.statusCode).toBe(409);
    expect(first.code).toBe(VOICE_COST_APPROVAL_REQUIRED);
    expect(first.details).toMatchObject({
      characters: 12,
      model: 'bulbul:v3',
      estimatedInr: 0.04,
      scriptText: 'ਇੱਕ. ਦੋ. ਤਿੰਨ. ਚਾਰ',
      script,
    });
    expect(typeof first.details.scriptDraftId).toBe('string');
    expect(generateScript).toHaveBeenCalledTimes(1);

    // 2) approved resend with the draft id: same script, no new script request
    const done = await prepareVoiceover({
      scope,
      scriptDraftId: first.details.scriptDraftId,
      approved: true,
      generateScript,
      synthesize,
    });
    expect(generateScript).toHaveBeenCalledTimes(1);
    expect(done.script).toEqual(script);
    expect(done.voiceover.audio).toBe('voice of: ਇੱਕ. ਦੋ. ਤਿੰਨ. ਚਾਰ');
    // the voice that was made is the text that was shown for approval
    expect(done.speech).toBe(first.details.scriptText);
  });

  it('a draft is used once: after success the id is gone, and it does not silently write a new script', async () => {
    const generateScript = vi.fn(async () => script);
    const synthesize = paidVoice();
    const first = await prepareVoiceover({ scope, generateScript, synthesize }).catch((e) => e);
    const id = first.details.scriptDraftId;
    await prepareVoiceover({ scope, scriptDraftId: id, approved: true, generateScript, synthesize });

    const again = await prepareVoiceover({ scope, scriptDraftId: id, approved: true, generateScript, synthesize }).catch((e) => e);
    expect(again.statusCode).toBe(410);
    expect(again.code).toBe('SCRIPT_DRAFT_EXPIRED');
    expect(generateScript).toHaveBeenCalledTimes(1);
  });

  it('sending the draft id without approval asks again with the SAME draft', async () => {
    const generateScript = vi.fn(async () => script);
    const synthesize = paidVoice();
    const first = await prepareVoiceover({ scope, generateScript, synthesize }).catch((e) => e);
    const second = await prepareVoiceover({ scope, scriptDraftId: first.details.scriptDraftId, generateScript, synthesize }).catch((e) => e);
    expect(second.code).toBe(VOICE_COST_APPROVAL_REQUIRED);
    expect(second.details.scriptDraftId).toBe(first.details.scriptDraftId);
    expect(generateScript).toHaveBeenCalledTimes(1);
  });

  it('free or cached voices go straight through with no draft', async () => {
    const generateScript = vi.fn(async () => script);
    const synthesize = vi.fn(async (speech: string) => ({ audio: speech }));
    const result = await prepareVoiceover({ scope, generateScript, synthesize });
    expect(result.voiceover.audio).toBe('ਇੱਕ. ਦੋ. ਤਿੰਨ. ਚਾਰ');
    expect(generateScript).toHaveBeenCalledTimes(1);
  });

  it('other voice errors pass through unchanged', async () => {
    const boom = new AppError(502, 'VOICEOVER_FAILED', 'down');
    await expect(
      prepareVoiceover({ scope, generateScript: async () => script, synthesize: async () => Promise.reject(boom) })
    ).rejects.toBe(boom);
  });
});

describe('script drafts', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('only match the same organization, project, unit and language', () => {
    const id = saveScriptDraft(scope, script);
    expect(getScriptDraft(id, scope)).toEqual(script);
    expect(getScriptDraft(id, { ...scope, organizationId: 'other-org' })).toBeNull();
    expect(getScriptDraft(id, { ...scope, projectId: 'other' })).toBeNull();
    expect(getScriptDraft(id, { ...scope, unitId: 'u1' })).toBeNull();
    expect(getScriptDraft(id, { ...scope, language: 'Hindi' })).toBeNull();
    expect(getScriptDraft('does-not-exist', scope)).toBeNull();
  });

  it('expire after 20 minutes', () => {
    const t0 = 1_000_000;
    const id = saveScriptDraft(scope, script, t0);
    expect(getScriptDraft(id, scope, t0 + SCRIPT_DRAFT_TTL_MS - 1)).toEqual(script);
    expect(getScriptDraft(id, scope, t0 + SCRIPT_DRAFT_TTL_MS)).toBeNull();
  });

  it('an unknown or foreign draft id gives a clear 410 and writes no new script', async () => {
    const generateScript = vi.fn(async () => script);
    const err = await prepareVoiceover({
      scope: { ...scope, organizationId: 'someone-else' },
      scriptDraftId: saveScriptDraft(scope, script),
      approved: true,
      generateScript,
      synthesize: paidVoice(),
    }).catch((e) => e);
    expect(err.code).toBe('SCRIPT_DRAFT_EXPIRED');
    expect(generateScript).not.toHaveBeenCalled();
  });
});
