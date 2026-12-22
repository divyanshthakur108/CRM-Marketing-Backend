import { connectDB } from './config/db.js';
import mongoose from 'mongoose';
import { jobQueue } from './queue/jobQueue.js';
import { creativeService } from './modules/ai/creativeService.js';
import { logger } from './config/logger.js';
import { IJob } from './models/Job.js';
import { isOrganicGateRefusal } from './modules/meta/organicGate.js';

let isRunning = true;

/** Every queue the worker serves. A queue missing here is never run (appointment reminders sat unprocessed in 'reminders'). */
export const WORKER_QUEUES = ['media-rendering', 'reminders'] as const;

/**
 * Processes a single job if available.
 * Returns true if a job was found and processed, false otherwise.
 */
export async function processNextJob(queueName: string = 'media-rendering'): Promise<IJob | null> {
  const job = await jobQueue.claimNextJob(queueName);
  if (!job) return null;

  logger.info({ jobId: job._id, type: job.jobType }, 'Worker claimed job for execution');

  try {
    if (job.jobType === 'GENERATE_CREATIVE') {
      const { planItemId, organizationId } = job.payload as {
        planItemId: string;
        organizationId: string;
      };

      if (!planItemId || !organizationId) {
        throw new Error('Missing planItemId or organizationId in job payload');
      }

      const creative = await creativeService.generateCreativeForPlanItem(
        organizationId,
        planItemId
      );

      const completed = await jobQueue.completeJob(job._id, {
        creativeId: creative._id.toString(),
        version: creative.version,
        headline: creative.headline,
        status: creative.status,
      });

      logger.info(
        { jobId: job._id, creativeId: creative._id, version: creative.version },
        'Worker successfully completed creative generation job'
      );
      return completed || job;
    } else if (job.jobType === 'PUBLISH_ORGANIC') {
      const { publishingService } = await import('./modules/publishing/publishingService.js');
      const { planItemId, organizationId } = job.payload as {
        planItemId: string;
        organizationId: string;
      };

      const post = await publishingService.publishOrganicPost(organizationId, planItemId);
      const completed = await jobQueue.completeJob(job._id, {
        publishedPostId: post._id.toString(),
        metaPostId: post.metaPostId,
        postUrl: post.postUrl,
        status: post.status,
      });

      logger.info(
        { jobId: job._id, metaPostId: post.metaPostId },
        'Worker successfully completed organic publish job'
      );
      return completed || job;
    } else if (job.jobType === 'PUBLISH_PAID_AD') {
      const { adCampaignService } = await import('./modules/publishing/adCampaignService.js');
      const { campaignId, organizationId } = job.payload as {
        campaignId: string;
        organizationId: string;
      };

      // only an owner-approved campaign can be continued, and only while its approver may still authorize spend
      const { Campaign } = await import('./models/Campaign.js');
      const approval = await Campaign.findOne({ _id: campaignId, organizationId }).select('approvedBy');
      const campaign = await adCampaignService.resume(organizationId, campaignId, { userId: String(approval?.approvedBy ?? '') });
      const completed = await jobQueue.completeJob(job._id, {
        campaignId: campaign._id.toString(),
        metaCampaignId: campaign.metaCampaignId,
        metaAdId: campaign.metaAdId,
        completedSteps: campaign.completedSteps,
        status: campaign.status,
      });

      logger.info(
        { jobId: job._id, metaCampaignId: campaign.metaCampaignId },
        'Worker successfully completed paid ad deployment job'
      );
      return completed || job;
    } else if (job.jobType === 'APPOINTMENT_REMINDER') {
      const { processAppointmentReminder } = await import('./modules/appointments/reminderService.js');
      const result = await processAppointmentReminder(job);
      const completed = await jobQueue.completeJob(job._id, { ...result });
      logger.info({ jobId: job._id, ...result }, 'Worker processed appointment reminder');
      return completed || job;
    } else if (job.jobType === 'GENERATE_CREATIVE_SET') {
      const { creativeEngineService } = await import('./modules/ai/creativeEngineService.js');
      await creativeEngineService.processCreativeSetJob(job);
      const completed = await jobQueue.completeJob(job._id, { completedAt: new Date() });
      logger.info({ jobId: job._id }, 'Worker completed creative set generation job');
      return completed || job;
    } else if (job.jobType === 'GENERATE_STUDIO_BATCH') {
      const { aiStudioService } = await import('./modules/ai/aiStudioService.js');
      const { batchId, organizationId, projectId, targetCount, stylePreset, mode } = job.payload as any;
      await aiStudioService.processStudioBatchJob(batchId, organizationId, projectId, { targetCount, stylePreset, mode });
      const completed = await jobQueue.completeJob(job._id, { batchId, completedAt: new Date() });
      logger.info({ jobId: job._id, batchId }, 'Worker completed studio batch generation job');
      return completed || job;
    } else {
      // Future job types or generic no-op completion
      const completed = await jobQueue.completeJob(job._id, { processedAt: new Date() });
      return completed || job;
    }
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Unknown execution error in worker';
    // The safety gate said no on purpose. The same job would be refused again, so it ends here instead of retrying.
    if (isOrganicGateRefusal(err)) {
      logger.warn({ jobId: job._id, code: err.code }, 'Worker: organic post refused by the safety gate; job not retried');
      return (await jobQueue.failJobPermanently(job._id, `${err.code}: ${errorMsg}`, err.code)) || job;
    }
    logger.error({ jobId: job._id, err }, 'Worker failed executing job');
    await jobQueue.failJob(job._id, errorMsg);
    return job;
  }
}

/**
 * Continuous polling loop for standalone worker daemon.
 */
export async function startWorkerLoop(pollIntervalMs: number = 1500): Promise<void> {
  logger.info('Starting background worker loop...');
  isRunning = true;

  while (isRunning) {
    try {
      let processed = false;
      for (const queue of WORKER_QUEUES) {
        if (await processNextJob(queue)) processed = true;
      }
      if (!processed) {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
    } catch (err) {
      logger.error({ err }, 'Unhandled error in worker loop iteration');
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  logger.info('Background worker loop stopped cleanly');
}

export function stopWorker(): void {
  isRunning = false;
}

// Standalone execution entry
if (process.argv[1]?.endsWith('worker.ts') || process.argv[1]?.endsWith('worker.js')) {
  (async () => {
    try {
      await connectDB();
      logger.info('Connected to MongoDB for background worker');

      const shutdown = async () => {
        logger.info('Shutting down background worker...');
        stopWorker();
        await mongoose.disconnect();
        process.exit(0);
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      await startWorkerLoop();
    } catch (err) {
      logger.fatal({ err }, 'Worker process startup failure');
      process.exit(1);
    }
  })();
}
