// Must stay first: the E2E test server never uses real credentials or the internet
import '../utils/testIsolation.js';
import mongoose from 'mongoose';
import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../app.js';
import { initAllIndexes } from '../models/initIndexes.js';
import { Organization } from '../models/Organization.js';
import { User } from '../models/User.js';
import { Membership } from '../models/Membership.js';
import { Project } from '../models/Project.js';
import { PropertyUnit } from '../models/PropertyUnit.js';
import { BrandProfile } from '../models/BrandProfile.js';
import { Budget } from '../models/Budget.js';
import { Lead } from '../models/Lead.js';
import { Plan } from '../models/Plan.js';
import { PlanItem } from '../models/PlanItem.js';
import { Creative } from '../models/Creative.js';
import { Approval } from '../models/Approval.js';
import { Campaign } from '../models/Campaign.js';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import { MetaConnection } from '../models/MetaConnection.js';
import { CreativeLabProject, CreativeLabResult } from '../modules/creativelab/model.js';
import { encryptToken } from '../utils/crypto.js';
import { CreativeLabAsset } from '../modules/creativelab/model.js';
import { CreativeLabReel } from '../modules/creativelab/studio/model.js';
import { mockReelClient } from '../modules/meta/reels/mockReelClient.js';
import { ReelScheduler } from '../modules/meta/reels/reelScheduler.js';
import { logger } from '../config/logger.js';
import { mockMetaAdapter } from '../modules/meta/adapters/mockMetaAdapter.js';

