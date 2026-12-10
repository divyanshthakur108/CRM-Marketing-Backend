/**
 * Suggests a scene order for a property reel from what the app already knows about each file
 * (its knowledge card: which room, how good). Rules only: no AI request, no cost. The user can change everything.
 * Order: outside → location map → entrance → living → dining → kitchen → bedroom → bathroom → balcony
 * → amenities → outside again for the closing card.
 */
import { factSet, placeNames, placeOptions } from './synth.js';

export interface PlanAsset {
  _id: unknown;
  kind: 'image' | 'video';
  status: string;
  sha256?: string;
  knowledge?: unknown;
  cleaned?: { status?: string };
}

export interface PlannedScene {
  kind: 'media' | 'map' | 'amenities';
  assetId?: string;
  placeIds?: string[];
  source: 'original' | 'cleaned';
  startSeconds: number;
  durationSeconds: number;
  motion: 'push' | 'pull' | 'drift' | 'tilt';
  label: string;
  caption: string;
}

const OUTSIDE = ['EXTERIOR_ELEVATION', 'AERIAL'];
const TOUR: Array<{ space: string; label: string; about: RegExp }> = [
  { space: 'ENTRANCE_LOBBY', label: 'Entrance', about: /entrance|lobby/i },
  { space: 'LIVING', label: 'Living room', about: /living/i },
  { space: 'DINING', label: 'Dining', about: /dining/i },
  { space: 'KITCHEN', label: 'Kitchen', about: /kitchen/i },
  { space: 'BEDROOM', label: 'Bedroom', about: /bedroom/i },
  { space: 'BATHROOM', label: 'Bathroom', about: /bath/i },
  { space: 'BALCONY_TERRACE', label: 'Balcony', about: /balcon|terrace/i },
  { space: 'AMENITY', label: 'Amenities', about: /club|gym|garden|pool|play/i },
];
const MOTIONS = ['push', 'drift', 'pull', 'tilt'] as const;

interface Candidate {
  asset: PlanAsset;
  space: string;
  title: string;
  start: number;
  seconds: number;
  score: number;
}

/** The AI sometimes files an office-furnished room as a bedroom. Its own description gives it away */
const mislabelled = (space: string, description = '') => space === 'BEDROOM' && /\boffice\b/i.test(description);

type Shot = { space?: string; description?: string; title?: string; keep?: boolean; bestStart?: number; bestEnd?: number; hookScore?: number; quality?: { score?: number } };
type Card = { space?: string; description?: string; title?: string; sourceType?: string; quality?: { score?: number }; shots?: Shot[] };

