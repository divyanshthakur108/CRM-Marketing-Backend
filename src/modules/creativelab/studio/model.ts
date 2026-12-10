import mongoose, { Schema, Document, Types } from 'mongoose';
import { CREATIVE_LAB_DB } from '../model.js';

/**
 * Video Studio records (Creative Lab): narration takes and rendered reels.
 * Same test database as the rest of Creative Lab, so nothing here touches real projects.
 */
const labDb = mongoose.connection.useDb(CREATIVE_LAB_DB, { useCache: true });

export type VoiceStatus = 'WORKING' | 'READY' | 'APPROVED' | 'REJECTED' | 'FAILED';
export type ReelStatus = 'QUEUED' | 'RENDERING' | 'DONE' | 'FAILED';

export interface IVoiceLine {
  text: string;
  /** Roman-letter caption shown on screen; *word* marks the gold keyword */
  caption?: string;
}

export interface ICreativeLabVoice extends Document {
  organizationId?: Types.ObjectId;
  projectId: Types.ObjectId;
  createdBy: Types.ObjectId;
  voiceName: string;
  ttsModel: string;
  pace: 'slow' | 'normal' | 'brisk';
  language?: 'pa' | 'hi' | 'en';
  lines: IVoiceLine[];
  status: VoiceStatus;
  key?: string;
  url?: string;
  durationSeconds?: number;
  /** Requests sent to the speech model for this take (always 0 or 1) */
  requests: number;
  error?: string;
  createdAt: Date;
  updatedAt: Date;
}

const voiceSchema = new Schema<ICreativeLabVoice>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    voiceName: { type: String, required: true },
    ttsModel: { type: String, required: true },
    pace: { type: String, enum: ['slow', 'normal', 'brisk'], default: 'normal' },
    language: { type: String, enum: ['pa', 'hi', 'en'], default: 'pa' },
    lines: [{ _id: false, text: { type: String, required: true }, caption: String }],
    status: { type: String, enum: ['WORKING', 'READY', 'APPROVED', 'REJECTED', 'FAILED'], default: 'WORKING', index: true },
    key: String,
    url: String,
    durationSeconds: Number,
    requests: { type: Number, default: 0 },
    error: String,
  },
  { timestamps: true }
);

export interface IReelScene {
  /** media = a photo or video of the project; the others are drawn from the client's own details */
  kind?: 'media' | 'map' | 'facts' | 'amenities' | 'price';
  /** Missing for map and facts scenes */
  assetId?: Types.ObjectId;
  /** Map scene: the places shown, copied from the project's details when the reel was made */
  places?: Array<{ name: string; label: string; km?: number }>;
  /** Amenities scene and price scene (animated style only), copied from the project's details */
  items?: string[];
  price?: string;
  /** Facts scene: what was shown, copied from the project's details when the reel was made */
  facts?: { counters: Array<{ value: number; label: string }>; chips: string[]; amenities: string[]; rera?: string };
  /** Which version of the file was used: the approved cleaned copy or the untouched original */
  source: 'original' | 'cleaned';
  /** Set when the file used is an AI-enhanced photo, so the reel can say so on screen */
  aiEnhanced?: boolean;
  startSeconds: number;
  durationSeconds: number;
  motion: 'push' | 'pull' | 'drift' | 'tilt';
  label?: string;
  caption?: string;
}

export interface ICreativeLabReel extends Document {
  organizationId?: Types.ObjectId;
  projectId: Types.ObjectId;
  createdBy: Types.ObjectId;
  title: string;
  template: 'dark-gold' | 'clean';
  /** classic = ffmpeg (default); animated = Remotion */
  engine?: 'classic' | 'animated';
  scenes: IReelScene[];
  voiceId?: Types.ObjectId;
  /** Background music mixed into the reel */
  music?: { key: string; name: string; volume: number; startSeconds: number; credit?: string };
  captions: boolean;
  /** How scenes change: fade, wipe, reveal (circle) or blur */
  transition?: 'fade' | 'wipe' | 'reveal' | 'blur';
  /** Closing card with the client's contact and RERA number, from the project details */
  endCard?: { contact?: string; rera?: string; logo: boolean };
  status: ReelStatus;
  stage?: string;
  progress: number;
  key?: string;
  url?: string;
  durationSeconds?: number;
  sizeBytes?: number;
  /** Plain-language notes shown to the user (even caption timing, held last frame, ...) */
  notes: string[];
  /** What the automatic check found in the finished video */
  quality?: { passed: boolean; checks: Array<{ name: string; status: 'pass' | 'warn' | 'fail'; detail: string }> };
  error?: string;
  renderMs?: number;
  createdAt: Date;
  updatedAt: Date;
}

const reelSchema = new Schema<ICreativeLabReel>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    template: { type: String, enum: ['dark-gold', 'clean'], default: 'dark-gold' },
    engine: { type: String, enum: ['classic', 'animated'], default: 'classic' },
    scenes: [
      {
        _id: false,
        kind: { type: String, enum: ['media', 'map', 'facts', 'amenities', 'price'], default: 'media' },
        items: { type: [String], default: undefined },
        price: String,
        assetId: { type: Schema.Types.ObjectId, ref: 'CreativeLabAsset' },
        places: [{ _id: false, name: String, label: String, km: Number }],
        facts: {
          type: new Schema({ counters: [{ _id: false, value: Number, label: String }], chips: [String], amenities: [String], rera: String }, { _id: false }),
          default: undefined,
        },
        source: { type: String, enum: ['original', 'cleaned'], default: 'original' },
        aiEnhanced: Boolean,
        startSeconds: { type: Number, default: 0 },
        durationSeconds: { type: Number, required: true },
        motion: { type: String, enum: ['push', 'pull', 'drift', 'tilt'], default: 'push' },
        label: String,
        caption: String,
      },
    ],
    voiceId: { type: Schema.Types.ObjectId, ref: 'CreativeLabVoice' },
    music: { type: new Schema({ key: String, name: String, volume: Number, startSeconds: Number, credit: String }, { _id: false }), default: undefined },
    captions: { type: Boolean, default: true },
    transition: { type: String, enum: ['fade', 'wipe', 'reveal', 'blur'], default: 'fade' },
    endCard: { type: new Schema({ contact: String, rera: String, logo: Boolean }, { _id: false }), default: undefined },
    status: { type: String, enum: ['QUEUED', 'RENDERING', 'DONE', 'FAILED'], default: 'QUEUED', index: true },
    stage: String,
    progress: { type: Number, default: 0 },
    key: String,
    url: String,
    durationSeconds: Number,
    sizeBytes: Number,
    notes: { type: [String], default: [] },
    quality: {
      type: new Schema({ passed: Boolean, checks: [{ _id: false, name: String, status: String, detail: String }] }, { _id: false }),
      default: undefined,
    },
    error: String,
    renderMs: Number,
  },
  { timestamps: true }
);

export const CreativeLabVoice = labDb.model<ICreativeLabVoice>('CreativeLabVoice', voiceSchema);
export const CreativeLabReel = labDb.model<ICreativeLabReel>('CreativeLabReel', reelSchema);
