/**
 * Background music for Studio reels. The track is levelled first, so every song plays at the same
 * loudness; with a voice it is set well below it and pushed down further while someone speaks.
 */
import { MusicTrack } from '../../videolab/musicLibraryModel.js';
import { MUSIC_KEY, assertMusicStartOffset } from '../../videolab/musicLibrary.js';
import { LAB_ASSET_KEY } from '../../videolab/service.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { probeMedia } from '../../../utils/ffmpeg.js';
import { AppError } from '../../../utils/AppError.js';

/** Music level under a voice when none is chosen (same as the Video Lab's first preset) */
export const DEFAULT_MUSIC_VOLUME = 0.22;

export interface ReelMusic {
  key: string;
  name: string;
  /** 0 to 1 */
  volume: number;
  startSeconds: number;
  /** The credit line the track's licence asks for; shown on the closing card */
  credit?: string;
}

/** Checks the chosen track really is an uploaded audio file and that the start point is inside it */
export async function resolveReelMusic(input: { key: string; volume?: number; startSeconds?: number }): Promise<ReelMusic> {
  if (!LAB_ASSET_KEY.test(input.key) || !MUSIC_KEY.test(input.key)) {
    throw AppError.badRequest('Pick a music file (MP3, M4A, AAC or WAV) from the library or upload one.', 'REEL_BAD_MUSIC');
  }
  const startSeconds = Math.max(0, Number(input.startSeconds) || 0);
  let seconds: number | undefined;
  try {
    seconds = (await probeMedia(await defaultStorage.ensureLocal(input.key))).durationSeconds;
  } catch {
    throw AppError.badRequest('Could not read that music file. Upload it again.', 'REEL_BAD_MUSIC');
  }
  assertMusicStartOffset(startSeconds, seconds);
  const track = await MusicTrack.findOne({ key: input.key }).lean();
  const volume = Number(input.volume);
  return {
    key: input.key,
    name: track?.title || 'Uploaded music',
    volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : DEFAULT_MUSIC_VOLUME,
    startSeconds,
    credit: track?.licence.attribution || undefined,
  };
}

/**
 * Filter graph for the reel's sound, ending in [a]. `voiceInput` and `musicInput` are ffmpeg input numbers.
 * The music input must be looped by the caller so a short track covers the whole reel.
 */
export function reelAudioGraph(o: { voiceInput?: number; musicInput?: number; volume?: number; total: number }): string[] {
  const { voiceInput, musicInput, total } = o;
  const volume = o.volume ?? DEFAULT_MUSIC_VOLUME;
  const voice = `[${voiceInput}:a]adelay=350:all=1,loudnorm=I=-16:TP=-1.5:LRA=11`;
  if (musicInput === undefined) return voiceInput === undefined ? [] : [`${voice},apad[a]`];

  const fadeOut = Math.max(0, total - 2).toFixed(2);
  // alone, the default setting gives normal listening loudness; under a voice it is a quiet bed
  const level = voiceInput === undefined ? Math.min(1.4, volume / DEFAULT_MUSIC_VOLUME) : volume;
  const music = `[${musicInput}:a]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,aformat=channel_layouts=stereo,volume=${level.toFixed(3)},afade=t=in:d=0.8,afade=t=out:st=${fadeOut}:d=2`;
  if (voiceInput === undefined) return [`${music}[a]`];
  return [
    `${voice},aresample=48000,aformat=channel_layouts=stereo,apad,asplit=2[voice][sc]`,
    `${music}[m]`,
    `[m][sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[duck]`,
    `[voice][duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]`,
  ];
}
