/**
 * Engine-independent "edit recipe" for one reel.
 * ffmpeg renders it today; Shotstack / Creatomate / Remotion adapters can render the same recipe later.
 */
import { normalizeBackground, type BackgroundSettings } from './background.js';
import type { NarrationRequest, RecipeNarration } from './narration.js';
import { clampPhotoSeconds, normalizeMotion, type PhotoMotion } from './photoShots.js';
import { buildCutPlan, type CutStyle } from './cutPlan.js';
import { buildBrollPlan, extractSpeechBlocks, type RecipeOverlay } from './brollPlan.js';
import { planSmartEditsWithDirector } from './editDirector.js';
import {
  RecipeHook,
  RecipeZoom,
  CreatorStyleOptions,
  SHORT_CROSSFADE_SECONDS,
  SAME_CLIP_TRANSITION_SECONDS,
  HOOK_START_SECONDS,
  HOOK_END_SECONDS,
  buildHookText,
  planZooms,
} from './creatorStyle.js';

export type { RecipeOverlay, RecipeHook, RecipeZoom, CreatorStyleOptions };
export {
  SHORT_CROSSFADE_SECONDS,
  SAME_CLIP_TRANSITION_SECONDS,
  HOOK_START_SECONDS,
  HOOK_END_SECONDS,
  buildHookText,
  planZooms,
};

export type CaptionLanguage = 'hi' | 'pa' | 'en' | 'hinglish';
export type CaptionStyle = 'POP' | 'KARAOKE' | 'SLIDE' | 'MINIMAL' | 'BOXED' | 'OUTLINE';
export type EndCardTemplate = 'HERITAGE_LUXURY' | 'HIGH_GROWTH_ROI';
/** 'speech' = captions come from what is said in each clip; 'typed' = lines typed by the admin */
export type CaptionSource = 'speech' | 'typed';
/** 'smart' = AI watched the clips and picks the best shots; 'whole' = use each clip from the start */
export type EditingMode = 'smart' | 'whole';

/** One word inside a caption cue, with interpolated timing and keyword detection */
export interface CueWord {
  text: string;
  start: number;
  end: number;
  isKeyword?: boolean;
}

/** One caption on screen. Times are in seconds from the start of its clip (or cut). */
export interface CaptionCue {
  start: number;
  end: number;
  text: string;
  words?: CueWord[];
}

export const SHOT_CATEGORIES = [
  'AERIAL',
  'EXTERIOR',
  'ENTRANCE',
  'LIVING',
  'KITCHEN',
  'BEDROOM',
  'BATHROOM',
  'BALCONY_VIEW',
  'AMENITY',
  'LOCATION',
  'PRESENTER',
  'OTHER',
] as const;
export type ShotCategory = (typeof SHOT_CATEGORIES)[number];

/** One shot inside a clip, as understood by the AI (times in seconds from the start of the clip) */
export interface ClipShot {
  start: number;
  end: number;
  label: string;
  category: ShotCategory;
  /** 1–5: steady, sharp, well lit, well framed */
  quality: number;
  /** 1–5: how strong it is as the first 2 seconds of a reel */
  hookScore: number;
  issues: string[];
  hasSpeech: boolean;
  /** The best usable part of the shot (skips shaky starts, accidental ends) */
  bestStart: number;
  bestEnd: number;
  keep: boolean;
  reason: string;
}

export interface TimeRange {
  start: number;
  end: number;
}

export interface LabClip {
  key: string;
  filename?: string;
  /** Duration of the uploaded clip */
  durationSeconds?: number;
  /** Timed captions from the speech in this clip (source = 'speech') */
  cues?: CaptionCue[];
  /** Shots found by "Understand clips" (editing = 'smart') */
  shots?: ClipShot[];
  /** A photo used as a main shot (PNG/JPG/WebP). Seconds 2.5-4 (default 3), gentle motion */
  kind?: 'photo';
  photoSeconds?: number;
  photoMotion?: PhotoMotion;
  /** Quiet moments, so cuts never land in the middle of a word */
  silences?: TimeRange[];
}

