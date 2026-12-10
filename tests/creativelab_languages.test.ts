import { describe, it, expect } from 'vitest';
import { buildVoicePrompt } from '../src/modules/creativelab/studio/voice.js';
import { narrationDraft, type SceneRole } from '../src/modules/creativelab/studio/synth.js';
import { buildAss } from '../src/modules/creativelab/studio/reel.js';

const brief = { projectName: 'Royal Green Heights', locality: 'Sector 117', city: 'Mohali', configurations: ['3 BHK', '4 BHK'], amenities: ['Gym', 'Clubhouse'], towersOrBlocks: '2', nearby: [{ name: 'Airport', distance: '13 km' }] };
const roles: SceneRole[] = [{ kind: 'media' }, { kind: 'media' }, { kind: 'facts' }, { kind: 'media' }, { kind: 'media' }];
const devanagari = /[ऀ-ॣ०-ॿ]/;
const gurmukhi = /[਀-੿]/;

describe('Studio languages', () => {
  it('asks the voice to read in the chosen language', () => {
    const lines = [{ text: 'x' }];
    expect(buildVoicePrompt(lines, 'normal')).toContain('Punjabi transcript');
    expect(buildVoicePrompt(lines, 'normal', 'hi')).toContain('Hindi transcript');
    expect(buildVoicePrompt(lines, 'normal', 'hi')).not.toContain('Punjabi');
    expect(buildVoicePrompt(lines, 'normal', 'en')).toContain('Indian English');
  });

  it('drafts Hindi lines from the same facts', () => {
    const lines = narrationDraft({ brief }, roles, 'hi');
    expect(lines).toHaveLength(roles.length);
    expect(lines[0].text).toContain('Royal Green Heights');
    for (const l of lines.filter((x) => x.text)) {
      expect(l.text).toMatch(devanagari);
      expect(l.text).not.toMatch(gurmukhi);
    }
  });

  it('drafts English lines with no Indian script', () => {
    const lines = narrationDraft({ brief }, roles, 'en');
    expect(lines[0].text).toBe('Presenting Royal Green Heights, a residential apartment project in Sector 117, Mohali.');
    for (const l of lines) expect(l.text).not.toMatch(/[ऀ-੿]/);
  });

  it('still says nothing when there are no facts', () => {
    for (const language of ['pa', 'hi', 'en'] as const) {
      expect(narrationDraft({ brief: {} }, [{ kind: 'facts' }], language)[0].text).toBe('');
    }
  });

  it('draws Hindi and Punjabi captions with a font that has those letters', () => {
    const ass = buildAss({ title: 'T', template: 'dark-gold', scenes: [{ caption: 'यह *रसोई* ਹੈ' }], timed: [{ start: 0, visible: 6, len: 6 }], captions: true, hasVoice: false, lead: 0.35 });
    expect(ass).toContain('\\fnNoto Sans Devanagari');
    expect(ass).toContain('\\fnNoto Sans Gurmukhi');
  });
});
