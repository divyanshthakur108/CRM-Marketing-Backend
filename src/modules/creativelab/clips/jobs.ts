import { Types } from 'mongoose';
import { logger } from '../../../config/logger.js';
import { CreativeLabJob, type ICreativeLabJob, type IJobStep, type JobType } from './model.js';

/**
 * Background jobs for the clip library. The queue is the database: a job is a row with a status, a percentage and a
 * step log. One heavy job runs at a time in this server process. After a restart, jobs that were waiting or running
 * are picked up again (`resumeJobs`), up to MAX_ATTEMPTS tries.
 */
export const MAX_ATTEMPTS = 3;

export interface JobContext {
  job: ICreativeLabJob;
  /** Writes one line to the job's log (and the AI call details, when there was one) */
  step: (name: string, extra?: Partial<Omit<IJobStep, 'at' | 'name'>>) => Promise<void>;
  progress: (percent: number, stage?: string) => Promise<void>;
}
export type JobHandler = (ctx: JobContext) => Promise<void>;

const handlers = new Map<JobType, JobHandler>();
/** Job types that make a PAID AI call. After a restart these are never run again on their own: the user must approve again */
const paidTypes = new Set<JobType>();
export const registerJobHandler = (type: JobType, fn: JobHandler, opts: { paid?: boolean } = {}) => {
  handlers.set(type, fn);
  if (opts.paid) paidTypes.add(type);
};

let pumping: Promise<void> | null = null;

export async function enqueueJob(input: { type: JobType; sourceId: Types.ObjectId | string; projectId: Types.ObjectId | string; organizationId?: Types.ObjectId | string | null; createdBy: Types.ObjectId | string; clipIds?: Array<Types.ObjectId | string> }) {
  const job = await CreativeLabJob.create({
    clipIds: input.clipIds,
    type: input.type,
    sourceId: input.sourceId,
    projectId: input.projectId,
    organizationId: input.organizationId || undefined,
    createdBy: input.createdBy,
    status: 'QUEUED',
    stage: 'Waiting',
  });
  void pump();
  return job;
}

/** Starts the worker if it is not already running. Safe to call any number of times. */
export function pump(): Promise<void> {
  if (!pumping) {
    pumping = (async () => {
      for (;;) {
        const job = await CreativeLabJob.findOneAndUpdate(
          { status: 'QUEUED' },
          { $set: { status: 'RUNNING', startedAt: new Date(), stage: 'Starting' }, $inc: { attempts: 1 } },
          { sort: { createdAt: 1 }, new: true }
        );
        if (!job) return;
        await run(job);
      }
    })()
      .catch((err) => logger.error({ err }, 'Clip library worker stopped'))
      .finally(() => {
        pumping = null;
      });
  }
  return pumping;
}

async function run(job: ICreativeLabJob) {
  const handler = handlers.get(job.type);
  const started = Date.now();
  const ctx: JobContext = {
    job,
    step: async (name, extra = {}) => {
      await CreativeLabJob.updateOne({ _id: job._id }, { $push: { steps: { at: new Date(), name, ...extra } }, $set: { stage: name } });
    },
    progress: async (percent, stage) => {
      await CreativeLabJob.updateOne({ _id: job._id }, { $set: { progress: Math.max(0, Math.min(100, Math.round(percent))), ...(stage ? { stage } : {}) } });
    },
  };
  try {
    if (!handler) throw new Error(`No handler for job type "${job.type}"`);
    await handler(ctx);
    await CreativeLabJob.updateOne({ _id: job._id }, { $set: { status: 'DONE', progress: 100, stage: 'Done', finishedAt: new Date() }, $unset: { error: 1 } });
  } catch (err) {
    const message = (err as Error).message || 'Failed';
    logger.error({ jobId: String(job._id), type: job.type, error: message }, 'Clip library job failed');
    await CreativeLabJob.updateOne(
      { _id: job._id },
      { $set: { status: 'FAILED', error: message.slice(0, 600), stage: 'Failed', finishedAt: new Date() }, $push: { steps: { at: new Date(), name: 'Failed', error: message.slice(0, 600), ms: Date.now() - started } } }
    );
    await failHooks.get(job.type)?.(job, message);
  }
}

type FailHook = (job: ICreativeLabJob, message: string) => Promise<void>;
const failHooks = new Map<JobType, FailHook>();
/** What to do to the record a job was working on when the job fails (e.g. mark the source video FAILED) */
export const registerFailHook = (type: JobType, fn: FailHook) => failHooks.set(type, fn);

export const INTERRUPTED_MESSAGE = 'The server restarted while this was running. Nothing was sent again. Approve it to run it again (1 AI request).';

/**
 * After a restart: running FREE jobs were cut off, so they go back to the queue (or fail after MAX_ATTEMPTS).
 * A job that makes a paid AI call is NOT re-run: it stops as FAILED and the user is asked to approve it again.
 * Returns how many were put back in the queue.
 */
export async function resumeJobs(): Promise<number> {
  const stuck = await CreativeLabJob.find({ status: 'RUNNING' });
  let back = 0;
  for (const job of stuck) {
    if (paidTypes.has(job.type)) {
      await CreativeLabJob.updateOne({ _id: job._id }, { $set: { status: 'FAILED', error: INTERRUPTED_MESSAGE, stage: 'Waiting for approval', finishedAt: new Date() }, $push: { steps: { at: new Date(), name: 'Stopped by a server restart', error: INTERRUPTED_MESSAGE } } });
      await failHooks.get(job.type)?.(job, INTERRUPTED_MESSAGE);
    } else if (job.attempts >= MAX_ATTEMPTS) {
      await CreativeLabJob.updateOne({ _id: job._id }, { $set: { status: 'FAILED', error: 'The server restarted too many times while this was running.', finishedAt: new Date() } });
      await failHooks.get(job.type)?.(job, 'The server restarted too many times while this was running.');
    } else {
      await CreativeLabJob.updateOne({ _id: job._id }, { $set: { status: 'QUEUED', stage: 'Waiting (restarted)', progress: 0 } });
      back++;
    }
  }
  void pump();
  return back;
}