function candidates(assets: PlanAsset[]): Candidate[] {
  const out: Candidate[] = [];
  for (const asset of assets) {
    const card = asset.knowledge as Card | undefined;
    if (asset.status !== 'DONE' || !card) continue;
    if (card.sourceType === 'GRAPHIC_OR_BROCHURE' || card.sourceType === 'SCREENSHOT' || card.sourceType === 'SCREEN_RECORDING') continue;
    if (asset.kind === 'image') {
      if (card.space && !mislabelled(card.space, card.description)) out.push({ asset, space: card.space, title: card.title || '', start: 0, seconds: 3.5, score: card.quality?.score ?? 3 });
      continue;
    }
    for (const shot of card.shots || []) {
      if (shot.keep === false || !shot.space || mislabelled(shot.space, shot.description)) continue;
      const start = Math.max(0, shot.bestStart ?? 0);
      const best = (shot.bestEnd ?? start + 4) - start;
      out.push({
        asset,
        space: shot.space,
        title: card.title || shot.title || '',
        start,
        seconds: Math.min(4.5, Math.max(3, best)),
        score: (shot.quality?.score ?? 3) * 2 + (shot.hookScore ?? 0) / 2,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

export function autoPlan(
  project: { brief?: Record<string, unknown>; places?: Array<{ name?: string; distance?: { value?: number; unit?: string } }> },
  assets: PlanAsset[],
  animated: boolean
): { scenes: PlannedScene[]; notes: string[] } {
  const all = candidates(assets);
  const usedAssets = new Set<string>();
  const usedFiles = new Set<string>();
  const free = (c: Candidate) => !usedAssets.has(String(c.asset._id)) && !(c.asset.sha256 && usedFiles.has(c.asset.sha256));
  const take = (match: (c: Candidate) => boolean): Candidate | undefined => {
    const c = all.find((x) => free(x) && match(x));
    if (c) {
      usedAssets.add(String(c.asset._id));
      if (c.asset.sha256) usedFiles.add(c.asset.sha256);
    }
    return c;
  };

  const isOutside = (c: Candidate) => OUTSIDE.includes(c.space);
  const opening = take(isOutside) ?? take(() => true);
  if (!opening) return { scenes: [], notes: ['No photo or video has been read by the AI yet, so there is nothing to arrange.'] };
  // a different-looking outside shot for the end, if there is one
  const closing = take((c) => isOutside(c) && c.title !== opening.title) ?? take(isOutside);

  // rooms with the fewest files choose first, so a long walkthrough is not used up on a room that has its own clip
  const options = (space: string) => new Set(all.filter((c) => c.space === space).map((c) => String(c.asset._id))).size;
  const rooms = new Map<string, Candidate>();
  for (const room of [...TOUR].sort((a, b) => options(a.space) - options(b.space))) {
    const c = take((x) => x.space === room.space);
    if (c) rooms.set(room.space, c);
  }
  const end = closing ?? take(() => true);

  const brief = (project.brief || {}) as { highlights?: string[] };
  const caption = (about: RegExp) => {
    const said = (brief.highlights || []).find((h) => about.test(h) && h.length <= 60);
    if (!said) return '';
    const words = said.trim().split(/\s+/);
    words[words.length - 1] = `*${words[words.length - 1]}*`;
    return words.join(' ');
  };
  let n = 0;
  const media = (c: Candidate, label: string, text: string, seconds = c.seconds): PlannedScene => ({
    kind: 'media',
    assetId: String(c.asset._id),
    source: c.asset.cleaned?.status === 'APPROVED' ? 'cleaned' : 'original',
    startSeconds: Math.round(c.start * 10) / 10,
    durationSeconds: Math.round(seconds * 2) / 2,
    motion: MOTIONS[n++ % MOTIONS.length],
    label,
    caption: text,
  });
  const drawn = (kind: 'map' | 'amenities', seconds: number, placeIds?: string[]): PlannedScene => ({
    kind, placeIds, source: 'original', startSeconds: 0, durationSeconds: seconds, motion: 'push', label: '', caption: '',
  });

  const scenes: PlannedScene[] = [media(opening, '', '', 5)];
  const places = (animated ? placeNames(project) : placeOptions(project)).slice(0, animated ? 5 : 6);
  if (places.length) scenes.push(drawn('map', 7, places.map((p) => p.id)));
  for (const room of TOUR) {
    const c = rooms.get(room.space);
    if (c) scenes.push(media(c, room.label, caption(room.about)));
  }
  if (animated && factSet(project).amenities.length) scenes.push(drawn('amenities', 6));
  if (end) scenes.push(media(end, '', '', 6));
  else while (scenes.length > 1 && scenes[scenes.length - 1].kind !== 'media') scenes.pop();

  const missing = TOUR.filter((r) => !rooms.has(r.space) && ['LIVING', 'KITCHEN', 'BEDROOM', 'BATHROOM'].includes(r.space)).map((r) => r.label.toLowerCase());
  const notes = missing.length ? [`No file was found for: ${missing.join(', ')}.`] : [];
  if ((project.brief as { price?: string } | undefined)?.price) notes.push('A price screen is not added automatically. Add it yourself after checking the price.');
  return { scenes, notes };
}
