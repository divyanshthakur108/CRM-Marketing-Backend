import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import sharp from 'sharp';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError.js';
import { logger } from '../../../config/logger.js';
import { escapeFilterPath, probeMedia, runFfmpeg } from '../../../utils/ffmpeg.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { BrandProfile } from '../../../models/BrandProfile.js';
import { Organization } from '../../../models/Organization.js';
import { CreativeLabAsset, CreativeLabProject } from '../model.js';
import { tenantFolder } from '../tenantGuard.js';
import { reelAudioGraph, resolveReelMusic } from './music.js';
import { checkReel } from './quality.js';
import { detectPauses, matchLines, retimeVoice, timeScenes, type Span } from './voiceSync.js';
import { musicTrimArgs } from '../../videolab/ffmpegRenderer.js';
import { fontForText } from '../../videolab/ass.js';
import { factSet, factsFrameSvg, mapFrameSvg, placeNames, placeOptions, writeFrames } from './synth.js';
import { animatedAvailable, renderAnimated, type AnimatedInput } from './animated.js';
import { sfxCues, writeSfxTrack } from './sfx.js';
import { CreativeLabReel, CreativeLabVoice, ICreativeLabReel, IReelScene } from './model.js';

/**
 * Reel builder (Creative Lab): real footage and approved photos, one template look, camera moves,
 * cross-fades, animated captions and an optional approved voice, rendered with ffmpeg on this machine.
 * Ported from the hand-run "Reel G" and "dark-and-gold" scripts, now driven by the files picked on the page.
 * Nothing here calls a paid service.
 */
export const FPS = 24;
export const XFADE = 0.6;
export const MIN_SCENE_SECONDS = 2;
/** Drawn scenes need time for their animation to play */
export const MIN_MAP_SECONDS = 6;
export const MIN_FACTS_SECONDS = 4;
export const MIN_AMENITIES_SECONDS = 5;
export const MIN_PRICE_SECONDS = 4;
const DRAWN_MINIMUM: Record<string, number> = { map: MIN_MAP_SECONDS, facts: MIN_FACTS_SECONDS, amenities: MIN_AMENITIES_SECONDS, price: MIN_PRICE_SECONDS };
const isDrawnKind = (kind?: string) => Boolean(kind && DRAWN_MINIMUM[kind]);
const minSeconds = (kind?: string) => (kind && DRAWN_MINIMUM[kind]) || MIN_SCENE_SECONDS;
const XFADE_NAME: Record<NonNullable<ICreativeLabReel['transition']>, string> = { fade: 'fade', wipe: 'smoothleft', reveal: 'circleopen', blur: 'hblur' };
const DEFAULT_ACCENT = '#E0B44D';
export const MAX_SCENES = 14;
const SLOW_GOLD = 1.25; // 30 fps footage shown at 24 fps: every real frame, calmer pace
const GOLD = '&H6FC9EE&';
const FONTS_DIR = path.resolve(process.cwd(), 'assets', 'fonts');

export type Motion = IReelScene['motion'];
const MOTION: Record<Motion, [string, string, string]> = {
  push: ['1.000+0.045*P', '0.5', '0.5'],
  pull: ['1.045-0.045*P', '0.5', '0.5'],
  drift: ['1.035', '0.15+0.7*P', '0.5'],
  tilt: ['1.040', '0.5', '0.85-0.7*P'],
};
const GRADE: Record<ICreativeLabReel['template'], string> = {
  'dark-gold':
    'eq=contrast=1.10:saturation=1.00:gamma=1.14:brightness=0.008,colorbalance=rs=0.015:bs=-0.035:rm=0.045:gm=0.008:bm=-0.05:rh=0.05:gh=0.018:bh=-0.055,vignette=angle=PI/6.5',
  clean: 'eq=contrast=1.04:saturation=1.04:gamma=1.04',
};

// ── pure helpers (tested without ffmpeg) ──────────────────────────────────────

export interface CaptionWord {
  text: string;
  key: boolean;
}

/** "Khulla kamra, te *unit.*" → words, the starred word is the gold keyword */
export function parseCaption(caption: string): CaptionWord[] {
  return caption
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => ({ text: token.replace(/\*/g, ''), key: token.includes('*') }));
}