export interface LabFacts {
  orgName: string;
  projectName: string;
  phone?: string;
  rera?: string;
}

/** What the admin submits in the Video Lab */
export interface LabInput {
  clips: LabClip[];
  logoKey?: string;
  musicKey?: string;
  /** Music level 0-1. Not sent = each variant keeps its own preset level (0.22 / 0.16 / 0.30) */
  musicVolume?: number;
  /** Seconds into the track where the music starts (applied before the loop). Not sent = from the start */
  musicStartOffset?: number;
  /** Optional picture behind non-9:16 clips and the end-card text. Not sent = today's look */
  background?: BackgroundSettings;
  /** Typed script to be spoken (Sarvam). Turned into audio when the render is created; not used by buildVariants */
  narration?: NarrationRequest;
  facts: LabFacts;
  captions: { language: CaptionLanguage; source?: CaptionSource; lines: string[]; keywords?: string[] };
  editing?: EditingMode;
  /** Smart cut: wanted length of the video before the end card */
  targetSeconds?: number;
  /** Creator-style editing options (R4): hook text and punch-in zooms */
  creatorStyle?: CreatorStyleOptions;
  /** Stabilization (R3): vidstab for shaky clips */
  stabilizeShaky?: boolean;
  /** Colour matching (R3): match brightness across clips */
  matchColours?: boolean;
}

/** One piece of a source clip, placed on the final timeline in recipe order */
export interface RecipeCut {
  key: string;
  filename?: string;
  /** Seconds into the source clip */
  start: number;
  /** Seconds into the source clip; omitted = until the clip ends (max output.maxSecondsPerClip) */
  end?: number;
  label?: string;
  /** Issues on this cut (e.g. shaky, blurry, too_dark) */
  issues?: string[];
  /** Speech captions inside this cut, in seconds from the start of the cut */
  cues?: CaptionCue[];
  /** A photo shot: start 0, end = its length; shown with gentle motion */
  kind?: 'photo';
  motion?: PhotoMotion;
}

export interface EditRecipe {
  version: 2 | 3;
  variant: { index: number; label: string };
  output: { width: 1080; height: 1920; fps: 30; maxSecondsPerClip: number };
  editing: EditingMode;
  targetSeconds?: number;
  cuts: RecipeCut[];
  overlays?: RecipeOverlay[];
  transitionSeconds: number;
  /** Creator-style hook title in first 2.5s */
  hook?: RecipeHook | null;
  /** Creator-style punch-in presenter zooms */
  zooms?: RecipeZoom[];
  /** Stabilization toggle (R3) */
  stabilizeShaky?: boolean;
  /** Colour matching toggle (R3) */
  matchColours?: boolean;
  captions: {
    language: CaptionLanguage;
    style: CaptionStyle;
    source: CaptionSource;
    lines: string[];
    keywords?: string[];
  } | null;
  watermark: { logoKey?: string; text?: string };
  endCard: {
    template: EndCardTemplate;
    seconds: number;
    projectName: string;
    orgName: string;
    phone?: string;
    rera?: string;
    logoKey?: string;
  };
  music: { key: string; volume: number; startOffset?: number } | null;
  /** Only present when a background was chosen (old recipes have none and render as before) */
  background?: BackgroundSettings;
  /** The finished narration audio. Only present when a script was given (old recipes have none) */
  narration?: RecipeNarration;
}

/** End-card colours per template (from the existing style presets) */
export const END_CARD_THEMES: Record<EndCardTemplate, { background: string; accent: string; text: string }> = {
  HERITAGE_LUXURY: { background: '#0B1F3A', accent: '#C9A227', text: '#FFFFFF' },
  HIGH_GROWTH_ROI: { background: '#0A0A0A', accent: '#22D3EE', text: '#FFFFFF' },
};

type ClipOrder = 'original' | 'rotated' | 'reversed';

