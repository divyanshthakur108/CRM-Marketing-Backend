/**
 * Suggests the scenes of a property reel from what the app already knows about each file (its knowledge card:
 * which room, how good) and, when measured, how sharp and steady the footage is. Rules only: no AI request,
 * no cost. Originals are never changed or deleted, and the user can change everything.
 *
 * With a narration: one scene per spoken line, showing what that line is about.
 * Without: outside → location map → entrance → living → dining → kitchen → bedroom → bathroom → balcony
 * → amenities → outside again for the closing card.
 */
import { bestWindow, sameFootage, type FootageReport } from './footage.js';
import { topics, type Topic } from './narration.js';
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

export interface PlanOptions {
  /** The lines of the narration the reel will use */
  lines?: string[];
  /** Footage measurements by asset id */
  footage?: Map<string, FootageReport>;
}

const OUTSIDE = ['EXTERIOR_ELEVATION', 'AERIAL'];
const INSIDE = ['ENTRANCE_LOBBY', 'LIVING', 'DINING', 'KITCHEN', 'BEDROOM', 'BATHROOM', 'BALCONY_TERRACE', 'STAIRCASE', 'AMENITY'];
/** The camera move that suits each kind of shot: walk in through a door, glide along a room, move in on details */
const MOVE: Record<string, PlannedScene['motion']> = {
  EXTERIOR_ELEVATION: 'tilt', AERIAL: 'pull', ENTRANCE_LOBBY: 'push', LIVING: 'drift', DINING: 'drift', KITCHEN: 'drift',
  BEDROOM: 'pull', BATHROOM: 'push', BALCONY_TERRACE: 'push', STAIRCASE: 'tilt', AMENITY: 'drift',
};

interface Room {
  topic: Topic;
  space?: string;
  label: string;
  /** words in the project's highlights that make this room's caption */
  about: RegExp;
  /** words in a shot's description that show the topic even when the shot is filed under another room */
  shows?: RegExp;
}

const TOUR: Room[] = [
  { topic: 'entrance', space: 'ENTRANCE_LOBBY', label: 'Entrance', about: /entrance|lobby/i },
  { topic: 'living', space: 'LIVING', label: 'Living room', about: /living/i },
  { topic: 'dining', space: 'DINING', label: 'Dining', about: /dining/i },
  { topic: 'kitchen', space: 'KITCHEN', label: 'Kitchen', about: /kitchen/i },
  { topic: 'bedroom', space: 'BEDROOM', label: 'Bedroom', about: /bedroom/i },
  { topic: 'bathroom', space: 'BATHROOM', label: 'Bathroom', about: /bath/i },
  { topic: 'balcony', space: 'BALCONY_TERRACE', label: 'Balcony', about: /balcon|terrace/i, shows: /balcony/i },
];
const AMENITY_ROOM: Room = { topic: 'general', space: 'AMENITY', label: 'Amenities', about: /club|gym|garden|pool|play/i };
const LIGHT: Room = { topic: 'light', label: 'Natural light', about: /light|ventilation/i, shows: /terrace|sunlight|daylight|natural light|large windows?|open sky/i };

interface Candidate {
  asset: PlanAsset;
  space: string;
  description: string;
  title: string;
  /** the part of the file the AI liked */
  from: number;
  to: number;
  seconds: number;
  score: number;
}

/** The AI sometimes files an office-furnished room as a bedroom or living room. Its own description gives it away */
const mislabelled = (space: string, description = '') => ['BEDROOM', 'LIVING', 'DINING'].includes(space) && /\boffice\b/i.test(description);

/** A shot that shows only a small part of the room: the ceiling, or hands opening a cupboard */
const partOnly = (description = '') => /across the ceiling|ceiling and upper walls|close[- ]up|person opens [^.]*(cabinet|drawer|cupboard)/i.test(description);

type Shot = { space?: string; description?: string; title?: string; keep?: boolean; bestStart?: number; bestEnd?: number; hookScore?: number; quality?: { score?: number } };
type Card = { space?: string; description?: string; title?: string; sourceType?: string; quality?: { score?: number }; shots?: Shot[] };

