import { Schema, model, Document, Types } from 'mongoose';

export type FollowUpStatus = 'OPEN' | 'DONE' | 'CANCELLED';

/** "Call this lead back on Friday": a dated task on a lead, owned by one team member */
export interface IFollowUp extends Document {
  organizationId: Types.ObjectId;
  leadId: Types.ObjectId;
  title: string;
  dueAt: Date;
  assignedTo: Types.ObjectId;
  createdBy: Types.ObjectId;
  status: FollowUpStatus;
  outcome?: string;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const followUpSchema = new Schema<IFollowUp>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    dueAt: { type: Date, required: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: ['OPEN', 'DONE', 'CANCELLED'], default: 'OPEN' },
    outcome: { type: String, trim: true, maxlength: 1000 },
    completedAt: { type: Date },
  },
  { timestamps: true }
);

followUpSchema.index({ organizationId: 1, status: 1, dueAt: 1 });
followUpSchema.index({ organizationId: 1, leadId: 1 });

export const FollowUp = model<IFollowUp>('FollowUp', followUpSchema);
