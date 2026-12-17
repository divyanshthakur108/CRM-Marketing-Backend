/**
 * First real Facebook Reel test, run by hand on your own machine.
 *
 *   META_TEST_PAGE_TOKEN=<fresh Page token> META_TEST_PAGE_ID=<test Page id> \
 *   META_REEL_ALLOWED_PAGE_IDS=<same id> \
 *   npx tsx src/scripts/reelSmokeTest.ts <path/to/video.mp4> --draft --confirm
 *
 * - Saves as a private DRAFT unless you pass --publish.
 * - Refuses to run without --confirm, and refuses any Page that is not on META_REEL_ALLOWED_PAGE_IDS.
 * - --dry-run checks the file and settings and stops before any network call.
 * - The token is read from the environment only. It is never printed, logged or saved.
 */
import fs from 'fs';
import { GraphReelClient, MetaGraphError } from '../modules/meta/reels/graphReelClient.js';
import { checkReelFile } from '../modules/meta/reels/reelFormatCheck.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const flag = (n: string) => args.includes(`--${n}`);

function fail(msg: string): never {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

async function main() {
  const token = process.env.META_TEST_PAGE_TOKEN || '';
  const pageId = process.env.META_TEST_PAGE_ID || '';
  const allowed = (process.env.META_REEL_ALLOWED_PAGE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);

  if (!file) fail('Give the path of an MP4 file.');
  if (!file.toLowerCase().endsWith('.mp4')) fail('The file must be an .mp4');
  if (!fs.existsSync(file)) fail('File not found.');
  const size = fs.statSync(file).size;
  if (size === 0) fail('The file is empty.');
  if (!token) fail('META_TEST_PAGE_TOKEN is not set.');
  if (!pageId) fail('META_TEST_PAGE_ID is not set.');
  if (!allowed.includes(pageId)) fail('This Page is not in META_REEL_ALLOWED_PAGE_IDS. Only the test Page may be used.');

  const format = await checkReelFile(file).catch((e: Error) => fail(e.message));
  console.log(`Video: ${format.summary}`);
  format.warnings.forEach((w) => console.log(`  note: ${w}`));
  if (!format.ok) {
    format.problems.forEach((p) => console.error(`  problem: ${p}`));
    fail('This video does not meet Facebook Reel rules.');
  }
  console.log('✔ Video format is accepted by Facebook Reels.');

  const publish = flag('publish');
  console.log(`File: ${file} (${(size / 1048576).toFixed(1)} MB)`);
  console.log(`Page id: ${pageId}`);
  console.log(`Mode: ${publish ? 'PUBLIC PUBLISH' : 'private DRAFT'}`);
  if (flag('dry-run')) {
    console.log('✔ Dry run: everything looks fine. No request was sent to Facebook.');
    return;
  }
  if (!flag('confirm')) fail('Add --confirm to approve sending this video to Facebook.');

  const client = new GraphReelClient();
  try {
    console.log('1/4 Starting upload…');
    const { videoId, uploadUrl } = await client.start(pageId, token);
    console.log(`2/4 Uploading (video id ${videoId})…`);
    await client.uploadLocalFile(uploadUrl, token, file);
    console.log('3/4 Finishing…');
    await client.finish(pageId, token, {
      videoId,
      description: 'RealCRM test reel',
      state: publish ? 'PUBLISHED' : 'DRAFT',
      isAiGenerated: flag('ai'),
    });
    console.log('4/4 Waiting for Facebook to process…');
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const s = await client.status(videoId, token);
      console.log(`   status: ${s.videoStatus}${s.publishStatus ? ` / ${s.publishStatus}` : ''}`);
      if (s.videoStatus === 'error' || s.videoStatus === 'upload_failed') fail(`Facebook error: ${s.errorMessage || s.videoStatus}`);
      if (s.videoStatus === 'ready' && s.publishStatus && s.publishStatus !== 'error') {
        console.log(`✔ Done. Video id ${videoId}, state: ${s.publishStatus}.`);
        return;
      }
    }
    fail('Still processing after about 3 minutes. Check the Page in Facebook, then re-run status later.');
  } catch (err) {
    if (err instanceof MetaGraphError) fail(`Facebook said: ${err.message}${err.code ? ` (code ${err.code})` : ''}`);
    throw err;
  }
}

main().catch(() => fail('Unexpected error (details hidden to keep secrets out of logs).'));
