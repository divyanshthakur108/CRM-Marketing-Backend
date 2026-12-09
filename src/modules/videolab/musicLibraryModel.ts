import { Schema, model, Document, Types } from 'mongoose';

/** One licensed background-music track. The library starts empty: nothing is seeded. */
export interface IMusicTrack extends Document {
  title: string;
  mood?: string;
  durationSec: number;
  /** Storage key of the audio file (video-lab/library/<uuid>.mp3 ...) */
  key: string;
  licence: { source: string; type: string; url?: string; attribution?: string };
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const musicTrackSchema = new Schema<IMusicTrack>(
  {
    title: { type: String, required: true, trim: true },
    mood: { type: String, trim: true },
    durationSec: { type: Number, required: true, min: 0 },
    key: { type: String, required: true, unique: true },
    licence: {
      source: { type: String, required: true, trim: true },
      type: { type: String, required: true, trim: true },
      url: { type: String, trim: true },
      attribution: { type: String, trim: true },
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

export const MusicTrack = model<IMusicTrack>('VideoLabMusicTrack', musicTrackSchema);