/** Each variant changes presentation only. Facts are identical in every variant. */
const VARIANT_PRESETS: Array<{
  order: ClipOrder;
  cutStyle: CutStyle;
  style: CaptionStyle;
  template: EndCardTemplate;
  musicVolume: number;
}> = [
  { order: 'original', cutStyle: 'STORY', style: 'POP', template: 'HERITAGE_LUXURY', musicVolume: 0.22 },
  { order: 'rotated', cutStyle: 'HOOK_FIRST', style: 'KARAOKE', template: 'HIGH_GROWTH_ROI', musicVolume: 0.16 },
  { order: 'reversed', cutStyle: 'FAST', style: 'SLIDE', template: 'HERITAGE_LUXURY', musicVolume: 0.3 },
];

const CUT_STYLE_LABEL: Record<CutStyle, string> = {
  STORY: 'story order',
  HOOK_FIRST: 'best shot first',
  FAST: 'fast cuts',
};

export const MAX_VARIANTS = VARIANT_PRESETS.length;
export const DEFAULT_TARGET_SECONDS = 30;
const MAX_SECONDS_PER_CLIP = 25;

export interface VariantOption {
  captionStyle?: CaptionStyle;
}

export type VariantInput = number | VariantOption[];

const clean = (value?: string): string | undefined => {
  const v = value?.trim();
  return v ? v : undefined;
};

function orderClips<T>(clips: T[], order: ClipOrder): T[] {
  if (clips.length < 2 || order === 'original') return [...clips];
  if (order === 'rotated') return [...clips.slice(1), clips[0]];
  return [...clips].reverse();
}

function captionStyleLabel(style: CaptionStyle): string {
  switch (style) {
    case 'POP':
      return 'pop';
    case 'KARAOKE':
      return 'karaoke';
    case 'SLIDE':
      return 'slide';
    case 'BOXED':
      return 'boxed';
    case 'OUTLINE':
      return 'outline';
    case 'MINIMAL':
    default:
      return 'minimal';
  }
}

