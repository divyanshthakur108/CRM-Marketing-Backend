/**
 * Video work writes large temporary files. When RENDER_TEMP_DIR is set, this process (and the ffmpeg
 * programs it starts) uses that folder instead of the system one, which is often on a small drive.
 * Import this first in the entry file.
 */
import fs from 'fs';
import path from 'path';
import { env } from './env.js';
import { logger } from './logger.js';

export function useTempDir(dir: string | undefined, vars: NodeJS.ProcessEnv = process.env): string | null {
  if (!dir?.trim()) return null;
  const full = path.resolve(dir.trim());
  try {
    fs.mkdirSync(full, { recursive: true });
  } catch (err) {
    logger.warn({ err: String(err), dir: full }, 'RENDER_TEMP_DIR cannot be used; the system temp folder is used instead');
    return null;
  }
  // Windows reads TEMP/TMP, Linux and macOS read TMPDIR
  vars.TEMP = vars.TMP = vars.TMPDIR = full;
  return full;
}

useTempDir(env.RENDER_TEMP_DIR);
