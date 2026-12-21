/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Facebook feed photo posts (Stage 3, part 1): labels and caption notes, the corner badge on a COPY, the RERA caption rule,
 * file checks, the exactly-once publish path behind the organic gate, and the real adapter's request shape.
 * fetch is replaced wherever the real adapter is used, so nothing leaves this computer.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import sharp from 'sharp';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { Organization, Project, PlanItem, PublishedPost, MetaConnection } from '../src/models/index.js';
import { MediaAsset } from '../src/models/MediaAsset.js';
import { FeedPublication } from '../src/models/FeedPublication.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { mediaService } from '../src/modules/media/service.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { RealMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { planFeedService, feedContentHash, PHOTO_SELECT, finalCaptionOf } from '../src/modules/meta/feed/feedPlanning.js';
import { feedPublishingService } from '../src/modules/meta/feed/feedPublishingService.js';
import { assertCaptionUsable, badgeFor, composeCaption, findReraClaims, labelNote, CAPTION_MAX_CHARS } from '../src/modules/meta/feed/feedLabels.js';
import { checkPhoto, PHOTO_MAX_BYTES } from '../src/modules/meta/feed/photoCheck.js';
import { MetaPhotoError, isDefinitePhotoRejection, photoNeedsReconnect } from '../src/modules/meta/feed/feedErrors.js';
import { isLocalMediaLink } from '../src/modules/meta/feed/localLink.js';

const PAGE = 'PAGE_PHOTO_1';
const TOKEN = 'EAAB_PHOTO_TEST_TOKEN_MUST_NEVER_LEAK_0123456789';
const RERA = 'P52100012345';
const USER = new Types.ObjectId().toString();

const png = (color: string, w = 800, h = 600) => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();
const jpeg = (color: string, w = 800, h = 600) => sharp({ create: { width: w, height: h, channels: 3, background: color } }).jpeg().toBuffer();

describe('feed photo posts', () => {
  let mongod: MongoMemoryServer;
  let orgId: Types.ObjectId;
  let otherOrgId: Types.ObjectId;
  let projectId: Types.ObjectId;
  const orgIds: Types.ObjectId[] = [];
  const before = { adapter: env.META_ADAPTER };
  let logSpies: Array<ReturnType<typeof vi.spyOn>>;
  const logged = () => JSON.stringify(logSpies.flatMap((s) => s.mock.calls));
  let counter = 0;

  async function addImage(opts: { approved?: boolean; illustrative?: boolean; org?: Types.ObjectId; buffer?: Buffer; type?: 'png' | 'jpeg' } = {}) {
    const color = `#${(0x303030 + ++counter * 4321).toString(16).padStart(6, '0').slice(-6)}`;
    const buffer = opts.buffer ?? (opts.type === 'jpeg' ? await jpeg(color) : await png(color));
    const asset = await mediaService.uploadMedia(
      opts.org ?? orgId,
      { buffer, originalname: opts.type === 'jpeg' ? 'flat.jpg' : 'flat.png', mimetype: opts.type === 'jpeg' ? 'image/jpeg' : 'image/png', size: buffer.length },
      { projectId: String(projectId), rightsConsent: true, approvalStatus: opts.approved === false ? 'PENDING' : 'APPROVED', actualOrIllustrative: opts.illustrative ? 'ILLUSTRATIVE' : 'ACTUAL', userId: USER }
    );
    return { asset, buffer };
  }
  const makeItem = (over: Record<string, unknown> = {}) =>
    PlanItem.create({
      organizationId: orgId, planId: new Types.ObjectId(), projectId, projectName: 'Skyline', title: 'Photo post', type: 'POST_4x5', channel: 'FACEBOOK',
      scheduledDate: new Date('2026-12-30'), scheduledTime: '18:00', scheduledAt: new Date('2026-12-30T12:30:00.000Z'), timezone: 'Asia/Kolkata',
      topic: 't', creativeBrief: 'b', approvalStatus: 'DRAFT', publishStatus: 'UNSCHEDULED', ...over,
    } as any);
  const setPhoto = (itemId: any, mediaId: any, over: Record<string, unknown> = {}) =>
    planFeedService.setPhoto(String(orgId), String(itemId), { mediaId: String(mediaId), caption: 'Show flat now open for viewing.', assetLabel: 'ACTUAL', userId: USER, ...over } as any);
  /** Gives the item an approval that matches its content exactly, the way the approval flow will */
  async function approve(itemId: any) {
    const it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
    it.approvalStatus = 'APPROVED';
    it.publishStatus = 'SCHEDULED';
    it.photo!.approvedHash = feedContentHash(it);
    await it.save();
  }
  async function readyItem(label: Record<string, unknown> = {}) {
    const { asset, buffer } = await addImage();
    const item = await makeItem();
    await setPhoto(item._id, asset._id, label);
    await approve(item._id);
    return { itemId: item._id, asset, buffer };
  }
  const openGate = () => {
    process.env.META_ORGANIC_PUBLISH_ENABLED = 'true';
    process.env.META_ORGANIC_ALLOWED_PAGE_IDS = PAGE;
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    for (const id of orgIds) fs.rmSync(path.resolve(process.cwd(), 'storage', `org_${id}`), { recursive: true, force: true });
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    env.META_ADAPTER = before.adapter;
    delete process.env.META_ORGANIC_PUBLISH_ENABLED;
    delete process.env.META_ORGANIC_ALLOWED_PAGE_IDS;
    delete process.env.META_ORGANIC_DAILY_LIMIT;
    mockMetaAdapter.resetCallCounts();
    logSpies = (['info', 'warn', 'error', 'debug'] as const).map((l) => vi.spyOn(logger, l).mockImplementation((() => undefined) as any));
    await Promise.all([Organization, Project, PlanItem, PublishedPost, MetaConnection, MediaAsset, FeedPublication].map((m: any) => m.deleteMany({})));
    orgId = (await Organization.create({ name: 'Skyline', slug: 'skyline' }))._id as Types.ObjectId;
    otherOrgId = (await Organization.create({ name: 'Other', slug: 'other' }))._id as Types.ObjectId;
    orgIds.push(orgId, otherOrgId);
    await MetaConnection.create({ organizationId: orgId, facebookPage: { pageId: PAGE, pageName: 'Page', accessToken: encryptToken(TOKEN), connected: true } });
    projectId = (
      await Project.create({
        organizationId: orgId, name: 'Skyline Crown', slug: 'skyline-crown', category: 'RESIDENTIAL', subtype: 'High-Rise Apartments', status: 'ACTIVE', reraNumber: RERA,
        location: { address: 'Golf Course Extension Road', city: 'Gurugram', microMarket: 'Sector 62', state: 'Haryana', pincode: '122002' },
        priceRange: { min: 25000000, max: 65000000, display: '₹2.5 Cr - ₹6.5 Cr' },
        details: { totalUnits: 120, bhkConfigs: ['3 BHK'] },
      })
    )._id as Types.ObjectId;
  });
  afterEach(() => {
    env.META_ADAPTER = before.adapter;
    delete process.env.META_ORGANIC_PUBLISH_ENABLED;
    delete process.env.META_ORGANIC_ALLOWED_PAGE_IDS;
    delete process.env.META_ORGANIC_DAILY_LIMIT;
    logSpies.forEach((s) => s.mockRestore());
    vi.unstubAllGlobals();
  });

  // ------------------------------------------------------------------ pure rules
  describe('label notes, badges and captions', () => {
    it('adds the agreed note for each label and a badge only for ILLUSTRATIVE and AI-ENHANCED', () => {
      expect(labelNote({ label: 'ACTUAL' })).toBe('');
      expect(labelNote({ label: 'ENHANCED', aiAssisted: false })).toBe('Image enhanced.');
      expect(labelNote({ label: 'ENHANCED', aiAssisted: true })).toBe('AI-enhanced image.');
      expect(labelNote({ label: 'ILLUSTRATIVE' })).toBe("Illustrative image. Artist's impression.");
      expect(badgeFor({ label: 'ACTUAL' })).toBeNull();
      expect(badgeFor({ label: 'ENHANCED', aiAssisted: false })).toBeNull();
      expect(badgeFor({ label: 'ENHANCED', aiAssisted: true })).toBe('AI-enhanced');
      expect(badgeFor({ label: 'ILLUSTRATIVE' })).toBe('Illustrative');
    });
    it('composes the caption with the note once, and never twice', () => {
      expect(composeCaption('Hello', { label: 'ACTUAL' })).toBe('Hello');
      const once = composeCaption('Hello', { label: 'ENHANCED', aiAssisted: false });
      expect(once).toBe('Hello\n\nImage enhanced.');
      expect(composeCaption(once, { label: 'ENHANCED', aiAssisted: false })).toBe(once);
    });
    it('refuses an empty caption and one over our 2,000-character limit (counting the note)', () => {
      expect(() => assertCaptionUsable('   ', RERA)).toThrow(/Write a caption/);
      expect(() => assertCaptionUsable('a'.repeat(CAPTION_MAX_CHARS), RERA)).not.toThrow();
      expect(() => assertCaptionUsable('a'.repeat(CAPTION_MAX_CHARS + 1), RERA)).toThrow(/2000 characters/);
    });
    it('finds RERA-like numbers but leaves plain words alone', () => {
      expect(findReraClaims('RERA registered project, see our brochure')).toEqual([]);
      expect(findReraClaims('Maharashtra RERA Act 2016 applies')).toEqual([]);
      expect(findReraClaims('RERA No: P52100012345')).toContain('P52100012345');
      expect(findReraClaims('Reg PRM/KA/RERA/1251/309/PR/171014/001234')[0]).toMatch(/^PRM\//);
      expect(findReraClaims('PBRERA-SAS81-PR0123 approved')).toContain('PBRERA-SAS81-PR0123');
    });
    it('accepts the project\'s own RERA number, refuses a different one, and refuses any when none is on file', () => {
      expect(() => assertCaptionUsable('Open now. RERA No: P52100012345', RERA)).not.toThrow();
      expect(() => assertCaptionUsable('Open now. RERA P-5210-0012345', RERA)).not.toThrow(); // same number, different punctuation
      expect(() => assertCaptionUsable('Open now. RERA No: P99999999999', RERA)).toThrow(/does not match/);
      expect(() => assertCaptionUsable('Open now. RERA No: P52100012345', '')).toThrow(/none on file/);
      expect(() => assertCaptionUsable('RERA registered project', '')).not.toThrow();
    });
  });

  describe('photo file check', () => {
    it('accepts JPEG and PNG by their bytes', async () => {
      expect((await checkPhoto(await jpeg('#336699'))).mime).toBe('image/jpeg');
      expect((await checkPhoto(await png('#336699'))).mime).toBe('image/png');
    });
    it.each([
      ['GIF', () => sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).gif().toBuffer(), 'PHOTO_TYPE_NOT_ALLOWED'],
      ['TIFF', () => sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).tiff().toBuffer(), 'PHOTO_TYPE_NOT_ALLOWED'],
      ['a text file renamed .jpg', async () => Buffer.from('not an image at all'), 'PHOTO_TYPE_NOT_ALLOWED'],
      ['an empty file', async () => Buffer.alloc(0), 'PHOTO_EMPTY'],
      ['a damaged JPEG', async () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('garbage-not-a-real-jpeg')]), 'PHOTO_UNREADABLE'],
    ])('refuses %s', async (_n, make, code) => {
      await expect(checkPhoto(await make())).rejects.toMatchObject({ code });
    });
    it('refuses a file over Meta\'s 10 MB limit', async () => {
      const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(PHOTO_MAX_BYTES)]);
      await expect(checkPhoto(big)).rejects.toMatchObject({ code: 'PHOTO_TOO_LARGE' });
    });
    it('only warns (does not refuse) about a PNG over 1 MB', async () => {
      const noise = crypto.randomBytes(900 * 900 * 3);
      const big = await sharp(noise, { raw: { width: 900, height: 900, channels: 3 } }).png().toBuffer();
      expect(big.length).toBeGreaterThan(1024 * 1024);
      const r = await checkPhoto(big);
      expect(r.warnings.join(' ')).toMatch(/over 1 MB/);
    });
  });

  // ------------------------------------------------------------------ choosing the photo
  describe('choosing and labelling a photo', () => {
    it('refuses a photo with no label, or a made-up label (there is no default)', async () => {
      const { asset } = await addImage();
      const item = await makeItem();
      await expect(setPhoto(item._id, asset._id, { assetLabel: undefined })).rejects.toMatchObject({ code: 'LABEL_REQUIRED' });
      await expect(setPhoto(item._id, asset._id, { assetLabel: 'REAL' })).rejects.toMatchObject({ code: 'LABEL_REQUIRED' });
      expect((await PlanItem.findById(item._id))!.photo?.mediaId).toBeUndefined();
    });

    it('ACTUAL: no note, no badge, and the file that is sent is the untouched original', async () => {
      const { asset, buffer } = await addImage({ type: 'jpeg' });
      const item = await makeItem();
      const { item: saved } = await setPhoto(item._id, asset._id, { assetLabel: 'ACTUAL' });
      const full = (await PlanItem.findById(saved!._id).select(PHOTO_SELECT))!;
      expect(full.photo!.badge).toBeUndefined();
      expect(String(full.photo!.postedMediaId)).toBe(String(asset._id));
      expect(finalCaptionOf(full)).toBe('Show flat now open for viewing.');
      expect(full.photo!.sha256).toBe(crypto.createHash('sha256').update(buffer).digest('hex'));
      expect(await MediaAsset.countDocuments({ organizationId: orgId })).toBe(1); // no copy was made
      expect(full.photo!.labelConfirmedBy).toBeDefined();
    });

    it('ENHANCED (not AI): needs the AI answer and a linked original; caption note only, file untouched', async () => {
      const { asset, buffer } = await addImage();
      const { asset: original } = await addImage();
      const item = await makeItem();
      await expect(setPhoto(item._id, asset._id, { assetLabel: 'ENHANCED' })).rejects.toMatchObject({ code: 'AI_FLAG_REQUIRED' });
      await expect(setPhoto(item._id, asset._id, { assetLabel: 'ENHANCED', aiAssisted: false })).rejects.toMatchObject({ code: 'ORIGINAL_REQUIRED' });
      await expect(setPhoto(item._id, asset._id, { assetLabel: 'ENHANCED', aiAssisted: false, originalMediaId: String(asset._id) })).rejects.toMatchObject({ code: 'ORIGINAL_REQUIRED' });
      await expect(setPhoto(item._id, asset._id, { assetLabel: 'ENHANCED', aiAssisted: false, originalMediaId: String(new Types.ObjectId()) })).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND' });

      const { item: saved } = await setPhoto(item._id, asset._id, { assetLabel: 'ENHANCED', aiAssisted: false, originalMediaId: String(original._id) });
      const full = (await PlanItem.findById(saved!._id).select(PHOTO_SELECT))!;
      expect(finalCaptionOf(full)).toBe('Show flat now open for viewing.\n\nImage enhanced.');
      expect(full.photo!.badge).toBeUndefined();
      expect(String(full.photo!.postedMediaId)).toBe(String(asset._id));
      expect(full.photo!.sha256).toBe(crypto.createHash('sha256').update(buffer).digest('hex'));
      expect(String((await MediaAsset.findById(asset._id))!.originalMediaId)).toBe(String(original._id)); // the link is remembered
      // a second time the link is already there
      const again = await setPhoto(item._id, asset._id, { assetLabel: 'ENHANCED', aiAssisted: false });
      expect(again.item!.photo!.originalMediaId).toBeDefined();
    });

    it('AI-ENHANCED: a corner badge is drawn on a COPY; the original file and record are untouched and linked', async () => {
      const { asset, buffer } = await addImage();
      const { asset: original } = await addImage();
      const item = await makeItem();
      const { item: saved } = await setPhoto(item._id, asset._id, { assetLabel: 'ENHANCED', aiAssisted: true, originalMediaId: String(original._id) });
      const full = (await PlanItem.findById(saved!._id).select(PHOTO_SELECT))!;
      expect(full.photo!.badge).toBe('AI-enhanced');
      expect(finalCaptionOf(full)).toMatch(/AI-enhanced image\.$/);

      const copy = (await MediaAsset.findById(full.photo!.postedMediaId))!;
      expect(String(copy._id)).not.toBe(String(asset._id));
      expect(String(copy.originalMediaId)).toBe(String(asset._id));
      expect(copy.tags).toContain('feed-copy');
      // the original is byte-for-byte unchanged
      expect((await defaultStorage.download(asset.storageKey)).equals(buffer)).toBe(true);
      // the copy differs only in the bottom-right corner
      const copyBuf = await defaultStorage.download(copy.storageKey);
      expect(full.photo!.sha256).toBe(crypto.createHash('sha256').update(copyBuf).digest('hex'));
      const a = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
      const b = await sharp(copyBuf).raw().toBuffer({ resolveWithObject: true });
      expect(b.info.width).toBe(a.info.width);
      const px = (img: typeof a, x: number, y: number) => img.data[(y * img.info.width + x) * img.info.channels];
      expect(px(b, 20, 20)).toBe(px(a, 20, 20)); // top-left untouched
      let changed = 0;
      for (let y = a.info.height - 60; y < a.info.height - 10; y++) for (let x = a.info.width - 200; x < a.info.width - 10; x++) if (px(a, x, y) !== px(b, x, y)) changed++;
      expect(changed).toBeGreaterThan(500); // a visible badge sits in the bottom-right corner
    });

    it('ILLUSTRATIVE: note and "Illustrative" badge on a copy; an image marked illustrative in the library cannot be posted as ACTUAL', async () => {
      const { asset } = await addImage({ illustrative: true });
      const item = await makeItem();
      await expect(setPhoto(item._id, asset._id, { assetLabel: 'ACTUAL' })).rejects.toMatchObject({ code: 'PHOTO_LABEL_CONFLICT' });
      const { item: saved } = await setPhoto(item._id, asset._id, { assetLabel: 'ILLUSTRATIVE' });
      const full = (await PlanItem.findById(saved!._id).select(PHOTO_SELECT))!;
      expect(full.photo!.badge).toBe('Illustrative');
      expect(finalCaptionOf(full)).toBe("Show flat now open for viewing.\n\nIllustrative image. Artist's impression.");
      expect(String((await MediaAsset.findById(full.photo!.postedMediaId))!.originalMediaId)).toBe(String(asset._id));
    });

    it('replaces an earlier badged copy instead of piling them up, and never deletes the original', async () => {
      const { asset } = await addImage({ illustrative: true });
      const item = await makeItem();
      await setPhoto(item._id, asset._id, { assetLabel: 'ILLUSTRATIVE' });
      await setPhoto(item._id, asset._id, { assetLabel: 'ILLUSTRATIVE', caption: 'A new caption for the same image.' });
      expect(await MediaAsset.countDocuments({ organizationId: orgId, tags: 'feed-copy' })).toBe(1);
      expect(await MediaAsset.findById(asset._id)).not.toBeNull();
    });

    it('only approved images of this client can be posted', async () => {
      const item = await makeItem();
      const pending = await addImage({ approved: false });
      await expect(setPhoto(item._id, pending.asset._id)).rejects.toMatchObject({ code: 'MEDIA_NOT_APPROVED' });
      const foreign = await addImage({ org: otherOrgId });
      await expect(setPhoto(item._id, foreign.asset._id)).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND' });
      await expect(setPhoto(item._id, 'not-an-id')).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND' });
    });

    it('refuses a bad caption, including an invented RERA number', async () => {
      const { asset } = await addImage();
      const item = await makeItem();
      await expect(setPhoto(item._id, asset._id, { caption: '  ' })).rejects.toMatchObject({ code: 'CAPTION_EMPTY' });
      await expect(setPhoto(item._id, asset._id, { caption: 'x'.repeat(2001) })).rejects.toMatchObject({ code: 'CAPTION_TOO_LONG' });
      await expect(setPhoto(item._id, asset._id, { caption: 'Now open. RERA No: P11111111111' })).rejects.toMatchObject({ code: 'RERA_MISMATCH' });
      await expect(setPhoto(item._id, asset._id, { caption: `Now open. RERA No: ${RERA}` })).resolves.toBeDefined();
      await Project.updateOne({ _id: projectId }, { $set: { reraNumber: '' } });
      await expect(setPhoto(item._id, asset._id, { caption: `Now open. RERA No: ${RERA}` })).rejects.toMatchObject({ code: 'RERA_NOT_ON_FILE' });
    });

    it('refuses a Reel item, a non-photo item, and a missing Facebook connection', async () => {
      const { asset } = await addImage();
      const reel = await makeItem({ reel: { mediaId: new Types.ObjectId(), caption: 'c' } });
      await expect(setPhoto(reel._id, asset._id)).rejects.toMatchObject({ code: 'ITEM_HAS_REEL' });
      const other = await makeItem({ type: 'LINKEDIN_POST' });
      await expect(setPhoto(other._id, asset._id)).rejects.toMatchObject({ code: 'NOT_A_PHOTO_ITEM' });
      await MetaConnection.updateOne({ organizationId: orgId }, { $set: { 'facebookPage.connected': false } });
      const item = await makeItem();
      await expect(setPhoto(item._id, asset._id)).rejects.toMatchObject({ code: 'META_PAGE_NOT_CONNECTED' });
    });

    it('an edit after approval cancels the approval and the schedule; the same content keeps it', async () => {
      const { itemId, asset } = await readyItem();
      let it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
      expect(it.approvalStatus).toBe('APPROVED');
      await setPhoto(itemId, asset._id); // identical content
      it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
      expect(it.approvalStatus).toBe('APPROVED');
      expect(it.publishStatus).toBe('SCHEDULED');

      await setPhoto(itemId, asset._id, { caption: 'A different caption.' });
      it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
      expect(it.approvalStatus).toBe('DRAFT');
      expect(it.publishStatus).toBe('UNSCHEDULED');
      expect(it.photo!.approvedHash).toBeUndefined();
    });

    it('cannot be changed while it is being sent or after it was published; clearing withdraws approval', async () => {
      const { itemId, asset } = await readyItem();
      await PlanItem.updateOne({ _id: itemId }, { $set: { publishStatus: 'PUBLISHED' } });
      await expect(setPhoto(itemId, asset._id, { caption: 'Late edit' })).rejects.toMatchObject({ code: 'FEED_LOCKED' });
      await expect(planFeedService.clearPhoto(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'FEED_LOCKED' });
      await PlanItem.updateOne({ _id: itemId }, { $set: { publishStatus: 'SCHEDULED' } });
      const cleared = await planFeedService.clearPhoto(String(orgId), String(itemId));
      expect(cleared!.photo?.mediaId).toBeUndefined();
      expect(cleared!.approvalStatus).toBe('DRAFT');
    });

    it('another client cannot touch the item', async () => {
      const { asset } = await addImage();
      const item = await makeItem();
      await expect(planFeedService.setPhoto(String(otherOrgId), String(item._id), { mediaId: String(asset._id), caption: 'x', assetLabel: 'ACTUAL', userId: USER })).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  // ------------------------------------------------------------------ publishing (mock adapter)
  describe('publishing one approved photo', () => {
    it('sends the exact approved file and final caption once, records it, and marks the item published', async () => {
      const { itemId, buffer } = await readyItem({ assetLabel: 'ACTUAL' });
      const { publication, item } = await feedPublishingService.publishNow(String(orgId), String(itemId));
      expect(mockMetaAdapter.photoPosts).toHaveLength(1);
      const sent = mockMetaAdapter.photoPosts[0];
      expect(sent.pageId).toBe(PAGE);
      expect(sent.caption).toBe('Show flat now open for viewing.');
      expect(sent.mimeType).toBe('image/png');
      expect(sent.sha256).toBe(crypto.createHash('sha256').update(buffer).digest('hex'));
      expect(sent.tokenPresent).toBe(true);
      expect(publication.state).toBe('PUBLISHED');
      expect(item.publishStatus).toBe('PUBLISHED');
      expect(item.externalPostId).toBe(publication.postId);
      expect(item.photo!.uncertain).toBeUndefined();
      const post = (await PublishedPost.findOne({ planItemId: itemId }))!;
      expect(post.metaPostId).toBe(publication.postId);
      expect(post.caption).toBe('Show flat now open for viewing.');
    });

    it('posts the label note inside the caption for an illustrative image', async () => {
      const { asset } = await addImage({ illustrative: true });
      const item = await makeItem();
      await setPhoto(item._id, asset._id, { assetLabel: 'ILLUSTRATIVE' });
      await approve(item._id);
      await feedPublishingService.publishNow(String(orgId), String(item._id));
      expect(mockMetaAdapter.photoPosts[0].caption).toMatch(/Illustrative image\. Artist's impression\.$/);
    });

    it('is exactly-once: two requests at the same moment send one photo; a later request sends nothing', async () => {
      const { itemId } = await readyItem();
      const results = await Promise.allSettled([feedPublishingService.publishNow(String(orgId), String(itemId)), feedPublishingService.publishNow(String(orgId), String(itemId))]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'FEED_NOT_PUBLISHABLE' });
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'FEED_NOT_PUBLISHABLE' });
      expect(mockMetaAdapter.photoPosts).toHaveLength(1);
      expect(await FeedPublication.countDocuments({})).toBe(1);
    });

    it('never sends again if the calendar item was reset but the exactly-once record says it was posted', async () => {
      const { itemId } = await readyItem();
      await feedPublishingService.publishNow(String(orgId), String(itemId));
      await PlanItem.updateOne({ _id: itemId }, { $set: { publishStatus: 'SCHEDULED' }, $unset: { externalPostId: '' } });
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'DUPLICATE_FEED_POST' });
      expect(mockMetaAdapter.photoPosts).toHaveLength(1);
      const healed = (await PlanItem.findById(itemId))!;
      expect(healed.publishStatus).toBe('PUBLISHED');
      expect(healed.externalPostId).toBeTruthy();
    });

    it('an item that is not approved is not sent', async () => {
      const { asset } = await addImage();
      const item = await makeItem();
      await setPhoto(item._id, asset._id);
      await expect(feedPublishingService.publishNow(String(orgId), String(item._id))).rejects.toMatchObject({ code: 'FEED_NOT_PUBLISHABLE' });
      await expect(feedPublishingService.publishNow(String(orgId), String(new Types.ObjectId()))).rejects.toMatchObject({ statusCode: 404 });
      expect(mockMetaAdapter.photoPosts).toHaveLength(0);
    });

    it('what was approved must still match: an edit behind the app\'s back drops the approval and sends nothing', async () => {
      const { itemId } = await readyItem();
      await PlanItem.updateOne({ _id: itemId }, { $set: { 'photo.caption': 'Edited directly in the database.' } });
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });
      const it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
      expect(it.publishStatus).toBe('FAILED');
      expect(it.approvalStatus).toBe('DRAFT');
      expect(it.photo!.approvedHash).toBeUndefined();
      expect(mockMetaAdapter.photoPosts).toHaveLength(0);
      expect(await FeedPublication.countDocuments({})).toBe(0);
    });

    it('refuses if the image file changed after approval', async () => {
      const { itemId, asset } = await readyItem();
      await defaultStorage.saveBuffer(asset.storageKey, await png('#ff0000'));
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'MEDIA_CHANGED' });
      expect((await PlanItem.findById(itemId))!.approvalStatus).toBe('DRAFT');
      expect(mockMetaAdapter.photoPosts).toHaveLength(0);
    });

    it('refuses if the connected Page is not the approved one, or Facebook access was removed', async () => {
      const a = await readyItem();
      await MetaConnection.updateOne({ organizationId: orgId }, { $set: { 'facebookPage.pageId': 'SOME_OTHER_PAGE' } });
      await expect(feedPublishingService.publishNow(String(orgId), String(a.itemId))).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
      expect((await PlanItem.findById(a.itemId))!.approvalStatus).toBe('DRAFT');

      await MetaConnection.updateOne({ organizationId: orgId }, { $set: { 'facebookPage.pageId': PAGE, reconnectRequired: true } });
      const b = await readyItem();
      await expect(feedPublishingService.publishNow(String(orgId), String(b.itemId))).rejects.toMatchObject({ code: 'META_RECONNECT_REQUIRED' });
      expect(mockMetaAdapter.photoPosts).toHaveLength(0);
    });

    it('re-checks the RERA rule at send time against the project as it is now', async () => {
      const { itemId } = await readyItem({ caption: `Now open. RERA No: ${RERA}` });
      await Project.updateOne({ _id: projectId }, { $set: { reraNumber: 'P99999999999' } });
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'RERA_MISMATCH' });
      expect(mockMetaAdapter.photoPosts).toHaveLength(0);
    });

    it('keeps to the daily limit per Page (META_ORGANIC_DAILY_LIMIT)', async () => {
      process.env.META_ORGANIC_DAILY_LIMIT = '1';
      const first = await readyItem();
      await feedPublishingService.publishNow(String(orgId), String(first.itemId));
      const second = await readyItem();
      await expect(feedPublishingService.publishNow(String(orgId), String(second.itemId))).rejects.toMatchObject({ code: 'ORGANIC_DAILY_LIMIT', statusCode: 429 });
      expect(mockMetaAdapter.photoPosts).toHaveLength(1);
    });

    it('a clear rejection by Facebook fails with the reason and frees the item for another attempt (one post in the end)', async () => {
      const { itemId } = await readyItem();
      mockMetaAdapter.simulatePhotoFailure = 'definite';
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'FEED_REJECTED', statusCode: 502 });
      let it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
      expect(it.publishStatus).toBe('FAILED');
      expect(it.photo!.uncertain).toBe(false);
      expect(it.photo!.lastError).toMatch(/not accepted/);
      expect(it.photo!.lastErrorCode).toBe(100);
      const rec = (await FeedPublication.findOne({}))!;
      expect(rec.state).toBe('FAILED');
      expect(rec.dedupeKey).toBeUndefined();

      mockMetaAdapter.simulatePhotoFailure = null;
      const ok = await feedPublishingService.publishNow(String(orgId), String(itemId));
      expect(ok.item.publishStatus).toBe('PUBLISHED');
      expect(await PublishedPost.countDocuments({})).toBe(1);
      it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
      expect(it.photo!.lastError).toBeUndefined();
    });

    it('an uncertain answer is held for review and never retried by itself', async () => {
      const { itemId } = await readyItem();
      mockMetaAdapter.simulatePhotoFailure = 'uncertain';
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'FEED_UNCERTAIN' });
      const it = (await PlanItem.findById(itemId).select(PHOTO_SELECT))!;
      expect(it.photo!.uncertain).toBe(true);
      expect(it.photo!.lastError).toMatch(/Check the Page/);
      const rec = (await FeedPublication.findOne({}))!;
      expect(rec.state).toBe('UNCERTAIN');
      expect(rec.dedupeKey).toBeTruthy();
      expect(await PublishedPost.countDocuments({})).toBe(0);

      mockMetaAdapter.simulatePhotoFailure = null;
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'FEED_HELD_FOR_REVIEW' });
      expect(mockMetaAdapter.photoPosts).toHaveLength(1); // only the first, uncertain attempt ever reached "Facebook"
    });

    it('another client cannot publish the item', async () => {
      const { itemId } = await readyItem();
      await expect(feedPublishingService.publishNow(String(otherOrgId), String(itemId))).rejects.toMatchObject({ statusCode: 404 });
      expect(mockMetaAdapter.photoPosts).toHaveLength(0);
    });

    it('writes no token, caption or file content to the logs', async () => {
      const { itemId } = await readyItem({ caption: 'A very private caption text 12345.' });
      await feedPublishingService.publishNow(String(orgId), String(itemId));
      mockMetaAdapter.simulatePhotoFailure = 'uncertain';
      const second = await readyItem();
      await feedPublishingService.publishNow(String(orgId), String(second.itemId)).catch(() => undefined);
      expect(logged()).not.toContain(TOKEN);
      expect(logged()).not.toContain('A very private caption text');
      expect(logged()).not.toContain('EAAB');
    });
  });

  // ------------------------------------------------------------------ the organic gate (real mode)
  describe('the organic gate also guards photo posts in real mode', () => {
    const spyFetch = () => {
      const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: '1', post_id: `${PAGE}_1` }) }) as Response);
      vi.stubGlobal('fetch', f);
      return f;
    };

    it('closed: 403 ORGANIC_PUBLISHING_DISABLED, nothing claimed or saved, nothing sent', async () => {
      const { itemId } = await readyItem();
      env.META_ADAPTER = 'meta';
      const f = spyFetch();
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'ORGANIC_PUBLISHING_DISABLED', statusCode: 403 });
      const it = (await PlanItem.findById(itemId))!;
      expect(it.publishStatus).toBe('SCHEDULED');
      expect(await FeedPublication.countDocuments({})).toBe(0);
      expect(f).not.toHaveBeenCalled();
    });

    it('on but no Page allowlist (422) or the Page not on it (403)', async () => {
      const { itemId } = await readyItem();
      env.META_ADAPTER = 'meta';
      const f = spyFetch();
      process.env.META_ORGANIC_PUBLISH_ENABLED = 'true';
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'ORGANIC_PAGE_ALLOWLIST_MISSING', statusCode: 422 });
      process.env.META_ORGANIC_ALLOWED_PAGE_IDS = 'SOME_OTHER_PAGE';
      await expect(feedPublishingService.publishNow(String(orgId), String(itemId))).rejects.toMatchObject({ code: 'ORGANIC_PAGE_NOT_ALLOWED', statusCode: 403 });
      expect(f).not.toHaveBeenCalled();
      expect((await PlanItem.findById(itemId))!.publishStatus).toBe('SCHEDULED');
    });

    it('open: the real adapter uploads the photo once', async () => {
      const { itemId, buffer } = await readyItem();
      env.META_ADAPTER = 'meta';
      process.env.META_APP_SECRET = 'test-app-secret';
      process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-only-encryption-key-0123456789abcdef';
      openGate();
      const f = spyFetch();
      const res = await feedPublishingService.publishNow(String(orgId), String(itemId));
      expect(f).toHaveBeenCalledTimes(1);
      const [url, init] = f.mock.calls[0] as unknown as [string, any];
      expect(url).toBe(`https://graph.facebook.com/v27.0/${PAGE}/photos`);
      expect(res.publication.postId).toBe(`${PAGE}_1`);
      const sentFile = (init.body as FormData).get('source') as Blob;
      expect(crypto.createHash('sha256').update(Buffer.from(await sentFile.arrayBuffer())).digest('hex')).toBe(crypto.createHash('sha256').update(buffer).digest('hex'));
      delete process.env.META_APP_SECRET;
    });
  });

  // ------------------------------------------------------------------ the real adapter itself
  describe('real adapter: photo upload request', () => {
    const photo = async () => ({ pageId: PAGE, pageAccessToken: TOKEN, caption: 'Caption with ₹ and emoji 🏠', file: await png('#abcdef', 64, 64), filename: 'photo.png', mimeType: 'image/png' as const });
    const answer = (status: number, body: unknown) => {
      const f = vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response);
      vi.stubGlobal('fetch', f);
      return f;
    };

    it('sends a multipart POST: token only in the Authorization header, file as `source`, caption, published=true', async () => {
      process.env.META_APP_SECRET = 'test-app-secret';
      openGate();
      const f = answer(200, { id: '111', post_id: `${PAGE}_222` });
      const p = await photo();
      const r = await new RealMetaAdapter().publishPhotoPost({ ...p, altText: 'A living room' });
      const [url, init] = f.mock.calls[0] as unknown as [string, any];
      expect(url).toBe(`https://graph.facebook.com/v27.0/${PAGE}/photos`);
      expect(url).not.toContain(TOKEN);
      expect(url).not.toContain('?');
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(init.headers['Content-Type']).toBeUndefined(); // the multipart boundary is set by fetch
      const form = init.body as FormData;
      const file = form.get('source') as File;
      expect(file.name).toBe('photo.png');
      expect(file.type).toBe('image/png');
      expect(Buffer.from(await file.arrayBuffer()).equals(p.file)).toBe(true);
      expect(form.get('caption')).toBe('Caption with ₹ and emoji 🏠');
      expect(form.get('published')).toBe('true');
      expect(form.get('alt_text_custom')).toBe('A living room');
      expect(form.has('access_token')).toBe(false);
      expect(String(form.get('appsecret_proof'))).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify([...form.entries()].filter(([k]) => k !== 'source'))).not.toContain(TOKEN);
      expect(r).toEqual({ photoId: '111', postId: `${PAGE}_222`, permalinkUrl: `https://www.facebook.com/${PAGE}_222` });
      delete process.env.META_APP_SECRET;
    });

    it('uses the photo id when Facebook sends no post_id', async () => {
      openGate();
      answer(200, { id: '333' });
      expect((await new RealMetaAdapter().publishPhotoPost(await photo())).postId).toBe('333');
    });

    it('turns a Facebook error into MetaPhotoError with its code; only a clear one counts as a definite rejection', async () => {
      openGate();
      answer(400, { error: { message: 'Invalid parameter', code: 100, error_subcode: 33 } });
      const err = await new RealMetaAdapter().publishPhotoPost(await photo()).catch((e) => e);
      expect(err).toBeInstanceOf(MetaPhotoError);
      expect(err).toMatchObject({ code: 100, subcode: 33, httpStatus: 400 });
      expect(isDefinitePhotoRejection(err)).toBe(true);
      expect(isDefinitePhotoRejection(new MetaPhotoError('x', 1, undefined, 200))).toBe(false); // "unknown error"
      expect(isDefinitePhotoRejection(new MetaPhotoError('x', 100, undefined, 503))).toBe(false); // server trouble
      expect(isDefinitePhotoRejection(new MetaPhotoError('x', undefined, undefined, 400))).toBe(false);
      expect(isDefinitePhotoRejection(new Error('timeout'))).toBe(false);
      expect(photoNeedsReconnect(new MetaPhotoError('expired', 190, undefined, 400))).toBe(true);
      expect(photoNeedsReconnect(new MetaPhotoError('x', 100, undefined, 400))).toBe(false);
    });

    it('treats an unreadable answer or a dropped connection as uncertain (a plain Error, not a rejection)', async () => {
      openGate();
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }) as unknown as Response));
      const e1 = await new RealMetaAdapter().publishPhotoPost(await photo()).catch((e) => e);
      expect(e1).not.toBeInstanceOf(MetaPhotoError);
      expect(isDefinitePhotoRejection(e1)).toBe(false);
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('socket hang up'); }));
      const e2 = await new RealMetaAdapter().publishPhotoPost(await photo()).catch((e) => e);
      expect(isDefinitePhotoRejection(e2)).toBe(false);
    });

    it('refuses before any request when the gate is closed', async () => {
      const f = answer(200, { id: '1' });
      await expect(new RealMetaAdapter().publishPhotoPost(await photo())).rejects.toMatchObject({ code: 'ORGANIC_PUBLISHING_DISABLED' });
      expect(f).not.toHaveBeenCalled();
    });
  });

  describe('link posts to this server\'s own addresses are refused in real mode', () => {
    it.each(['/storage/org_1/a.png', '/api/v1/media/file/org_1/a.png', 'http://localhost:5000/storage/a.png', 'http://127.0.0.1/a.png', 'http://192.168.1.4/a.png', 'http://10.0.0.8/a.png', 'http://172.20.1.1/a.png', 'not a url', 'ftp://example.com/a.png', 'https://example.com/storage/a.png'])(
      'recognises %s as local',
      (link) => expect(isLocalMediaLink(link)).toBe(true)
    );
    it.each(['https://cdn.example.com/hero.jpg', 'https://www.example.org/page'])('lets %s through', (link) => expect(isLocalMediaLink(link)).toBe(false));

    it('the real adapter refuses a local link, but still posts text and public links', async () => {
      openGate();
      const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: `${PAGE}_5` }) }) as Response);
      vi.stubGlobal('fetch', f);
      const adapter = new RealMetaAdapter();
      await expect(adapter.publishOrganicPost({ pageId: PAGE, pageAccessToken: TOKEN, message: 'hi', mediaUrl: '/storage/org_1/a.png' })).rejects.toMatchObject({ code: 'LOCAL_MEDIA_LINK_REFUSED', statusCode: 422 });
      expect(f).not.toHaveBeenCalled();
      await adapter.publishOrganicPost({ pageId: PAGE, pageAccessToken: TOKEN, message: 'text only' });
      await adapter.publishOrganicPost({ pageId: PAGE, pageAccessToken: TOKEN, message: 'public link', mediaUrl: 'https://cdn.example.com/hero.jpg' });
      expect(f).toHaveBeenCalledTimes(2);
    });
  });
});