function assembleVariants(
  input: LabInput,
  optionsOrCount: VariantInput = 1,
  overlaysOverride?: RecipeOverlay[]
): EditRecipe[] {
  const count = typeof optionsOrCount === 'number' ? optionsOrCount : optionsOrCount.length;
  const total = Math.max(1, Math.min(MAX_VARIANTS, Math.floor(count) || 1));
  const variantOverrides: VariantOption[] = Array.isArray(optionsOrCount) ? optionsOrCount : [];
  const facts = {
    orgName: input.facts.orgName.trim(),
    projectName: input.facts.projectName.trim(),
    phone: clean(input.facts.phone),
    rera: clean(input.facts.rera),
  };
  const source: CaptionSource = input.captions.source === 'speech' ? 'speech' : 'typed';
  const lines = source === 'typed' ? input.captions.lines.map((l) => l.trim()).filter(Boolean) : [];
  const clips: LabClip[] = input.clips.map((c) => ({ ...c, cues: source === 'speech' ? cleanCues(c.cues) : [] }));
  // Photos as main shots: the person's order, whole shots, no AI cut plan (works without speech or Gemini)
  const hasPhotoShots = clips.some((c) => c.kind === 'photo');
  const smart = !hasPhotoShots && input.editing === 'smart' && clips.some((c) => c.shots?.some((s) => s.keep));
  const hasSpeechShots = clips.some((c) => c.shots?.some((s) => s.keep && s.hasSpeech));
  const hasBrollShots = clips.some((c) => c.shots?.some((s) => s.keep && !s.hasSpeech && s.quality >= 3));
  const useBrollOverlays = smart && hasSpeechShots && hasBrollShots;
  const targetSeconds = Math.max(8, Math.min(90, input.targetSeconds || DEFAULT_TARGET_SECONDS));
  const transitionSeconds = smart ? SHORT_CROSSFADE_SECONDS : 0.25;

  let commonOverlays: RecipeOverlay[] | undefined = overlaysOverride;
  let commonCuts: RecipeCut[] | undefined;

  if (useBrollOverlays) {
    commonCuts = extractSpeechBlocks(clips, targetSeconds).map((seg) => {
      const clip = clips.find((c) => c.key === seg.key)!;
      const endSec = seg.end ?? clip.durationSeconds ?? (seg.start + 10);
      const cues = cuesForCut(clip.cues, seg.start, endSec, input.captions.keywords);
      const matchingShot = clip.shots?.find(
        (s) => Math.abs(s.start - seg.start) < 0.2 || (seg.start >= s.start && seg.start <= s.end)
      );
      const issues = matchingShot?.issues || [];
      return {
        key: seg.key,
        ...(clip.filename ? { filename: clip.filename } : {}),
        start: seg.start,
        end: endSec,
        label: seg.label,
        ...(issues.length ? { issues } : {}),
        ...(cues.length ? { cues } : {}),
      };
    });

    if (commonOverlays === undefined) {
      const segmentDurations = commonCuts.map((c) => (c.end ?? 10) - c.start);
      const speechTimelineCues = placeCuesOnTimeline(commonCuts, segmentDurations, transitionSeconds, input.captions.keywords);
      const totalNarration = Math.max(1, segmentDurations.reduce((sum, d) => sum + d, 0) - transitionSeconds * (commonCuts.length - 1));

      const plannedOverlays = buildBrollPlan({
        clips,
        speechCues: speechTimelineCues,
        totalNarrationDuration: totalNarration,
      });
      if (plannedOverlays.length) {
        commonOverlays = plannedOverlays;
      }
    }
  }

  return VARIANT_PRESETS.slice(0, total).map((preset, index) => {
    const override = variantOverrides[index];
    const effectiveCaptionStyle = override?.captionStyle || preset.style;
    let overlays: RecipeOverlay[] | undefined = commonOverlays && commonOverlays.length ? commonOverlays : undefined;
    let cuts: RecipeCut[];

    if (useBrollOverlays && commonCuts) {
      cuts = commonCuts;
    } else if (smart) {
      cuts = buildCutPlan(clips, { targetSeconds, style: preset.cutStyle, transitionSeconds }).map((seg) => {
        const clip = clips.find((c) => c.key === seg.key)!;
        const cues = cuesForCut(clip.cues, seg.start, seg.end);
        const matchingShot = clip.shots?.find(
          (s) => Math.abs(s.start - seg.start) < 0.2 || (seg.start >= s.start && seg.start <= s.end)
        );
        const issues = matchingShot?.issues || [];
        return {
          key: seg.key,
          ...(clip.filename ? { filename: clip.filename } : {}),
          start: seg.start,
          end: seg.end,
          label: seg.label,
          ...(issues.length ? { issues } : {}),
          ...(cues.length ? { cues } : {}),
        };
      });
    } else {
      cuts = orderClips(clips, hasPhotoShots ? 'original' : preset.order).map((clip) => {
        if (clip.kind === 'photo') {
          const seconds = clampPhotoSeconds(clip.photoSeconds);
          return {
            key: clip.key,
            ...(clip.filename ? { filename: clip.filename } : {}),
            start: 0,
            end: seconds,
            kind: 'photo' as const,
            motion: normalizeMotion(clip.photoMotion),
          };
        }
        const cues = cleanCues(clip.cues, MAX_SECONDS_PER_CLIP);
        const allIssues = Array.from(new Set(clip.shots?.flatMap((s) => s.issues || []) || []));
        return {
          key: clip.key,
          ...(clip.filename ? { filename: clip.filename } : {}),
          start: 0,
          ...(allIssues.length ? { issues: allIssues } : {}),
          ...(cues.length ? { cues } : {}),
        };
      });
    }

    // the person's level wins; otherwise the variant keeps its own preset, so old requests render exactly as before
    const musicVolume = input.musicVolume ?? preset.musicVolume;
    const musicStartOffset = input.musicStartOffset ?? 0;
    const background = normalizeBackground(input.background);

    const hasCaptions = source === 'speech' ? cuts.some((c) => c.cues?.length) : lines.length > 0;
    const labelParts = [
      `Variant ${String.fromCharCode(65 + index)}`,
      overlays?.length
        ? `smart cut with ${overlays.length} B-roll overlay(s)`
        : smart
          ? `smart cut, ${CUT_STYLE_LABEL[preset.cutStyle]}`
          : clips.length > 1
            ? `${preset.order} clip order`
            : null,
      hasCaptions ? `${captionStyleLabel(effectiveCaptionStyle)} ${source === 'speech' ? 'speech ' : ''}captions` : null,
      preset.template === 'HERITAGE_LUXURY' ? 'Heritage end card' : 'High-Growth end card',
      input.musicKey ? `music ${Math.round(musicVolume * 100)}%` : null,
    ].filter(Boolean);

    const hookEnabled = input.creatorStyle?.hookText !== false;
    const zoomEnabled = input.creatorStyle?.punchInZoom !== false;

    const cutDurs = cuts.map((c) => (c.end ?? 10) - c.start);
    const speechTimelineCues = placeCuesOnTimeline(cuts, cutDurs, transitionSeconds, input.captions.keywords);
    const totalNarration = Math.max(1, cutDurs.reduce((sum, d) => sum + d, 0) - transitionSeconds * Math.max(0, cuts.length - 1));

    let hook: RecipeHook | null = null;
    if (hookEnabled) {
      const hookText = buildHookText({
        facts,
        keywords: input.captions.keywords,
        cues: speechTimelineCues.length ? speechTimelineCues : cuts.flatMap((c) => c.cues || []),
      });
      hook = {
        text: hookText,
        startSeconds: HOOK_START_SECONDS,
        endSeconds: HOOK_END_SECONDS,
      };
    }

    const plannedZooms = zoomEnabled
      ? planZooms({
          cuts,
          overlays,
          speechCues: speechTimelineCues,
          totalDuration: totalNarration,
          enabled: zoomEnabled,
        })
      : [];

    return {
      version: (overlays?.length ? 3 : 2) as 2 | 3,
      variant: { index, label: labelParts.join(' · ') },
      output: { width: 1080, height: 1920, fps: 30, maxSecondsPerClip: MAX_SECONDS_PER_CLIP },
      editing: smart ? 'smart' : 'whole',
      ...(smart ? { targetSeconds } : {}),
      cuts,
      ...(overlays?.length ? { overlays } : {}),
      transitionSeconds,
      stabilizeShaky: input.stabilizeShaky !== false,
      matchColours: input.matchColours !== false,
      ...(hook ? { hook } : {}),
      ...(plannedZooms.length ? { zooms: plannedZooms } : {}),
      captions: hasCaptions ? { language: input.captions.language, style: effectiveCaptionStyle, source, lines } : null,
      watermark: input.logoKey ? { logoKey: input.logoKey } : { text: facts.orgName },
      endCard: {
        template: preset.template,
        seconds: 2.4,
        projectName: facts.projectName,
        orgName: facts.orgName,
        ...(facts.phone ? { phone: facts.phone } : {}),
        ...(facts.rera ? { rera: facts.rera } : {}),
        ...(input.logoKey ? { logoKey: input.logoKey } : {}),
      },
      music: input.musicKey
        ? { key: input.musicKey, volume: musicVolume, ...(musicStartOffset > 0 ? { startOffset: musicStartOffset } : {}) }
        : null,
      ...(background ? { background } : {}),
    };
  });
}

