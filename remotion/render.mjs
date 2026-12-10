// usage: node render.mjs <job.json>   job = { props, publicDir, bundleDir, out, browser, scale }
// publicDir holds only this reel's files, so one client's media can never reach another client's video.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const here = path.dirname(fileURLToPath(import.meta.url));

const serveUrl = await bundle({ entryPoint: path.join(here, 'src/index.tsx'), publicDir: job.publicDir, outDir: job.bundleDir });
const options = { serveUrl, inputProps: job.props, browserExecutable: job.browser || null, chromiumOptions: { gl: 'angle' }, timeoutInMilliseconds: 90000 };
const composition = await selectComposition({ ...options, id: 'Reel' });
let last = -1;
await renderMedia({
  ...options,
  composition,
  codec: 'h264',
  crf: 18,
  pixelFormat: 'yuv420p',
  muted: true,
  concurrency: 3,
  scale: job.scale || 1,
  outputLocation: job.out,
  onProgress: ({ progress }) => {
    const p = Math.floor(progress * 100);
    if (p >= last + 5) {
      last = p;
      console.log(`PROGRESS ${p}`);
    }
  },
});
console.log('DONE');
process.exit(0);
