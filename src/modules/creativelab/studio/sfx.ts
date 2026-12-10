/**
 * Quiet sound effects for animated reels, made by ffmpeg itself (no sound files, so nothing to license):
 * a soft whoosh into each scene, a small pop for list items, a chime on the closing card.
 */
import { runFfmpeg } from '../../../utils/ffmpeg.js';

export type CueKind = 'whoosh' | 'pop' | 'chime';
export interface Cue {
  kind: CueKind;
  at: number;
}

const SOUND: Record<CueKind, { source: string; volume: number }> = {
  whoosh: { source: 'anoisesrc=d=0.5:c=pink:a=0.6:r=48000:seed=7,bandpass=f=900:width_type=h:w=1100,afade=t=in:d=0.28,afade=t=out:st=0.28:d=0.22', volume: 0.22 },
  pop: { source: 'sine=f=620:d=0.09:r=48000,afade=t=out:st=0.01:d=0.08', volume: 0.5 },
  chime: { source: 'sine=f=880:d=1.1:r=48000,afade=t=in:d=0.02,afade=t=out:st=0.05:d=1.05', volume: 0.35 },
};

export function sfxCues(scenes: Array<{ kind?: string; places?: unknown[]; items?: unknown[] }>, timed: Array<{ start: number; visible: number }>): Cue[] {
  const cues: Cue[] = [];
  scenes.forEach((s, i) => {
    const { start, visible } = timed[i];
    const last = i === scenes.length - 1 && i > 0;
    if (i > 0) cues.push({ kind: 'whoosh', at: Math.max(0, start - 0.15) });
    if (last) cues.push({ kind: 'chime', at: start + 1.3 });
    // one pop as each place or amenity appears (frames match the template: 30 per second)
    const list =
      s.kind === 'map' ? { n: s.places?.length || 0, first: 44 / 30, gap: 12 / 30 }
      : s.kind === 'amenities' ? { n: s.items?.length || 0, first: 22 / 30, gap: 9 / 30 }
      : null;
    if (list) {
      for (let k = 0; k < list.n; k++) {
        if (list.first + k * list.gap < visible) cues.push({ kind: 'pop', at: start + list.first + k * list.gap });
      }
    }
  });
  return cues;
}

/** One stereo track as long as the reel with every cue on it */
export async function writeSfxTrack(cues: Cue[], total: number, out: string): Promise<void> {
  const parts = cues.map((c, i) => `${SOUND[c.kind].source},volume=${SOUND[c.kind].volume},adelay=${Math.round(c.at * 1000)}:all=1[c${i}]`);
  const mix = cues.length > 1 ? `${cues.map((_, i) => `[c${i}]`).join('')}amix=inputs=${cues.length}:dropout_transition=0:normalize=0,` : '[c0]';
  const graph = [...parts, `${mix}aformat=channel_layouts=stereo,apad[a]`].join(';');
  await runFfmpeg(['-y', '-filter_complex', graph, '-map', '[a]', '-t', total.toFixed(3), '-ar', '48000', out]);
}