/**
 * Synchronous variant builder (backward compatible with all existing tests and callers).
 */
export function buildVariants(input: LabInput, optionsOrCount: VariantInput = 1): EditRecipe[] {
  return assembleVariants(input, optionsOrCount);
}

/**
 * Asynchronous variant builder that engages the AI Edit Director (Gemini).
 * If AI proposal fails, times out, or produces invalid output, it automatically falls back
 * to the Phase 2 deterministic B-roll planner.
 */
export async function buildVariantsWithDirector(
  input: LabInput,
  optionsOrCount: VariantInput = 1
): Promise<EditRecipe[]> {
  const count = typeof optionsOrCount === 'number' ? optionsOrCount : optionsOrCount.length;
  const clips: LabClip[] = input.clips.map((c) => ({
    ...c,
    cues: input.captions.source === 'speech' ? cleanCues(c.cues) : [],
  }));
  const smart = !clips.some((c) => c.kind === 'photo') && input.editing === 'smart' && clips.some((c) => c.shots?.some((s) => s.keep));
  const hasSpeechShots = clips.some((c) => c.shots?.some((s) => s.keep && s.hasSpeech));
  const hasBrollShots = clips.some((c) => c.shots?.some((s) => s.keep && !s.hasSpeech && s.quality >= 3));
  const useBrollOverlays = smart && hasSpeechShots && hasBrollShots;

  if (!useBrollOverlays) {
    return buildVariants(input, optionsOrCount);
  }

  const targetSeconds = Math.max(8, Math.min(90, input.targetSeconds || DEFAULT_TARGET_SECONDS));
  const transitionSeconds = SHORT_CROSSFADE_SECONDS;

  const cuts = extractSpeechBlocks(clips, targetSeconds).map((seg) => {
    const clip = clips.find((c) => c.key === seg.key)!;
    const endSec = seg.end ?? clip.durationSeconds ?? (seg.start + 10);
    const cues = cuesForCut(clip.cues, seg.start, endSec, input.captions.keywords);
    return {
      key: seg.key,
      ...(clip.filename ? { filename: clip.filename } : {}),
      start: seg.start,
      end: endSec,
      label: seg.label,
      ...(cues.length ? { cues } : {}),
    };
  });

  const segmentDurations = cuts.map((c) => (c.end ?? 10) - c.start);
  const speechTimelineCues = placeCuesOnTimeline(cuts, segmentDurations, transitionSeconds, input.captions.keywords);
  const totalNarration = Math.max(1, segmentDurations.reduce((sum, d) => sum + d, 0) - transitionSeconds * (cuts.length - 1));

  try {
    const aiOverlays = await planSmartEditsWithDirector({
      clips,
      speechCues: speechTimelineCues,
      totalNarrationDuration: totalNarration,
      projectName: input.facts.projectName.trim(),
      orgName: input.facts.orgName.trim(),
      language: input.captions.language,
      targetSeconds,
    });
    return assembleVariants(input, optionsOrCount, aiOverlays);
  } catch (err) {
    // If anything fails in AI plan, assembleVariants handles fallback to buildBrollPlan
    return assembleVariants(input, optionsOrCount);
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Splits a cue into sequential word tokens with proportional time interpolation
 * and keyword detection. Never splits inside Indic characters.
 */
export function splitCueIntoWords(cue: { start: number; end: number; text: string }, keywords?: string[]): CueWord[] {
  const rawText = String(cue.text || '').trim();
  if (!rawText) return [];
  const tokens = rawText.split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];

  const kwList = (keywords || [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);

  const checkIsKeyword = (token: string): boolean => {
    const cleanWord = token.toLowerCase().replace(/^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu, '');
    if (!cleanWord) return false;
    for (const kw of kwList) {
      if (kw === cleanWord) return true;
      const kwTokens = kw.split(/\s+/);
      if (kwTokens.includes(cleanWord)) return true;
    }
    if (!kwList.length) {
      if (/^(\d+\s*bhk|rera|\d+\s*cr|\d+\s*lakh|sqft|luxury|penthouse|villa)$/i.test(cleanWord)) {
        return true;
      }
    }
    return false;
  };

  const totalDuration = Math.max(0.1, cue.end - cue.start);
  if (tokens.length === 1) {
    return [
      {
        text: tokens[0],
        start: round2(cue.start),
        end: round2(cue.end),
        isKeyword: checkIsKeyword(tokens[0]),
      },
    ];
  }

  const weights = tokens.map((t) => Math.max(1, t.length));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);

  const words: CueWord[] = [];
  let currentStart = cue.start;

  for (let i = 0; i < tokens.length; i++) {
    const isLast = i === tokens.length - 1;
    const wordDuration = isLast ? cue.end - currentStart : (totalDuration * weights[i]) / totalWeight;
    const wordEnd = isLast ? cue.end : currentStart + wordDuration;

    words.push({
      text: tokens[i],
      start: round2(currentStart),
      end: round2(wordEnd),
      isKeyword: checkIsKeyword(tokens[i]),
    });
    currentStart = wordEnd;
  }

  return words;
}

/** Sorts cues, drops empty ones, fixes bad or overlapping times, and populates word timings */
export function cleanCues(cues: CaptionCue[] | undefined, maxSeconds = Infinity, keywords?: string[]): CaptionCue[] {
  const sorted = (cues || [])
    .map((c) => ({
      start: Number(c.start),
      end: Number(c.end),
      text: String(c.text ?? '').trim(),
      words: Array.isArray(c.words) ? c.words : undefined,
    }))
    .filter((c) => c.text && Number.isFinite(c.start) && Number.isFinite(c.end) && c.start >= 0 && c.start < maxSeconds)
    .sort((a, b) => a.start - b.start);

  const out: CaptionCue[] = [];
  sorted.forEach((c, i) => {
    const next = sorted[i + 1];
    let end = Math.min(c.end, maxSeconds);
    if (end - c.start < 0.6) end = c.start + 0.6; // keep every caption readable
    if (next && end > next.start - 0.05) end = next.start - 0.05; // never overlap the next caption
    end = Math.min(end, maxSeconds);
    if (end > c.start) {
      const cueObj: CaptionCue = {
        start: round2(c.start),
        end: round2(end),
        text: c.text,
      };
      cueObj.words = splitCueIntoWords(cueObj, keywords);
      out.push(cueObj);
    }
  });
  return out;
}

/** Captions that are spoken inside [start, end] of a clip, re-timed from the start of the cut */
export function cuesForCut(cues: CaptionCue[] | undefined, start: number, end: number, keywords?: string[]): CaptionCue[] {
  const out: CaptionCue[] = [];
  for (const cue of cues || []) {
    const overlap = Math.min(cue.end, end) - Math.max(cue.start, start);
    // Keep a caption only if most of it is inside the cut
    if (overlap < Math.min(0.5, (cue.end - cue.start) / 2)) continue;
    out.push({
      start: round2(Math.max(cue.start, start) - start),
      end: round2(Math.min(cue.end, end) - start),
      text: cue.text,
    });
  }
  return cleanCues(out, end - start, keywords);
}

/**
 * Moves each cut's cues onto the merged timeline.
 * Cut i starts at sum(previous durations) - i × crossfade.
 */
export function placeCuesOnTimeline(
  cuts: Array<{ cues?: CaptionCue[] }>,
  segmentDurations: number[],
  crossfadeSeconds: number,
  keywords?: string[]
): CaptionCue[] {
  const all: CaptionCue[] = [];
  let offset = 0;
  cuts.forEach((cut, i) => {
    const duration = segmentDurations[i] ?? 0;
    for (const cue of cleanCues(cut.cues, duration, keywords)) {
      const shiftedStart = round2(offset + cue.start);
      const shiftedEnd = round2(offset + cue.end);
      const shiftedWords = (cue.words || []).map((w) => ({
        text: w.text,
        start: round2(offset + w.start),
        end: round2(offset + w.end),
        isKeyword: w.isKeyword,
      }));
      all.push({
        start: shiftedStart,
        end: shiftedEnd,
        text: cue.text,
        words: shiftedWords.length ? shiftedWords : splitCueIntoWords({ start: shiftedStart, end: shiftedEnd, text: cue.text }, keywords),
      });
    }
    const isSameClip =
      cuts.length > i + 1 &&
      Boolean((cuts[i] as any).key) &&
      (cuts[i] as any).key === (cuts[i + 1] as any).key;
    const trans = isSameClip ? SAME_CLIP_TRANSITION_SECONDS : crossfadeSeconds;
    offset += duration - trans;
  });
  return all;
}