async function bootstrap() {
  logger.info('Starting MongoMemoryServer for E2E testing...');
  const mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  await mongoose.connect(uri);
  await initAllIndexes();

  logger.info('Seeding E2E test data...');
  const passwordHash = await bcrypt.hash('Password123!', 10);

  // 0. Platform Admin User
  const adminPasswordHash = await bcrypt.hash('AdminPassword123!', 10);
  await User.create({
    email: 'admin@realcrm.in',
    passwordHash: adminPasswordHash,
    fullName: 'Platform Administrator',
    isPlatformAdmin: true,
    status: 'active',
  });

  // 1. Apex Luxury Org
  const org = await Organization.create({
    name: 'Apex Luxury Estates',
    slug: 'apex-luxury',
    status: 'ACTIVE',
    settings: { currency: 'INR', defaultTimezone: 'Asia/Kolkata' },
    onboarding: {
      status: 'completed',
      currentStep: 4,
      data: {},
    },
  });

  // 2. Owner User
  const owner = await User.create({
    email: 'owner@apex-luxury.in',
    passwordHash,
    fullName: 'Vikramaditya Singhania',
    isPlatformAdmin: false,
    status: 'active',
  });

  await Membership.create({
    userId: owner._id,
    organizationId: org._id,
    role: 'org_owner',
    status: 'ACTIVE',
  });

  // Viewer User
  const viewer = await User.create({
    email: 'viewer@apex-luxury.in',
    passwordHash,
    fullName: 'Aarav Sharma',
    isPlatformAdmin: false,
    status: 'active',
  });

  await Membership.create({
    userId: viewer._id,
    organizationId: org._id,
    role: 'viewer',
    status: 'ACTIVE',
  });

  // 3. Manager User
  const manager = await User.create({
    email: 'manager@apex-luxury.in',
    passwordHash,
    fullName: 'Priya Nambiar',
    isPlatformAdmin: false,
    status: 'active',
  });

  await Membership.create({
    userId: manager._id,
    organizationId: org._id,
    role: 'marketing_manager',
    status: 'ACTIVE',
  });

  // 4. Initial Project
  const project = await Project.create({
    organizationId: org._id,
    name: 'Emerald Bay Towers',
    slug: 'emerald-bay-towers',
    status: 'ACTIVE',
    category: 'RESIDENTIAL',
    subtype: 'Luxury Apartments',
    location: {
      address: 'Golf Course Extension Road',
      city: 'Gurugram',
      state: 'Haryana',
      pincode: '122001',
    },
    priceRange: {
      min: 25000000,
      max: 60000000,
      display: '₹ 2.5 Cr - ₹ 6.0 Cr',
    },
    uspList: ['Triple-height lobby', 'Private plunge pool', 'Rooftop Helipad'],
    amenities: ['Clubhouse', 'Olympic Lap Pool', 'EV Charging Bays'],
    reraNumber: 'RC/REP/HARERA/GGM/2026/89',
    launchDate: new Date('2026-12-01'),
  });

  // 5. Initial Unit
  await PropertyUnit.create({
    organizationId: org._id,
    projectId: project._id,
    unitNumber: 'Tower A - 3201 Penthouse',
    unitType: '4BHK Penthouse',
    carpetAreaSqFt: 3450,
    price: 45000000,
    priceDisplay: '₹ 4.5 Cr',
    floor: 32,
    status: 'AVAILABLE',
  });

  // 6. Brand Profile
  await BrandProfile.create({
    organizationId: org._id,
    legalName: 'Apex Luxury Real Estate Ltd',
    brandName: 'Apex Estates',
    websiteUrl: 'https://apex-luxury.in',
    primaryColor: '#000000',
    secondaryColor: '#ffffff',
    reraRegistrationNumber: 'RC/REP/HARERA/GGM/2026/89',
    complianceDisclaimer: 'All layouts, plans and specifications are tentative and subject to change.',
  });

  // 7. Budget
  await Budget.create({
    organizationId: org._id,
    month: 11,
    year: 2026,
    overallCap: 3000000,
    currency: 'INR',
    projectAllocations: [
      {
        projectId: project._id,
        projectName: project.name,
        amount: 2500000,
        metaAds: 1500000,
        googleAds: 1000000,
      },
    ],
  });

  // 8. Plan & Plan Items
  const plan = await Plan.create({
    organizationId: org._id,
    month: 11,
    year: 2026,
    cycleName: 'November 2026 Luxury Launch',
    status: 'IN_REVIEW',
  });

  const planItem = await PlanItem.create({
    organizationId: org._id,
    planId: plan._id,
    projectId: project._id,
    title: 'Penthouse Panorama Teaser',
    type: 'POST_4x5',
    channel: 'INSTAGRAM',
    topic: 'Penthouse Tour',
    creativeBrief: 'Visual carousel showcasing private sky deck and views',
    scheduledDate: new Date('2026-11-15T10:00:00.000Z'),
    scheduledTime: '10:00',
    scheduledAt: new Date('2026-11-15T10:00:00.000Z'),
    status: 'PENDING_APPROVAL',
    version: 1,
  });

  // 9. Creative
  const creative = await Creative.create({
    organizationId: org._id,
    planItemId: planItem._id,
    projectId: project._id,
    version: 1,
    format: '4:5',
    headline: 'Sky-High Elegance at Emerald Bay',
    caption: 'Experience unmatched luxury living with private plunge pools and panoramic golf course vistas.',
    hashtags: ['#LuxuryLiving', '#EmeraldBay', '#GurugramLuxury'],
    status: 'GENERATED',
    approvalStatus: 'PENDING_APPROVAL',
    factCheckPassed: true,
    factCheckIssues: [],
    reReviewRequired: false,
    renderedAssetUrl: 'https://images.unsplash.com/photo-1600585154340-be6161a56a0c?w=800&auto=format&fit=crop',
  });

  // 10. Approval
  await Approval.create({
    organizationId: org._id,
    planItemId: planItem._id,
    creativeId: creative._id,
    title: 'Approval: Penthouse Panorama Teaser',
    status: 'PENDING',
    factChecklist: {
      priceVerified: false,
      bedroomsVerified: false,
      amenitiesVerified: false,
      ctaVerified: false,
      reraDisclaimerVerified: false,
    },
  });

  // 11. Initial Lead
  await Lead.create({
    organizationId: org._id,
    dedupeKey: 'phone:+919811122334',
    name: 'Rajesh K. Khurana',
    phone: '+91 98111 22334',
    email: 'rajesh.khurana@fortune500.in',
    projectId: project._id,
    projectName: project.name,
    budget: 45000000,
    budgetDisplay: '₹ 4.5 Cr',
    stage: 'New',
    source: 'META_AD',
    consentGiven: true,
    consentTimestamp: new Date(),
    consentSource: 'Meta Instant Form',
  });

  // 12. Campaign
  await Campaign.create({
    organizationId: org._id,
    projectId: project._id,
    planItemId: planItem._id,
    creativeId: creative._id,
    name: 'Emerald Bay Penthouse Launch - Lead Gen',
    objective: 'LEAD_GEN',
    dailyBudget: 25000,
    totalSpend: 75000,
    status: 'PAUSED',
    completedSteps: ['CAMPAIGN', 'AD_SET', 'CREATIVE', 'AD'],
    metaCampaignId: 'meta_camp_e2e_101',
    metaAdSetId: 'meta_adset_e2e_101',
    metaCreativeId: 'meta_creative_e2e_101',
    metaAdId: 'meta_ad_e2e_101',
    metrics: {
      impressions: 48500,
      clicks: 1420,
      leads: 38,
      spend: 75000,
      cpl: 1973.68,
      ctr: '2.93%',
      roas: '4.8x',
    },
  });

  // 13. A second, separate client for data-isolation checks (only when AUDIT_SECOND_CLIENT=1,
  // so the standard end-to-end tests keep seeing exactly one client)
  if (process.env.AUDIT_SECOND_CLIENT === '1') {
    const orgB = await Organization.create({
      name: 'Beacon Heights Developers',
      slug: 'beacon-heights',
      status: 'ACTIVE',
      settings: { currency: 'INR', defaultTimezone: 'Asia/Kolkata' },
      onboarding: { status: 'completed', currentStep: 4, data: {} },
    });
    const ownerB = await User.create({
      email: 'owner@beacon-heights.in',
      passwordHash,
      fullName: 'Meera Kapoor',
      isPlatformAdmin: false,
      status: 'active',
    });
    await Membership.create({ userId: ownerB._id, organizationId: orgB._id, role: 'org_owner', status: 'ACTIVE' });
    const projectB = await Project.create({
      organizationId: orgB._id,
      name: 'Lakeview Residency',
      slug: 'lakeview-residency',
      status: 'ACTIVE',
      category: 'RESIDENTIAL',
      subtype: 'Apartments',
      location: { address: 'Lake Road', city: 'Chandigarh', state: 'Chandigarh', pincode: '160001' },
      priceRange: { min: 9000000, max: 15000000, display: '₹ 90 L - ₹ 1.5 Cr' },
      reraNumber: 'RERA-TEST-B-0001',
    });
    await Lead.create({
      organizationId: orgB._id,
      dedupeKey: 'phone:+919800000002',
      name: 'Beacon Test Lead',
      phone: '+91 98000 00002',
      email: 'lead-b@example.test',
      projectId: projectB._id,
      projectName: projectB.name,
      stage: 'New',
      source: 'META_AD',
      consentGiven: true,
      consentTimestamp: new Date(),
      consentSource: 'test',
    });
    logger.info('Second client (Beacon Heights Developers) seeded for isolation checks.');
  }

  // Demo only: how many Pages the SIMULATED Facebook login shares (2+ shows the "Select Facebook Page" step)
  mockMetaAdapter.simulatedPageCount = Number(process.env.AUDIT_PAGE_COUNT || '1');

  // 14. Reel publishing demo data (only when AUDIT_REELS=1): a simulated connected Facebook Page and two
  // fake generated videos, so the publish screens can be tried without Facebook. AUDIT_REEL_MP4 = ';'-separated sample files.
  if (process.env.AUDIT_REELS === '1') {
    process.env.META_REEL_PUBLISH_ENABLED = 'true';
    await MetaConnection.create({
      organizationId: org._id,
      facebookPage: { pageId: 'MOCK_PAGE_1', pageName: 'Apex Luxury Estates (test Page)', accessToken: encryptToken('FAKE_TEST_PAGE_TOKEN'), connected: true },
      tokenExpiresAt: new Date(Date.now() + 50 * 24 * 3600 * 1000),
      systemUserActive: true,
    });
    const project = await CreativeLabProject.create({ name: 'Skyline Crown Residences', organizationId: org._id, createdBy: new mongoose.Types.ObjectId() });
    const samples = (process.env.AUDIT_REEL_MP4 || '').split(';').filter(Boolean);
    const folder = path.resolve(process.cwd(), 'storage', `org_${org._id}`, 'creative-lab', 'results');
    fs.mkdirSync(folder, { recursive: true });
    for (let i = 0; i < samples.length; i++) {
      const name = `demo-reel-${i + 1}.mp4`;
      fs.copyFileSync(samples[i], path.join(folder, name));
      const key = `org_${org._id}/creative-lab/results/${name}`;
      await CreativeLabResult.create({
        projectId: project._id,
        title: i === 0 ? 'Skyline Crown - Tower walkthrough' : 'Skyline Crown - Amenities teaser',
        key,
        url: `/storage/${key}`,
        filename: name,
        sizeBytes: fs.statSync(samples[i]).size,
        sha256: `demo-hash-${i}`,
        width: 1080,
        height: 1920,
        durationSeconds: i === 0 ? 6 : 5,
        aiDisclosure: i === 0 ? 'AI voice-over' : '',
        verdict: 'USE',
      });
    }
    // a finished Video Studio reel (3rd sample file), shown on the studio's "Generate" step
    if (samples[2]) {
      const sname = 'studio-reel-1.mp4';
      const sfolder = path.resolve(process.cwd(), 'storage', `org_${org._id}`, 'creative-lab', 'reels');
      fs.mkdirSync(sfolder, { recursive: true });
      fs.copyFileSync(samples[2], path.join(sfolder, sname));
      const skey = `org_${org._id}/creative-lab/reels/${sname}`;
      await CreativeLabReel.create({
        organizationId: org._id,
        projectId: project._id,
        createdBy: new mongoose.Types.ObjectId(),
        title: 'Skyline Crown - Studio reel',
        template: 'dark-gold',
        scenes: [],
        captions: true,
        status: 'DONE',
        progress: 100,
        key: skey,
        url: `/storage/${skey}`,
        durationSeconds: 4,
        sizeBytes: fs.statSync(samples[2]).size,
        notes: ['Made in Video Studio (test data)'],
      });
    }
    // one analysed photo-like asset so the Video Studio steps can be walked through in a browser (fake data)
    {
      const aname = 'demo-asset-1.mp4';
      const afolder = path.resolve(process.cwd(), 'storage', `org_${org._id}`, 'creative-lab', 'assets');
      fs.mkdirSync(afolder, { recursive: true });
      fs.copyFileSync(samples[0], path.join(afolder, aname));
      const akey = `org_${org._id}/creative-lab/assets/${aname}`;
      await CreativeLabAsset.create({
        projectId: project._id,
        createdBy: new mongoose.Types.ObjectId(),
        kind: 'video',
        key: akey,
        url: `/storage/${akey}`,
        filename: aname,
        mimeType: 'video/mp4',
        sizeBytes: fs.statSync(samples[0]).size,
        sha256: 'demo-asset-hash-1',
        status: 'DONE',
        knowledge: { kind: 'video', summary: 'Test clip (fake data)', shots: [{ space: 'living room' }] },
      });
    }
    if (process.env.AUDIT_REELS_FAIL_FIRST === '1') {
      // First publish ends with "no clear answer from Facebook", to try the safe retry screens
      mockReelClient.failAt = 'finish';
      mockReelClient.failKind = 'network';
      const realFinish = mockReelClient.finish.bind(mockReelClient);
      mockReelClient.finish = async (...a: Parameters<typeof realFinish>) => {
        try {
          return await realFinish(...a);
        } finally {
          mockReelClient.failAt = null;
        }
      };
    }
    logger.info('Reel demo data seeded (simulated Facebook Page, 2 fake videos).');
  }

  // 15. Calendar Reel demo (only when AUDIT_REELS=1): a few Reel items in different states, and a TEST-ONLY clock
  // so the automatic worker can be watched without waiting. The worker here talks to the simulated Facebook only.
  let reelClockOffsetMs = 0;
  if (process.env.AUDIT_REELS === '1') {
    process.env.META_REEL_SCHEDULER_ENABLED = 'true';
    process.env.META_REEL_ALLOWED_PAGE_IDS = 'MOCK_PAGE_1';
    const dec = await Plan.create({ organizationId: org._id, month: 12, year: 2026, cycleName: 'December 2026 Reels', status: 'DRAFT', version: 1 });
    const seed = (title: string, day: number, publishStatus: string, approvalStatus: string, extra: Record<string, unknown> = {}) => ({
      organizationId: org._id, planId: dec._id, projectId: project._id, title, type: 'REEL_9x16', channel: 'FACEBOOK', topic: 'Reel', creativeBrief: 'Reel',
      scheduledDate: new Date(`2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`), scheduledTime: '18:00', scheduledAt: new Date(`2026-12-${String(day).padStart(2, '0')}T12:30:00.000Z`),
      publishStatus, approvalStatus, status: publishStatus, version: 1, ...extra,
    });
    const reelBase = { mediaId: String(new mongoose.Types.ObjectId()), mediaTitle: 'Skyline Crown - Tower walkthrough', caption: 'Seeded example', hashtags: ['Mohali'], aiGenerated: true, pageId: 'MOCK_PAGE_1' };
    await PlanItem.insertMany([
      seed('Tower walkthrough (published)', 12, 'PUBLISHED', 'APPROVED', { reel: reelBase }),
      seed('Amenities teaser (failed)', 14, 'FAILED', 'APPROVED', { reel: { ...reelBase, lastError: 'Facebook rejected the video: the Page connection has expired. Reconnect Facebook, then send it for approval again.', lastErrorCode: 190 } }),
      seed('Unclear clip (failed, unclear)', 15, 'FAILED', 'APPROVED', { reel: { ...reelBase, uncertain: true, lastError: 'Facebook did not confirm whether this Reel was published. Check your Page before trying again.' } }),
      seed('Sunset clip (paused)', 21, 'PAUSED', 'APPROVED', { reel: reelBase }),
      seed('Old teaser (cancelled)', 23, 'CANCELLED', 'APPROVED', { reel: reelBase }),
    ]);
    await Plan.updateOne({ _id: dec._id }, { itemsCount: 5 });
    const testScheduler = new ReelScheduler({
      now: () => new Date(Date.now() + reelClockOffsetMs),
      formatCheck: async () => ({ ok: true, problems: [], warnings: [], summary: 'test format check (simulated)' }),
    });
    (globalThis as { __reelTest?: unknown }).__reelTest = {
      advance: async (minutes: number) => {
        reelClockOffsetMs += minutes * 60000;
        const first = await testScheduler.tick();
        await testScheduler.drain();
        const second = await testScheduler.tick(); // second pass picks up the finished upload
        await testScheduler.drain();
        return { first, second, clock: new Date(Date.now() + reelClockOffsetMs).toISOString() };
      },
    };
  }

  // Test sessions without typing passwords: when AUDIT_TOKEN_DIR is set, one refresh token per test
  // user is written there (files are named after the role). Only valid against this in-memory database.
  if (process.env.AUDIT_TOKEN_DIR) {
    const fsp = await import('fs/promises');
    const crypto = await import('crypto');
    const { RefreshToken } = await import('../models/RefreshToken.js');
    const { generateRefreshToken, hashToken } = await import('../utils/token.js');
    await fsp.mkdir(process.env.AUDIT_TOKEN_DIR, { recursive: true });
    const people: Array<[string, string]> = [['platform_admin', 'admin@realcrm.in'], ['owner_a', 'owner@apex-luxury.in'], ['viewer_a', 'viewer@apex-luxury.in'], ['manager_a', 'manager@apex-luxury.in'], ['owner_b', 'owner@beacon-heights.in']];
    for (const [label, email] of people) {
      const u = await User.findOne({ email });
      if (!u) continue;
      const m = await Membership.findOne({ userId: u._id });
      // platform admins have no membership: their session is attached to the first client, as a real login does
      const tenantId = m?.organizationId ?? (await Organization.findOne().sort({ createdAt: 1 }))?._id;
      // a refresh token works once (it rotates), so write 30 per user: <role>.<n>.txt
      for (let n = 1; n <= 30; n++) {
        const refresh = generateRefreshToken({ userId: String(u._id), organizationId: tenantId ? String(tenantId) : 'platform-root', tokenId: crypto.randomUUID() });
        await RefreshToken.create({ organizationId: tenantId, userId: u._id, token: hashToken(refresh), deviceInfo: 'audit', isRevoked: false, expiresAt: new Date(Date.now() + 86400000) });
        await fsp.writeFile(`${process.env.AUDIT_TOKEN_DIR}/${label}.${n}.txt`, refresh);
      }
    }
    logger.info('Audit sessions written.');
  }

  // Ads demo (only when AUDIT_ADS=1): an approved picture and a Meta ads budget for this month and the next
  if (process.env.AUDIT_ADS === '1') {
    await Creative.updateOne({ _id: creative._id }, { approvalStatus: 'APPROVED' });
    for (const offset of [0, 1]) {
      const d = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + offset, 1));
      await Budget.create({
        organizationId: org._id, month: d.getUTCMonth() + 1, year: d.getUTCFullYear(), overallCap: 100000, currency: 'INR',
        projectAllocations: [{ projectId: project._id, projectName: project.name, amount: 50000, metaAds: 50000 }],
      });
    }
  }

  // Start Express HTTP Server (this computer only)
  const app = express();
  if (process.env.AUDIT_REELS === '1') {
    // TEST ONLY (this in-memory server, this computer only): move the worker's clock forward and run it once
    app.post('/__test/reel-clock', express.json(), async (req, res) => {
      const t = (globalThis as { __reelTest?: { advance: (m: number) => Promise<unknown> } }).__reelTest;
      res.json({ ok: true, result: await t!.advance(Number(req.body?.minutes) || 0) });
    });
  }
  app.use(createApp());
  const port = process.env.PORT || 5000;
  app.listen(Number(port), '127.0.0.1', () => {
    logger.info(`E2E Backend running on port ${port} with connected in-memory MongoDB.`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start E2E server:', err);
  process.exit(1);
});