function candidates(assets: PlanAsset[], footage?: Map<string, FootageReport>): Candidate[] {
  const out: Candidate[] = [];
  for (const asset of assets) {
    const card = asset.knowledge as Card | undefined;
    if (asset.status !== 'DONE' || !card) continue;
    if (card.sourceType === 'GRAPHIC_OR_BROCHURE' || card.sourceType === 'SCREENSHOT' || card.sourceType === 'SCREEN_RECORDING') continue;
    const measured = footage?.get(String(asset._id));
    const penalty = (measured?.blurry ? 4 : 0) + (measured?.shaky ? 1.5 : 0);
    if (asset.kind === 'image') {
      if (card.space && !mislabelled(card.space, card.description)) {
        const seen = measured ? 6 * bestWindow(measured, 0, 0.25, 0.25).score : 0;
        out.push({ asset, space: card.space, description: card.description || '', title: card.title || '', from: 0, to: 3.5, seconds: 3.5, score: (card.quality?.score ?? 3) * 2 + seen - penalty });
      }
      continue;
    }
    for (const shot of card.shots || []) {
      if (shot.keep === false || !shot.space || mislabelled(shot.space, shot.description)) continue;
      const from = Math.max(0, shot.bestStart ?? 0);
      const to = shot.bestEnd ?? from + 4;
      const seconds = Math.min(4.5, Math.max(3, to - from));
      const seen = measured ? 6 * bestWindow(measured, from, to, Math.min(3, seconds)).score : 0;
      const small = partOnly(shot.description) ? 6 : 0;
      out.push({
        asset,
        space: shot.space,
        description: shot.description || '',
        title: card.title || shot.title || '',
        from,
        to,
        seconds,
        score: (shot.quality?.score ?? 3) * 2 + (shot.hookScore ?? 0) / 2 + seen - penalty - small,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

export function autoPlan(
  project: { brief?: Record<string, unknown>; places?: Array<{ name?: string; distance?: { value?: number; unit?: string } }> },
  assets: PlanAsset[],
  animated: boolean,
  options: PlanOptions = {}
): { scenes: PlannedScene[]; notes: string[] } {
  const { footage, lines } = options;
  const all = candidates(assets, footage);
  const used: Candidate[] = [];
  const copyOf = (a: Candidate, b: Candidate) =>
    (a.asset.sha256 && a.asset.sha256 === b.asset.sha256) || sameFootage(footage?.get(String(a.asset._id)), footage?.get(String(b.asset._id)));
  // each file once; a second copy of the same video may still give a different room, never the same moment
  const clash = (a: Candidate, b: Candidate) => String(a.asset._id) === String(b.asset._id) || (copyOf(a, b) && a.from < b.to && b.from < a.to);
  const free = (c: Candidate) => !used.some((u) => clash(c, u));
  const take = (match: (c: Candidate) => boolean, rank: (c: Candidate) => number = (c) => c.score): Candidate | undefined => {
    const c = all.filter((x) => free(x) && match(x)).sort((a, b) => rank(b) - rank(a))[0];
    if (c) used.push(c);
    return c;
  };

  const brief = (project.brief || {}) as { highlights?: string[]; configurations?: string[]; price?: string };
  const caption = (about: RegExp) => {
    const said = (brief.highlights || []).find((h) => about.test(h) && h.length <= 60);
    if (!said) return '';
    const words = said.trim().split(/\s+/);
    words[words.length - 1] = `*${words[words.length - 1]}*`;
    return words.join(' ');
  };
  const homes = () => {
    const sizes = (brief.configurations || []).map((c) => /^(\d+(?:\.\d+)?)\s*BHK$/i.exec(c.trim())?.[1]).filter(Boolean);
    return sizes.length ? `*${sizes.join(' & ')} BHK* homes` : '';
  };

  let last: PlannedScene['motion'] | undefined;
  /** never the same move twice in a row */
  const moveFor = (space: string) => {
    const wanted = MOVE[space] || 'push';
    last = wanted !== last ? wanted : wanted === 'push' ? 'pull' : 'push';
    return last;
  };
  /** `shown` = picked because its description shows the topic: keep the AI's start, where that is in the picture */
  const media = (c: Candidate, label: string, text: string, seconds = c.seconds, shown = false): PlannedScene => {
    const measured = footage?.get(String(c.asset._id));
    const start = measured && !shown && c.asset.kind === 'video' ? bestWindow(measured, c.from, c.to, Math.min(2.5, seconds)).start : c.from;
    return {
      kind: 'media',
      assetId: String(c.asset._id),
      source: c.asset.cleaned?.status === 'APPROVED' ? 'cleaned' : 'original',
      startSeconds: Math.round(start * 10) / 10,
      durationSeconds: Math.round(seconds * 2) / 2,
      motion: moveFor(c.space),
      label,
      caption: text,
    };
  };
  const drawn = (kind: 'map' | 'amenities', seconds: number, placeIds?: string[]): PlannedScene => ({
    kind, placeIds, source: 'original', startSeconds: 0, durationSeconds: seconds, motion: 'push', label: '', caption: '',
  });
  const places = (animated ? placeNames(project) : placeOptions(project)).slice(0, animated ? 5 : 6);
  const hasAmenities = animated && factSet(project).amenities.length > 0;
  const mapScene = () => drawn('map', 7, places.map((p) => p.id));

  const isOutside = (c: Candidate) => OUTSIDE.includes(c.space);
  const opening = take(isOutside) ?? take(() => true);
  if (!opening) return { scenes: [], notes: ['No photo or video has been read by the AI yet, so there is nothing to arrange.'] };
  // a different-looking outside shot for the end, if there is one
  const closing = take((c) => isOutside(c) && c.title !== opening.title) ?? take(isOutside);

  // "large windows" on an outside wall is not a bright room: descriptions only count for indoor and terrace shots
  const shows = (room: Room, c: Candidate) => INSIDE.includes(c.space) && Boolean(room.shows?.test(c.description));
  const inRoom = (room: Room) => (c: Candidate) => c.space === room.space || shows(room, c);
  // a shot that really shows the thing named ("a balcony") beats one only filed near it (a terrace)
  const rankFor = (room: Room) => (c: Candidate) => c.score + (shows(room, c) ? 8 : 0);
  /**
   * One different clip per room, filling as many rooms as possible and then taking the best clips. All
   * combinations are tried (a few rooms, a few clips each), so a long walkthrough is not used up on a room
   * that has its own clip. A room named by the voice matters more than the general "natural light".
   */
  const pickRooms = (wanted: Room[]) => {
    const choices = wanted.map((room) => {
      const rank = rankFor(room);
      const best: Candidate[] = [];
      for (const c of all.filter((x) => free(x) && inRoom(room)(x)).sort((a, b) => rank(b) - rank(a))) {
        if (best.length < 6 && !best.some((o) => String(o.asset._id) === String(c.asset._id))) best.push(c);
      }
      return { room, best, rank };
    });
    let top: Array<Candidate | undefined> = [];
    let topValue = -Infinity;
    const chosen: Array<Candidate | undefined> = [];
    const search = (i: number, value: number) => {
      if (value + (choices.length - i) * 200 <= topValue) return;
      if (i === choices.length) {
        topValue = value;
        top = [...chosen];
        return;
      }
      const { room, best, rank } = choices[i];
      for (const c of best) {
        if (chosen.some((o) => o && clash(c, o))) continue;
        chosen[i] = c;
        search(i + 1, value + (room.topic === 'light' ? 60 : 100) + rank(c));
      }
      chosen[i] = undefined;
      search(i + 1, value);
    };
    search(0, 0);
    const picked = new Map<Topic, { c: Candidate; shown: boolean }>();
    choices.forEach(({ room }, i) => {
      const c = top[i];
      if (!c) return;
      used.push(c);
      picked.set(room.topic, { c, shown: room.space !== undefined && c.space !== room.space });
    });
    return picked;
  };

  const notes: string[] = [];
  if (footage?.size) {
    const measured = [...footage.values()];
    const blurry = measured.filter((m) => m.blurry).length;
    const shaky = measured.filter((m) => m.shaky).length;
    const copies = measured.filter((m, i) => measured.slice(0, i).some((o) => sameFootage(m, o))).length;
    const found = [blurry && `${blurry} blurry`, shaky && `${shaky} shaky`, copies && `${copies} duplicate`].filter(Boolean);
    if (found.length) notes.push(`Checked ${measured.length} files: ${found.join(', ')}. Better ones were chosen first; nothing was deleted.`);
  }
  if (brief.price) notes.push('A price screen is not added automatically. Add it yourself after checking the price.');

  if (lines && lines.length >= 2) {
    const wanted = topics(lines);
    const rooms = pickRooms([...TOUR, LIGHT].filter((r) => wanted.includes(r.topic)));
    const missing: string[] = [];
    let mapUsed = false;
    let amenitiesUsed = false;
    const anyInside = () => take((c) => INSIDE.includes(c.space)) ?? take(() => true);
    const scenes: PlannedScene[] = [];
    for (const [i, topic] of wanted.entries()) {
      if (i === 0) {
        scenes.push(media(opening, '', '', 5));
        continue;
      }
      if (i === wanted.length - 1) {
        const end = closing ?? anyInside() ?? opening;
        scenes.push(media(end, '', '', 6));
        continue;
      }
      if (topic === 'map' && places.length && !mapUsed) {
        mapUsed = true;
        scenes.push(mapScene());
        continue;
      }
      if (topic === 'amenities' && hasAmenities && !amenitiesUsed) {
        amenitiesUsed = true;
        scenes.push(drawn('amenities', 6));
        continue;
      }
      const room = [...TOUR, LIGHT].find((r) => r.topic === topic);
      const match = rooms.get(topic);
      if (room && match) {
        rooms.delete(topic);
        scenes.push(media(match.c, room.label, caption(room.about), 3.5, match.shown));
        continue;
      }
      if (topic === 'homes') {
        const entrance = take((c) => c.space === 'ENTRANCE_LOBBY') ?? take(isOutside) ?? anyInside();
        if (entrance) scenes.push(media(entrance, entrance.space === 'ENTRANCE_LOBBY' ? 'Entrance' : '', homes(), 3.5));
        continue;
      }
      if (room) missing.push(room.label.toLowerCase());
      const other = topic === 'exterior' ? take(isOutside) ?? anyInside() : anyInside();
      // never put a room's name on a shot of something else
      if (other) scenes.push(media(other, '', '', 3.5));
    }
    if (scenes.length < wanted.length) notes.unshift(`Only ${scenes.length} different clips for ${wanted.length} spoken lines. Add more footage so the voice and pictures can line up.`);
    if (missing.length) notes.unshift(`No clip shows: ${missing.join(', ')}. Another shot is used for that line.`);
    return { scenes, notes };
  }

  const rooms = pickRooms(TOUR);
  const amenity = pickRooms([AMENITY_ROOM]).get('general');
  const end = closing ?? take(() => true);
  const scenes: PlannedScene[] = [media(opening, '', '', 5)];
  if (places.length) scenes.push(mapScene());
  for (const room of TOUR) {
    const m = rooms.get(room.topic);
    if (m) scenes.push(media(m.c, room.label, caption(room.about), m.c.seconds, m.shown));
  }
  if (amenity) scenes.push(media(amenity.c, AMENITY_ROOM.label, caption(AMENITY_ROOM.about)));
  if (hasAmenities) scenes.push(drawn('amenities', 6));
  if (end) scenes.push(media(end, '', '', 6));
  else while (scenes.length > 1 && scenes[scenes.length - 1].kind !== 'media') scenes.pop();

  const missing = TOUR.filter((r) => !rooms.has(r.topic) && ['living', 'kitchen', 'bedroom', 'bathroom'].includes(r.topic)).map((r) => r.label.toLowerCase());
  if (missing.length) notes.unshift(`No file was found for: ${missing.join(', ')}.`);
  return { scenes, notes };
}