/** Groups words into pages of up to 3 short lines; a keyword stands on its own line */
export function pageWords(words: CaptionWord[]): CaptionWord[][][] {
  const lines: CaptionWord[][] = [];
  let cur: CaptionWord[] = [];
  for (const w of words) {
    if (w.key) {
      if (cur.length) lines.push(cur);
      lines.push([w]);
      cur = [];
      continue;
    }
    if (cur.length && [...cur, w].map((x) => x.text).join(' ').length > 25) {
      lines.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) lines.push(cur);
  const pages: CaptionWord[][][] = [];
  const key = lines.findIndex((l) => l[0].key);
  const first = lines.length > 3 && key >= 2 ? key : 3;
  pages.push(lines.slice(0, first));
  for (let i = first; i < lines.length; i += 3) pages.push(lines.slice(i, i + 3));
  return pages.filter((p) => p.length);
}

export interface Timed {
  start: number; // when the scene starts on screen
  visible: number; // how long it stays before the next scene takes over
  len: number; // length of the rendered clip (visible + cross-fade overlap)
}

/**
 * Scene lengths. With a voice whose lines match the scenes one to one, each scene lasts as long as its line
 * (shared by characters), so the picture follows the narration. Otherwise the lengths picked on the page are used.
 * Never shorter than MIN_SCENE_SECONDS, and the last scene is stretched until the voice has finished.
 */
export function planTiming(
  scenes: Array<Pick<IReelScene, 'durationSeconds'> & { kind?: IReelScene['kind'] }>,
  voice?: { durationSeconds: number; lineChars: number[] },
  lead = 0.35,
  tail = 1.2
): { timed: Timed[]; total: number; followsVoice: boolean } {
  let visible = scenes.map((s) => Math.max(minSeconds(s.kind), s.durationSeconds));
  let followsVoice = false;
  if (voice && voice.lineChars.length === scenes.length && voice.durationSeconds > 0) {
    const chars = voice.lineChars.reduce((a, b) => a + b, 0) || 1;
    const speaking = voice.durationSeconds + lead + tail;
    visible = voice.lineChars.map((c, i) => Math.max(minSeconds(scenes[i]?.kind), (c / chars) * speaking));
    followsVoice = true;
  } else if (voice) {
    const sum = visible.reduce((a, b) => a + b, 0);
    const need = voice.durationSeconds + lead + 0.4;
    if (sum < need) visible[visible.length - 1] += need - sum;
  }
  let start = 0;
  const timed = visible.map((v, i) => {
    const t = { start, visible: v, len: v + (i + 1 < visible.length ? XFADE : 0) };
    start += v;
    return t;
  });
  return { timed, total: start, followsVoice };
}

const stamp = (t: number) => {
  const cs = Math.max(0, Math.round(t * 100));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const assText = (s: string) => s.replace(/[{}\\]/g, '').replace(/\r?\n/g, ' ');
/** Hindi and Punjabi words need their own font; Latin words keep the style's font */
const scriptTag = (word: string) => {
  const font = fontForText(word);
  return font === 'Noto Sans' ? '' : `\\fn${font}`;
};

export interface AssInput {
  title: string;
  template: ICreativeLabReel['template'];
  scenes: Array<Pick<IReelScene, 'caption' | 'label' | 'aiEnhanced'> & { kind?: IReelScene['kind'] }>;
  timed: Timed[];
  captions: boolean;
  hasVoice: boolean;
  lead: number;
  /** The client's own brand: accent colour (#RRGGBB) and company name. Missing = the standard gold, no company line. */
  brand?: { accent?: string; company?: string };
  /** Closing card details from the project: shown only when given */
  endCard?: { contact?: string; rera?: string; logo?: boolean };
  hasMap?: boolean;
  /** Credit line the music licence asks for */
  musicCredit?: string;
  /** When each scene's line is heard, measured from the recording; captions follow it */
  speech?: Span[];
}

/** #RRGGBB → ASS colour digits (BBGGRR), or null when not a valid colour */
export const hexToAss = (hex?: string): string | null => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec((hex || '').trim());
  return m ? `${m[3]}${m[2]}${m[1]}`.toUpperCase() : null;
};

/** Builds the caption and title track (ASS). Words appear one by one inside each scene; keyword in gold italic */
export function buildAss(input: AssInput): string {
  const { scenes, timed, template } = input;
  const gold = template === 'dark-gold';
  const events: string[] = [];
  const say = (from: number, to: number, style: string, text: string, layer = 1) => {
    if (to > from + 0.02) events.push(`Dialogue: ${layer},${stamp(from)},${stamp(to)},${style},,0,0,0,,${text}`);
  };
  const accent = hexToAss(input.brand?.accent);
  const keyColour = gold ? (accent ? `&H${accent}&` : GOLD) : '&HFFFFFF&';
  const accentStyle = accent ? `&H00${accent}` : '&H006FC9EE';
  const ruleStyle = accent ? `&H00${accent}` : '&H004DB4E0';

  // captions
  if (input.captions) {
    const allPages: Array<{ lines: CaptionWord[][]; shot: number; to: number; stampOf: Map<CaptionWord, number> }> = [];
    scenes.forEach((s, i) => {
      if (!s.caption?.trim()) return;
      if (s.kind === 'map' || s.kind === 'facts') return; // drawn scenes already carry their own text
      const words = parseCaption(s.caption);
      if (!words.length) return;
      const said = input.speech?.[i];
      const from = said ? said.from : timed[i].start + input.lead + 0.15;
      const until = timed[i].start + timed[i].visible - (i + 1 < scenes.length ? XFADE + 0.05 : 0.4);
      const span = said ? Math.max(0.4, Math.min(said.to, until) - from) : Math.max(0.6, until - from - 0.5);
      const times = words.map((_, k) => from + (k * span) / words.length);
      const stampOf = new Map(words.map((w, k) => [w, times[k]] as const));
      const pages = pageWords(words);
      pages.forEach((p, k) => {
        const nextFirst = pages[k + 1]?.[0]?.[0];
        allPages.push({ lines: p, shot: i, to: nextFirst ? stampOf.get(nextFirst)! : until, stampOf });
      });
    });
    allPages.forEach((p, n) => {
      const { stampOf } = p;
      const flat = p.lines.flat();
      flat.forEach((w, k) => {
        const body = p.lines
          .map((line) =>
            line
              .map((x) => {
                const j = flat.indexOf(x);
                const rest = x.key ? 6 : 0.6;
                const alpha = j > k ? '\\alpha&HFF&' : j === k ? `\\alpha&HFF&\\blur9\\t(0,190,\\alpha&H00&\\blur${rest})` : `\\alpha&H00&\\blur${rest}`;
                const script = scriptTag(x.text);
                return x.key
                  ? `{${script || '\\fnPlayfair Display\\i1\\b0'}\\fs158\\c${keyColour}\\3c&H1B7FC0&\\bord4\\shad3${alpha}}${assText(x.text)}{\\r}`
                  : `{${script}${alpha}}${assText(x.text)}{\\r}`;
              })
              .join(' ')
          )
          .join('\\N');
        say(stampOf.get(w)!, k + 1 < flat.length ? stampOf.get(flat[k + 1])! : p.to, 'Cap', `{\\pos(540,1130)}${body}`);
      });
      const next = allPages[n + 1];
      if (next && next.shot === p.shot) say(p.to - 0.4, p.to, 'Ghost', `{\\pos(540,1505)}${next.lines[0].map((x) => assText(x.text)).join(' ')}`, 0);
    });
  }

  // room labels, honesty labels, opening and end cards
  scenes.forEach((s, i) => {
    const a = timed[i].start + 0.35;
    const z = timed[i].start + timed[i].visible - 0.5;
    const last = i + 1 === scenes.length;
    if (s.label?.trim() && i > 0 && !last) {
      const title = assText(s.label.trim()).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
      say(a, z, 'Room', `{\\an7\\move(84,236,84,214,0,520)\\fad(320,220)\\blur8\\t(0,420,\\blur0.5)}${title}`);
      say(a + 0.15, z, 'Rule', `{\\an7\\pos(88,332)\\fad(100,220)\\fscx0\\t(0,600,\\fscx100)\\p1}m 0 0 l 300 0 300 4 0 4{\\p0}`);
    }
    if (s.aiEnhanced) say(timed[i].start + 0.2, timed[i].start + timed[i].visible - 0.2, 'Small', `{\\an9\\pos(1016,196)}AI-ENHANCED IMAGE`);
  });
  const title = assText(input.title);
  const first = timed[0];
  say(0.25, first.visible - 0.55, 'Head', `{\\pos(540,430)\\fad(450,250)\\blur12\\t(0,450,\\blur0.6)}${title}`);
  say(0.7, first.visible - 0.55, 'Rule', `{\\an5\\pos(540,548)\\fad(200,250)\\fscx0\\t(0,700,\\fscx100)\\p1}m 0 0 l 460 0 460 4 0 4{\\p0}`);
  const end = timed.at(-1)!;
  const notes = ['Real property footage', ...(input.hasVoice ? ['AI voice'] : []), ...(scenes.some((s) => s.aiEnhanced) ? ['AI-enhanced images'] : []), ...(input.hasMap ? ['Schematic map, not to scale'] : [])];
  if (timed.length > 1) {
    say(end.start + 0.45, end.start + end.visible, 'Head', `{\\pos(540,680)\\fad(450,0)\\fs128}${title}`);
    if (input.brand?.company?.trim()) say(end.start + 0.65, end.start + end.visible, 'Small', String.raw`{\pos(540,820)\fad(350,0)\fs46}` + assText(input.brand.company.trim()));
    const ec = input.endCard;
    const hi = gold ? `&H${accent || '6FC9EE'}&` : '&HFFFFFF&';
    if (ec?.contact?.trim()) say(end.start + 0.95, end.start + end.visible, 'Small', String.raw`{\pos(540,940)\fad(350,0)\fs54\b1\c` + hi + '}' + assText(ec.contact.trim()));
    if (ec?.rera?.trim()) say(end.start + 1.1, end.start + end.visible, 'Small', String.raw`{\pos(540,1016)\fad(350,0)\fs32}` + `RERA No: ${assText(ec.rera.trim())}`);
    say(end.start + 0.85, end.start + end.visible, 'Small', `{\\pos(540,1535)\\fad(350,0)}${notes.join(' · ')}`);
    if (input.musicCredit?.trim()) say(end.start + 0.85, end.start + end.visible, 'Small', String.raw`{\pos(540,1480)\fad(350,0)\fs26}` + assText(input.musicCredit.trim()));
  }

  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Noto Sans,86,&H00FFFFFF,&H00FFFFFF,&H78000000,&H8C000000,1,0,0,0,100,100,0,0,1,1.2,2.5,8,64,64,0,1
Style: Ghost,Noto Sans,52,&HB4FFFFFF,&H00FFFFFF,&HDC000000,&HDC000000,1,0,0,0,100,100,0,0,1,0.6,1,8,64,64,0,1
Style: Head,Playfair Display,150,${gold ? accentStyle : '&H00FFFFFF'},&H00FFFFFF,&H281B5F8A,&H96000000,0,1,0,0,100,100,0,0,1,1,3,5,64,64,0,1
Style: Room,Playfair Display,96,${gold ? accentStyle : '&H00FFFFFF'},&H00FFFFFF,&H50000000,&H96000000,0,1,0,0,100,100,1,0,1,1.2,3,7,64,64,0,1
Style: Rule,Noto Sans,20,${gold ? ruleStyle : '&H00FFFFFF'},&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1
Style: Small,Noto Sans,36,&H28FFFFFF,&H00FFFFFF,&H64000000,&H96000000,1,0,0,0,100,100,1,0,1,1,1.5,5,64,64,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}

// ── the render ─────────────────────────────────────────────────────────────────

export interface RenderSize {
  width: number;
  height: number;
}
let sizeOverride: RenderSize | null = null;
/** Tests only: render small so the checks stay quick */
export const setRenderSizeOverride = (s: RenderSize | null) => {
  sizeOverride = s;
};

export class ReelService {
  private chain: Promise<void> = Promise.resolve();

  list(projectId: string) {
    return CreativeLabReel.find({ projectId }).sort({ createdAt: -1 }).limit(30).lean();
  }

  waitForIdle() {
    return this.chain;
  }

  async create(
    projectId: string,
    userId: string,
    body: {
      title: string;
      template?: string;
      engine?: string;
      scenes: Array<Omit<Partial<IReelScene>, 'assetId' | 'places' | 'facts' | 'items' | 'price'> & { assetId?: string; placeIds?: string[]; priceConfirmed?: boolean }>;
      voiceId?: string;
      captions?: boolean;
      transition?: string;
      endCard?: boolean;
      music?: { key: string; volume?: number; startSeconds?: number };
    }
  ): Promise<ICreativeLabReel> {
    const project = await CreativeLabProject.findById(projectId);
    if (!project) throw AppError.notFound('Project not found');
    const title = String(body.title || '').trim();
    if (!title) throw AppError.badRequest('Give the reel a title.', 'REEL_NO_TITLE');
    if (!Array.isArray(body.scenes) || !body.scenes.length) throw AppError.badRequest('Pick at least one photo or video for the reel.', 'REEL_NO_SCENES');
    if (body.scenes.length > MAX_SCENES) throw AppError.badRequest(`A reel can have at most ${MAX_SCENES} scenes.`, 'REEL_TOO_MANY');
    if (await CreativeLabReel.exists({ projectId, status: { $in: ['QUEUED', 'RENDERING'] } })) {
      throw AppError.badRequest('A reel is already being made for this project. Wait for it to finish.', 'REEL_BUSY');
    }

    // the opening and the closing card sit on real footage
    if (isDrawnKind(body.scenes[0].kind) || isDrawnKind(body.scenes.at(-1)!.kind)) {
      throw AppError.badRequest('Start and end the reel with a photo or video. Move the map, facts and other drawn screens to the middle.', 'REEL_EDGE_SCENES');
    }
    const engine = body.engine === 'animated' ? 'animated' : 'classic';
    if (engine === 'animated' && !animatedAvailable()) {
      throw AppError.badRequest('The animated style is not switched on for this server.', 'REEL_NO_ANIMATED');
    }
    if (engine === 'classic' && body.scenes.some((s) => s.kind === 'amenities' || s.kind === 'price')) {
      throw AppError.badRequest('The amenities and price screens need the animated style.', 'REEL_NEEDS_ANIMATED');
    }
    const projectLike = project.toObject() as { brief?: Record<string, unknown>; places?: Array<{ name?: string; distance?: { value?: number; unit?: string } }> };
    const scenes: IReelScene[] = [];
    const length = (value: unknown, fallback: number, min: number) => {
      const d = Number(value);
      return Number.isFinite(d) ? Math.min(14, Math.max(min, d)) : fallback;
    };
    for (const raw of body.scenes) {
      const drawn = { source: 'original' as const, startSeconds: 0, motion: 'push' as const, caption: raw.caption ? String(raw.caption).slice(0, 220) : undefined };
      if (raw.kind === 'amenities') {
        const items = factSet(projectLike).amenities.slice(0, 8);
        if (!items.length) throw AppError.badRequest('The project details list no amenities. Add them to the project first.', 'REEL_NO_AMENITIES');
        scenes.push({ ...drawn, kind: 'amenities', items, durationSeconds: length(raw.durationSeconds, 6, MIN_AMENITIES_SECONDS) });
        continue;
      }
      if (raw.kind === 'price') {
        // the number always comes from the project's details, and a person has to say it is right
        const price = String((projectLike.brief as { price?: unknown } | undefined)?.price ?? '').trim();
        if (!price) throw AppError.badRequest('The project details have no price. Add it to the project first.', 'REEL_NO_PRICE');
        if (raw.priceConfirmed !== true) throw AppError.badRequest(`Confirm that the price "${price}" is correct before showing it.`, 'REEL_PRICE_NOT_CONFIRMED');
        scenes.push({ ...drawn, kind: 'price', price: price.slice(0, 40), durationSeconds: length(raw.durationSeconds, 5, MIN_PRICE_SECONDS) });
        continue;
      }
      if (raw.kind === 'map' && engine === 'animated') {
        // the animated map names places; a distance is shown only where the details give one
        const all = placeNames(projectLike);
        const wanted = all.filter((o) => raw.placeIds?.includes(o.id));
        const places = (wanted.length ? wanted : all).slice(0, 6).map((o) => ({ name: o.name, label: o.label, km: o.km }));
        if (!places.length) throw AppError.badRequest('The project details name no nearby places.', 'REEL_NO_PLACES');
        scenes.push({ ...drawn, kind: 'map', places, durationSeconds: length(raw.durationSeconds, 7, MIN_MAP_SECONDS) });
        continue;
      }
      if (raw.kind === 'map') {
        // distances come from the project's own details, never from the request
        const options = placeOptions(projectLike);
        const chosen = (raw.placeIds || []).map((id) => options.find((o) => o.id === id)).filter((o): o is NonNullable<typeof o> => Boolean(o) && o!.km !== null).slice(0, 6);
        if (!chosen.length) throw AppError.badRequest('Pick at least one nearby place that has a distance in the project details.', 'REEL_NO_PLACES');
        const dur = Number(raw.durationSeconds);
        scenes.push({
          kind: 'map',
          source: 'original',
          startSeconds: 0,
          durationSeconds: Number.isFinite(dur) ? Math.min(14, Math.max(MIN_MAP_SECONDS, dur)) : 8,
          motion: 'push',
          places: chosen.map((o) => ({ name: o.name, label: o.label, km: o.km as number })),
          caption: raw.caption ? String(raw.caption).slice(0, 220) : undefined,
        });
        continue;
      }
      if (raw.kind === 'facts') {
        const f = factSet(projectLike);
        if (!f.counters.length && !f.chips.length) throw AppError.badRequest('The project details have no numbers to show (towers, floors, units, sizes). Add them to the project first.', 'REEL_NO_FACTS');
        const dur = Number(raw.durationSeconds);
        scenes.push({
          kind: 'facts',
          source: 'original',
          startSeconds: 0,
          durationSeconds: Number.isFinite(dur) ? Math.min(12, Math.max(MIN_FACTS_SECONDS, dur)) : 6,
          motion: 'push',
          facts: { counters: f.counters, chips: f.chips, amenities: f.amenities.slice(0, 6), rera: f.rera },
          caption: raw.caption ? String(raw.caption).slice(0, 220) : undefined,
        });
        continue;
      }
      if (!raw.assetId || !Types.ObjectId.isValid(raw.assetId)) throw AppError.badRequest('One of the picked files no longer exists.', 'REEL_BAD_ASSET');
      const asset = await CreativeLabAsset.findOne({ _id: raw.assetId, projectId });
      if (!asset) throw AppError.badRequest('One of the picked files is not part of this project.', 'REEL_BAD_ASSET');
      const wantsCleaned = raw.source === 'cleaned';
      if (wantsCleaned && !(asset.cleaned?.status === 'APPROVED' && asset.cleaned.key)) {
        throw AppError.badRequest(`"${asset.filename}" has no approved cleaned copy yet. Approve it first or use the original.`, 'REEL_NOT_APPROVED');
      }
      const motion = (['push', 'pull', 'drift', 'tilt'] as const).includes(raw.motion as Motion) ? (raw.motion as Motion) : 'push';
      const dur = Number(raw.durationSeconds);
      const start = Math.max(0, Number(raw.startSeconds) || 0);
      if (asset.kind === 'video' && asset.durationSeconds && start >= asset.durationSeconds - 0.5) {
        throw AppError.badRequest(`The start time for "${asset.filename}" is past the end of the video.`, 'REEL_BAD_START');
      }
      scenes.push({
        assetId: asset._id,
        source: wantsCleaned ? 'cleaned' : 'original',
        aiEnhanced: wantsCleaned && asset.cleaned?.method === 'ai' ? true : undefined,
        startSeconds: start,
        durationSeconds: Number.isFinite(dur) ? Math.min(12, Math.max(MIN_SCENE_SECONDS, dur)) : 4,
        motion,
        label: raw.label ? String(raw.label).slice(0, 40) : undefined,
        caption: raw.caption ? String(raw.caption).slice(0, 220) : undefined,
      });
    }

    let voiceId: Types.ObjectId | undefined;
    if (body.voiceId) {
      const voice = Types.ObjectId.isValid(body.voiceId) ? await CreativeLabVoice.findOne({ _id: body.voiceId, projectId }) : null;
      if (!voice) throw AppError.badRequest('That voice was not found.', 'REEL_BAD_VOICE');
      if (voice.status !== 'APPROVED') throw AppError.badRequest('Listen to the voice and approve it before using it in a reel.', 'REEL_VOICE_NOT_APPROVED');
      voiceId = voice._id;
    }

    const music = body.music ? await resolveReelMusic(body.music) : undefined;

    // closing card: the client's contact and RERA number, only when the project details have them
    const details = factSet(projectLike);
    const logoKey = (project.toObject() as { brand?: { logoKey?: string } }).brand?.logoKey;
    const endCard = body.endCard !== false && (details.contact || details.rera || logoKey) ? { contact: details.contact, rera: details.rera, logo: Boolean(logoKey) } : undefined;
    const transition = (['fade', 'wipe', 'reveal', 'blur'] as const).find((t) => t === body.transition) || 'fade';

    const doc = await CreativeLabReel.create({
      organizationId: project.organizationId,
      projectId,
      createdBy: new Types.ObjectId(userId),
      title: title.slice(0, 160),
      template: body.template === 'clean' ? 'clean' : 'dark-gold',
      engine,
      scenes,
      voiceId,
      music,
      transition,
      endCard,
      captions: body.captions !== false,
      status: 'QUEUED',
      stage: 'Waiting',
      progress: 0,
    });
    this.chain = this.chain.then(() => this.render(String(doc._id))).catch(() => undefined);
    return doc;
  }

  async remove(reelId: string) {
    const doc = await CreativeLabReel.findById(reelId);
    if (!doc) throw AppError.notFound('Reel not found');
    if (doc.status === 'QUEUED' || doc.status === 'RENDERING') throw AppError.badRequest('This reel is still being made.');
    await doc.deleteOne();
    return { deleted: true };
  }

  /** Reels or voices left "working" by a restart are marked failed so the page does not wait forever */
  async markStale(projectId: string, olderThanMs = 30 * 60 * 1000) {
    const before = new Date(Date.now() - olderThanMs);
    await CreativeLabReel.updateMany(
      { projectId, status: { $in: ['QUEUED', 'RENDERING'] }, updatedAt: { $lt: before } },
      { status: 'FAILED', error: 'The server restarted while this reel was being made. Make it again.' }
    );
    await CreativeLabVoice.updateMany(
      { projectId, status: 'WORKING', updatedAt: { $lt: new Date(Date.now() - 10 * 60 * 1000) } },
      { status: 'FAILED', error: 'The server restarted while this voice was being made. Make it again.' }
    );
  }

  /** Everything the animated template shows, read from this reel and its own project */
  private async animatedInput(
    doc: ICreativeLabReel,
    o: { timed: Timed[]; speech?: Span[]; total: number; brand?: { accent?: string | null; company?: string }; hasVoice: boolean }
  ): Promise<AnimatedInput> {
    const project = await CreativeLabProject.findById(doc.projectId);
    const plain = (project?.toObject() || {}) as { brief?: Record<string, unknown>; brand?: { logoKey?: string } };
    const details = factSet(plain);
    const brief = (plain.brief || {}) as { propertyType?: string; configurations?: string[] };
    const scenes: AnimatedInput['scenes'] = [];
    for (const s of doc.scenes) {
      const base = { kind: s.kind, label: s.label, caption: s.caption, aiEnhanced: s.aiEnhanced, motion: s.motion };
      if (isDrawnKind(s.kind)) {
        scenes.push({
          ...base,
          places: s.places?.map((p) => ({ name: p.name, label: p.label })),
          items: s.items ? [...s.items] : undefined,
          price: s.price,
          facts: s.facts ? { counters: s.facts.counters.map((c) => ({ value: c.value, label: c.label })), chips: [...s.facts.chips] } : undefined,
        });
        continue;
      }
      // only a file that belongs to this reel's project
      const asset = s.assetId ? await CreativeLabAsset.findOne({ _id: s.assetId, projectId: doc.projectId }) : null;
      if (!asset) throw new Error('A picked file was removed from the project.');
      const key = s.source === 'cleaned' && asset.cleaned?.status === 'APPROVED' && asset.cleaned.key ? asset.cleaned.key : asset.key;
      scenes.push({ ...base, media: { file: await defaultStorage.ensureLocal(key), kind: asset.kind, startSeconds: s.startSeconds } });
    }
    const logoFile = doc.endCard?.logo && plain.brand?.logoKey ? await defaultStorage.ensureLocal(plain.brand.logoKey).catch(() => undefined) : undefined;
    const labels = [
      'Real property footage',
      ...(o.hasVoice ? ['AI voice'] : []),
      ...(doc.scenes.some((s) => s.aiEnhanced) ? ['AI-enhanced images'] : []),
      ...(doc.scenes.some((s) => s.kind === 'map') ? ['Schematic map, not to scale'] : []),
    ];
    return {
      template: doc.template,
      accent: /^#[0-9a-f]{6}$/i.test(o.brand?.accent || '') ? o.brand!.accent! : DEFAULT_ACCENT,
      title: doc.title,
      propertyType: brief.propertyType || undefined,
      where: [details.locality, details.city].filter(Boolean).join(', ') || undefined,
      homes: (brief.configurations || []).slice(0, 3).join(' & ') || undefined,
      captions: doc.captions,
      scenes,
      timed: o.timed,
      speech: o.speech,
      total: o.total,
      closing: {
        // the developer typed for this property; the workspace's own name only when there is none
        company: details.developer || o.brand?.company,
        contact: doc.endCard?.contact,
        rera: doc.endCard?.rera,
        logoFile,
        notes: [labels.join(' · '), ...(doc.music?.credit ? [doc.music.credit] : [])],
      },
    };
  }

  private async render(id: string) {
    const doc = await CreativeLabReel.findById(id);
    if (!doc || doc.status !== 'QUEUED') return;
    const started = Date.now();
    const work = path.join(os.tmpdir(), `lab-reel-${crypto.randomUUID()}`);
    const step = async (stage: string, progress: number) => {
      doc.stage = stage;
      doc.progress = progress;
      doc.status = 'RENDERING';
      await doc.save();
    };
    try {
      await fsp.mkdir(work, { recursive: true });
      await step('Preparing', 3);
      const project = await CreativeLabProject.findById(doc.projectId);
      // the client's own brand (only when the reel belongs to a client; older projects use the standard look)
      const brand = doc.organizationId
        ? {
            accent: (await BrandProfile.findOne({ organizationId: doc.organizationId }).select('accentColor').lean())?.accentColor,
            company: (await Organization.findById(doc.organizationId).select('name').lean())?.name,
          }
        : undefined;
      const W = sizeOverride?.width ?? 1080;
      const H = sizeOverride?.height ?? 1920;
      const gold = doc.template === 'dark-gold';
      const slow = gold ? SLOW_GOLD : 1;
      const notes: string[] = [];
      const details = factSet((project?.toObject() || {}) as { brief?: Record<string, unknown> });

      const voice = doc.voiceId ? await CreativeLabVoice.findById(doc.voiceId) : null;
      let voiceFile: string | null = null;
      if (voice) {
        if (!voice.key) throw new Error('The approved voice has no audio file.');
        voiceFile = await defaultStorage.ensureLocal(voice.key);
      }
      let plan = planTiming(
        doc.scenes,
        voice?.durationSeconds ? { durationSeconds: voice.durationSeconds, lineChars: voice.lines.map((l) => l.text.length) } : undefined
      );
      // one line per scene: find the pauses in the recording so each scene shows exactly while its line is spoken
      let speech: Span[] | undefined;
      if (voiceFile && voice?.durationSeconds && plan.followsVoice) {
        try {
          const spans = matchLines(await detectPauses(voiceFile), voice.lines.map((l) => l.text.length), voice.durationSeconds);
          if (spans) {
            const measured = timeScenes(spans, doc.scenes.map((s) => minSeconds(s.kind)), XFADE);
            const retimed = path.join(work, 'voice.wav');
            await retimeVoice(voiceFile, spans, measured.timed.map((t) => t.start), retimed);
            voiceFile = retimed;
            speech = measured.speech;
            plan = { timed: measured.timed, total: measured.total, followsVoice: true };
          }
        } catch (err) {
          logger.warn({ err: String(err), id }, 'Creative Lab: could not measure the voice, timing is estimated');
        }
      }
      const { timed, total, followsVoice } = plan;
      if (voice) {
        notes.push(
          speech
            ? 'Each scene and its caption follow the pauses measured in the voice recording.'
            : followsVoice
            ? 'Scene lengths follow the narration line by line. Word timing inside a scene is spread evenly, not measured from the recording.'
            : 'The number of scenes and narration lines differ, so scene lengths were kept as set and the voice plays from the start.'
        );
      } else if (doc.captions) {
        notes.push('No voice: captions are spread evenly across each scene.');
      }

      // voice, music and (animated style) sound effects; `first` is the number of the first free ffmpeg input
      const soundtrack = async (first: number) => {
        const inputs: string[] = [];
        const graph: string[] = [];
        let n = first;
        let voiceInput: number | undefined;
        let musicInput: number | undefined;
        if (voiceFile) {
          inputs.push('-i', voiceFile);
          voiceInput = n++;
        }
        if (doc.music?.key) {
          const trimmed = path.join(work, 'music.wav');
          await runFfmpeg(musicTrimArgs(await defaultStorage.ensureLocal(doc.music.key), doc.music.startSeconds, trimmed));
          // looped, so a short track still covers the whole reel
          inputs.push('-stream_loop', '-1', '-i', trimmed);
          musicInput = n++;
          notes.push(`Music: ${doc.music.name}.${doc.music.credit ? ` ${doc.music.credit}` : ''}`);
        }
        const chosen = voiceInput !== undefined || musicInput !== undefined;
        if (chosen) graph.push(...reelAudioGraph({ voiceInput, musicInput, volume: doc.music?.volume, total }));
        const cues = doc.engine === 'animated' ? sfxCues(doc.scenes, timed) : [];
        if (cues.length) {
          const fx = path.join(work, 'sfx.wav');
          await writeSfxTrack(cues, total, fx);
          inputs.push('-i', fx);
          if (chosen) {
            graph[graph.length - 1] = graph[graph.length - 1].replace(/\[a\]$/, '[main]');
            graph.push(`[main][${n}:a]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]`);
          } else graph.push(`[${n}:a]anull[a]`);
        }
        const map = graph.length ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000'] : [];
        return { inputs, graph, map, chosen };
      };

      const mp4 = path.join(work, 'reel.mp4');
      let expectsSound = false;
      if (doc.engine === 'animated') {
        await step('Preparing the animated scenes', 8);
        const silent = path.join(work, 'silent.mp4');
        const input = await this.animatedInput(doc, { timed, speech, total, brand, hasVoice: Boolean(voiceFile) });
        let shown = 8;
        let saving: Promise<unknown> = Promise.resolve();
        await renderAnimated(
          input,
          work,
          silent,
          (percent) => {
            const progress = 10 + Math.round(percent * 0.75);
            if (progress >= shown + 5) {
              shown = progress;
              saving = saving.then(() => step('Animating', progress)).catch(() => undefined);
            }
          },
          { scale: sizeOverride ? sizeOverride.width / 1080 : undefined }
        );
        await saving;
        notes.push('Animated style with sound effects.');
        await step('Adding sound', 88);
        const sound = await soundtrack(1);
        expectsSound = sound.chosen;
        await runFfmpeg(['-y', '-i', silent, ...sound.inputs, ...(sound.graph.length ? ['-filter_complex', sound.graph.join(';')] : []), '-map', '0:v', ...sound.map, '-c:v', 'copy', '-t', total.toFixed(3), '-movflags', '+faststart', mp4]);
      } else {
      // 1. one clip per scene
      const clips: string[] = [];
      for (let i = 0; i < doc.scenes.length; i++) {
        await step(`Scene ${i + 1} of ${doc.scenes.length}`, 5 + Math.round((i / doc.scenes.length) * 55));
        const scene = doc.scenes[i];
        if (scene.kind === 'map' || scene.kind === 'facts') {
          // drawn scene: frames from the client's own details, then one clip
          const nFrames = Math.round(timed[i].len * FPS);
          const accent = /^#[0-9a-f]{6}$/i.test(brand?.accent || '') ? brand!.accent! : DEFAULT_ACCENT;
          const where = [details.locality, details.city].filter(Boolean).join(', ');
          const pattern = await writeFrames(path.join(work, `draw${i}`), nFrames, { width: W, height: H }, (t) =>
            scene.kind === 'map'
              ? mapFrameSvg({ t, len: timed[i].len, name: doc.title, locality: where || undefined, accent, places: (scene.places || []).map((p) => ({ name: p.name, label: p.label, km: p.km as number })) })
              : factsFrameSvg({ t, len: timed[i].len, name: doc.title, accent, facts: { counters: scene.facts?.counters || [], chips: scene.facts?.chips || [], amenities: scene.facts?.amenities || [], rera: scene.facts?.rera } }),
            FPS
          );
          const drawn = path.join(work, `c${i}.mp4`);
          await runFfmpeg(['-y', '-framerate', String(FPS), '-i', pattern, '-frames:v', String(nFrames), '-an', '-c:v', 'libx264', '-crf', '16', '-preset', 'fast', '-pix_fmt', 'yuv420p', '-vf', 'setsar=1', drawn]);
          clips.push(drawn);
          if (scene.kind === 'map') notes.push('Map scene: a schematic, not to scale. Distances come from the project details; no map tiles, coordinates or routes were used.');
          continue;
        }
        const asset = scene.assetId ? await CreativeLabAsset.findById(scene.assetId) : null;
        if (!asset) throw new Error('A picked file was removed from the project.');
        const useCleaned = scene.source === 'cleaned' && asset.cleaned?.status === 'APPROVED' && asset.cleaned.key;
        const key = useCleaned ? asset.cleaned!.key! : asset.key;
        const file = await defaultStorage.ensureLocal(key);
        const kind = asset.kind;
        const frames = Math.round(timed[i].len * FPS);
        const p = `(on/${Math.max(1, frames - 1)})*(on/${Math.max(1, frames - 1)})*(3-2*on/${Math.max(1, frames - 1)})`;
        const [z, fx, fy] = MOTION[scene.motion].map((e) => e.replace(/P/g, p));
        const out = path.join(work, `c${i}.mp4`);
        const input: string[] = [];
        let pre = '';
        if (kind === 'video') {
          const probe = await probeMedia(file);
          const need = timed[i].len / slow;
          const have = Math.max(0.5, probe.durationSeconds - scene.startSeconds);
          if (need > have + 0.05) notes.push(`Scene ${i + 1}: the video has ${have.toFixed(1)} s left after the start time, so the last frame is held for ${(need - have).toFixed(1)} s.`);
          input.push('-ss', String(scene.startSeconds), '-t', Math.min(need + 0.1, have).toFixed(3), '-i', file);
          pre = `deblock=filter=weak:block=4,hqdn3d=1.2:1.2:3:3,setpts=${slow}*(PTS-STARTPTS),fps=${FPS},tpad=stop_mode=clone:stop_duration=4,`;
        } else {
          input.push('-loop', '1', '-framerate', String(FPS), '-t', timed[i].len.toFixed(3), '-i', file);
          pre = `fps=${FPS},`;
        }
        const chain =
          `${pre}scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W * 2}:${H * 2},` +
          `zoompan=z='${z}':x='(iw-iw/zoom)*(${fx})':y='(ih-ih/zoom)*(${fy})':d=1:s=${W}x${H}:fps=${FPS},` +
          `cas=0.5,unsharp=3:3:0.35:3:3:0,${GRADE[doc.template]},format=yuv420p,setsar=1`;
        await runFfmpeg(['-y', ...input, '-vf', chain, '-frames:v', String(frames), '-an', '-c:v', 'libx264', '-crf', '16', '-preset', 'fast', out]);
        clips.push(out);
      }

      // 2. overlays, captions
      await step('Captions and look', 65);
      const svg = (body: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 1080 1920">${body}</svg>`);
      const gradient = path.join(work, 'gradient.png');
      await sharp(
        svg(
          `<defs><linearGradient id="t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#070503" stop-opacity="0.52"/><stop offset="1" stop-color="#070503" stop-opacity="0"/></linearGradient><linearGradient id="b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#070503" stop-opacity="0"/><stop offset="0.42" stop-color="#070503" stop-opacity="0.36"/><stop offset="1" stop-color="#070503" stop-opacity="0.60"/></linearGradient></defs><rect width="1080" height="560" fill="url(#t)"/><rect y="860" width="1080" height="1060" fill="url(#b)"/>` +
            (gold
              ? `<g fill="none" stroke="#d9ad55"><rect x="34" y="34" width="1012" height="1852" stroke-width="2" opacity="0.55"/><path d="M34 150V34H150M930 34H1046V150M34 1770V1886H150M930 1886H1046V1770" stroke-width="6"/></g>`
              : '')
        )
      )
        .png()
        .toFile(gradient);
      const ass = path.join(work, 'captions.ass');
      await fsp.writeFile(
        ass,
        buildAss({
          title: doc.title || project?.name || 'Reel',
          template: doc.template,
          scenes: doc.scenes,
          timed,
          captions: doc.captions,
          hasVoice: Boolean(voiceFile),
          lead: 0.35,
          brand,
          endCard: doc.endCard ? { contact: doc.endCard.contact, rera: doc.endCard.rera, logo: doc.endCard.logo } : undefined,
          hasMap: doc.scenes.some((s) => s.kind === 'map'),
          musicCredit: doc.music?.credit,
          speech,
        }),
        'utf8'
      );

      // 3. join
      await step('Joining scenes', 72);
      const inputs: string[] = clips.flatMap((c) => ['-i', c]);
      const graph: string[] = [];
      let last = '0:v';
      for (let i = 1; i < clips.length; i++) {
        const kind = XFADE_NAME[doc.transition || 'fade'];
        graph.push(`[${last}][${i}:v]xfade=transition=${i === 1 && kind === 'fade' ? 'fadewhite' : kind}:duration=${XFADE}:offset=${timed[i].start.toFixed(3)}[x${i}]`);
        last = `x${i}`;
      }
      let n = clips.length;
      inputs.push('-loop', '1', '-framerate', String(FPS), '-t', total.toFixed(3), '-i', gradient);
      graph.push(`[${last}][${n}:v]overlay=0:0:format=auto[g0]`);
      n++;
      let cur = 'g0';
      // light sweeps over the opening title and the closing card (gold look only)
      if (gold) {
        const sweep = path.join(work, 'sweep.png');
        const sw = Math.round(W * 0.5);
        await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${H}"><defs><linearGradient id="s" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.26"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs><rect width="${sw}" height="${H}" fill="url(#s)" transform="skewX(-14) translate(${Math.round(H * 0.125)} 0)"/></svg>`))
          .png()
          .toFile(sweep);
        const endAt = timed.at(-1)!.start + 0.45;
        const starts = timed.length > 1 ? [0.3, endAt] : [0.3];
        starts.forEach((st, k) => {
          inputs.push('-loop', '1', '-framerate', String(FPS), '-t', total.toFixed(3), '-i', sweep);
          graph.push(`[${cur}][${n}:v]overlay=x='-w+(W+w)*(t-${st.toFixed(2)})/1.5':y=0:enable='between(t,${st.toFixed(2)},${(st + 1.5).toFixed(2)})':format=auto[sw${k}]`);
          cur = `sw${k}`;
          n++;
        });
      }
      // the client's logo fades in on the closing card
      if (doc.endCard?.logo && timed.length > 1) {
        const logoKey = project?.brand?.logoKey;
        if (logoKey) {
          try {
            const logoFile = path.join(work, 'logo.png');
            const logoSrc = await fsp.readFile(await defaultStorage.ensureLocal(logoKey));
            const lb = await sharp(logoSrc)
              .resize(Math.round((W * 420) / 1080), Math.round((H * 170) / 1920), { fit: 'inside' })
              .png()
              .toBuffer();
            await fsp.writeFile(logoFile, lb);
            inputs.push('-loop', '1', '-framerate', String(FPS), '-t', total.toFixed(3), '-i', logoFile);
            graph.push(`[${n}:v]format=rgba,fade=t=in:st=${(timed.at(-1)!.start + 0.3).toFixed(2)}:d=0.7:alpha=1[logo]`);
            graph.push(`[${cur}][logo]overlay=x=(W-w)/2:y=${Math.round((H * 330) / 1920)}:format=auto[lg]`);
            cur = 'lg';
            n++;
          } catch (err) {
            notes.push('The logo file could not be read, so the closing card has no logo.');
            logger.warn({ err: String(err), id }, 'Creative Lab: reel logo skipped');
          }
        }
      }
      graph.push(`[${cur}]ass=filename='${escapeFilterPath(ass)}':fontsdir='${escapeFilterPath(FONTS_DIR)}',fade=t=in:st=0:d=0.4,fade=t=out:st=${Math.max(0, total - 0.5).toFixed(3)}:d=0.5,format=yuv420p[v]`);
      const sound = await soundtrack(n);
      expectsSound = sound.chosen;
      inputs.push(...sound.inputs);
      graph.push(...sound.graph);
      await step('Rendering the final video', 80);
      await runFfmpeg(
        [...inputs, '-filter_complex', graph.join(';'), '-map', '[v]', ...sound.map, '-t', total.toFixed(3), '-r', String(FPS), '-c:v', 'libx264', '-profile:v', 'high', '-crf', '17', '-preset', 'medium', '-movflags', '+faststart', '-y', mp4],
        20 * 60 * 1000
      );
      }

      await step('Checking the video', 93);
      const quality = await checkReel(mp4, { expectedSeconds: total, expectsSound, closingSeconds: timed.at(-1)!.visible,
        stillScreens: timed.filter((_, i) => isDrawnKind(doc.scenes[i].kind)).map((t) => ({ from: t.start, to: t.start + t.len })),
      });
      await step('Saving', 96);
      const buffer = await fsp.readFile(mp4);
      const probe = await probeMedia(mp4);
      const stored = await defaultStorage.upload({ buffer, filename: 'reel.mp4', mimetype: 'video/mp4' }, tenantFolder(doc.organizationId, 'studio/reels'));
      doc.key = stored.key;
      doc.url = stored.url;
      doc.sizeBytes = buffer.length;
      doc.durationSeconds = Math.round(probe.durationSeconds * 100) / 100;
      doc.notes = notes;
      doc.quality = quality;
      doc.status = 'DONE';
      doc.stage = 'Done';
      doc.progress = 100;
      doc.renderMs = Date.now() - started;
      doc.error = undefined;
      await doc.save();
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 800);
      logger.warn({ err: message, id }, 'Creative Lab: reel render failed');
      doc.status = 'FAILED';
      doc.error = message;
      doc.stage = 'Failed';
      await doc.save().catch(() => undefined);
    } finally {
      await fsp.rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export const reelService = new ReelService();
