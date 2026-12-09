import { Types } from 'mongoose';
import { MusicTrack, IMusicTrack } from './musicLibraryModel.js';
import { LAB_ASSET_KEY } from './service.js';
import { defaultStorage } from '../../storage/localStorage.adapter.js';
import { probeMedia } from '../../utils/ffmpeg.js';
import { AppError } from '../../utils/AppError.js';

export const MUSIC_KEY = /\.(mp3|m4a|aac|wav)$/;

export interface MusicTrackView {
  id: string;
  title: string;
  mood?: string;
  durationSec: number;
  key: string;
  url: string;
  licence: { source: string; type: string; url?: string };
}

export function toTrackView(doc: Pick<IMusicTrack, 'title' | 'mood' | 'durationSec' | 'key' | 'licence'> & { _id: Types.ObjectId }): MusicTrackView {
  return {
    id: doc._id.toString(),
    title: doc.title,
    ...(doc.mood ? { mood: doc.mood } : {}),
    durationSec: doc.durationSec,
    key: doc.key,
    url: defaultStorage.getUrl(doc.key),
    licence: { source: doc.licence.source, type: doc.licence.type, ...(doc.licence.url ? { url: doc.licence.url } : {}) },
  };
}

/** The library as the page shows it. An empty library is a normal answer, not an error. */
export async function listMusicTracks(): Promise<MusicTrackView[]> {
  const docs = await MusicTrack.find().sort({ title: 1 });
  return docs.map(toTrackView);
}

/**
 * The start point has to be inside the track. `trackSeconds` is the real length read with ffprobe;
 * when it can't be read we say so instead of guessing.
 */
export function assertMusicStartOffset(offsetSeconds: number, trackSeconds: number | undefined): void {
  if (trackSeconds === undefined || !Number.isFinite(trackSeconds) || trackSeconds <= 0) {
    throw AppError.badRequest('Could not read the length of the music track, so the start point cannot be checked.', 'MUSIC_UNREADABLE');
  }
  if (offsetSeconds >= trackSeconds) {
    throw AppError.badRequest(
      `The music start point (${offsetSeconds}s) must be less than the track length (${Math.round(trackSeconds * 10) / 10}s).`,
      'MUSIC_OFFSET_TOO_LONG'
    );
  }
}

/** Adds an uploaded audio file to the library. The licence is required; the length is read from the file. */
export async function registerMusicTrack(
  input: { key: string; title: string; mood?: string; licence: { source: string; type: string; url?: string } },
  adminUserId: string
): Promise<MusicTrackView> {
  if (!LAB_ASSET_KEY.test(input.key) || !MUSIC_KEY.test(input.key)) {
    throw AppError.badRequest('Only an uploaded Video Lab audio file (MP3, M4A, AAC or WAV) can be added to the library.');
  }
  if (await MusicTrack.exists({ key: input.key })) throw AppError.badRequest('This track is already in the library.', 'MUSIC_DUPLICATE');

  let durationSec: number;
  try {
    durationSec = (await probeMedia(await defaultStorage.ensureLocal(input.key))).durationSeconds;
  } catch {
    throw AppError.badRequest('Could not read this audio file. Upload it again.', 'MUSIC_UNREADABLE');
  }
  const doc = await MusicTrack.create({
    title: input.title,
    ...(input.mood ? { mood: input.mood } : {}),
    durationSec: Math.round(durationSec * 10) / 10,
    key: input.key,
    licence: input.licence,
    createdBy: new Types.ObjectId(adminUserId),
  });
  return toTrackView(doc);
}

export async function deleteMusicTrack(id: string): Promise<void> {
  if (!Types.ObjectId.isValid(id)) throw AppError.notFound('Track not found');
  const result = await MusicTrack.deleteOne({ _id: id });
  if (!result.deletedCount) throw AppError.notFound('Track not found');
}
