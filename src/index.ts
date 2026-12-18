import './config/tempDir.js';
import { createApp } from './app.js';
import { connectDB } from './config/db.js';
import { logger } from './config/logger.js';
import { env } from './config/env.js';
import { initAllIndexes } from './models/initIndexes.js';
import { rollingScheduler } from './scheduler/rollingScheduler.js';
import { reelScheduler } from './modules/meta/reels/reelScheduler.js';
import { adScheduler } from './modules/publishing/adScheduler.js';
import { startWorkerLoop, stopWorker } from './worker.js';
import { resumeJobs } from './modules/creativelab/clips/jobs.js';
import { markStaleRenders } from './modules/creativelab/clips/timeline.js';
import './modules/creativelab/clips/service.js';
import { creativeLabService } from './modules/creativelab/service.js';
import mongoose from 'mongoose';

// Environment configurations loaded from .env
const PORT = env.PORT;

async function bootstrap() {
  const isConnected = await connectDB();

  if (isConnected) {
    await initAllIndexes();
    if (env.NODE_ENV !== 'test') {
      rollingScheduler.startDailyScheduler();
      // Facebook Reels: does nothing unless META_REEL_SCHEDULER_ENABLED=true
      reelScheduler.start();
      adScheduler.start();
      startWorkerLoop().catch((err) => logger.error({ err }, 'Worker loop error'));
      // photos that could not be analysed because every AI service was busy
      if (env.AI_FALLBACK_ENABLED) {
        setInterval(() => void creativeLabService.runDueRetries().catch((err) => logger.error({ err }, 'Could not retry analyses')), 60 * 1000).unref();
      }
      // clip library jobs that were running when the server stopped continue (or fail after 3 tries)
      markStaleRenders().then((n) => n && logger.info(`Marked ${n} unfinished timeline render(s) as failed (free to run again)`)).catch((err) => logger.error({ err }, 'Could not check timeline renders'));
      resumeJobs().then((n) => n && logger.info(`Resumed ${n} clip library job(s)`)).catch((err) => logger.error({ err }, 'Could not resume clip library jobs'));
    }
  } else {
    logger.warn(
      'MongoDB is not connected. API server starting in degraded mode. ' +
      'Health check at /api/v1/health will report db: "disconnected".'
    );
    // When connection is subsequently established, initialize indexes
    mongoose.connection.once('connected', async () => {
      logger.info('MongoDB connection restored. Initializing database indexes...');
      try {
        await initAllIndexes();
        if (env.NODE_ENV !== 'test') {
          rollingScheduler.startDailyScheduler();
        }
      } catch (err: unknown) {
        logger.error({ err }, 'Error initializing indexes after connection restore');
      }
    });
  }

  const app = createApp();

  const HOST = process.env.HOST || '127.0.0.1';
  const server = app.listen(PORT, HOST, () => {
    logger.info(`Backend API server running in ${env.NODE_ENV} mode on http://${HOST}:${PORT}`);
    logger.info(`Health check available at http://${HOST}:${PORT}/api/v1/health`);
  });

  const handleShutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Starting graceful shutdown...`);

    // Force close after 10 seconds if hanging
    const forceTimeout = setTimeout(() => {
      logger.error('Graceful shutdown timed out. Forcing process termination.');
      process.exit(1);
    }, 10000);

    // Stop rolling scheduler & worker loop
    rollingScheduler.stopDailyScheduler();
    reelScheduler.stop();
    adScheduler.stop();
    stopWorker();

    server.close(async (err) => {
      if (err) {
        logger.error({ err }, 'Error closing HTTP server');
        process.exit(1);
      }

      logger.info('HTTP server closed successfully');

      try {
        await mongoose.disconnect();
        logger.info('MongoDB connection closed successfully');
      } catch (dbErr) {
        logger.error({ err: dbErr }, 'Error during MongoDB disconnect');
      } finally {
        clearTimeout(forceTimeout);
        logger.info('Graceful shutdown completed');
        process.exit(0);
      }
    });
  };

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
}

bootstrap().catch((error) => {
  logger.error({ err: error }, 'Fatal error during server bootstrap');
  process.exit(1);
});
