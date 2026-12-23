/**
 * Calendar settings: saved per person per organization, validated on the server, restored on the next visit,
 * and applied to the notifications list. Nothing here changes publishing or approval.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Project, CalendarSettings, Notification } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { reelScheduler } from '../src/modules/meta/reels/reelScheduler.js';
import { CALENDAR_DEFAULTS } from '../src/modules/calendarSettings/service.js';

describe('calendar settings', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projectA: string;
  let projectB: string;
  const tokens: Record<string, string> = {};
  const userIds: Record<string, Types.ObjectId> = {};

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'Client A', slug: 'client-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'client-b', settings: { currency: 'INR', defaultTimezone: 'Asia/Dubai' } }))._id as Types.ObjectId;
    const mkProject = async (org: Types.ObjectId, name: string) =>
      String(
        (
          await Project.create({
            organizationId: org, name, slug: name.toLowerCase().replace(/\W+/g, '-'), category: 'RESIDENTIAL', subtype: 'APARTMENT', status: 'DRAFT', version: 1, reraNumber: `R-${name}`,
            location: { address: 'a', city: 'Mohali', microMarket: 'm', state: 'Punjab', pincode: '160055' }, priceRange: { min: 1, max: 2, display: '1-2' }, amenities: [], details: {},
          })
        )._id
      );
    projectA = await mkProject(orgA, 'Green Heights');
    projectB = await mkProject(orgB, 'Other Towers');
    for (const [name, org, role] of [['manager', orgA, 'marketing_manager'], ['viewer', orgA, 'viewer'], ['otherOwner', orgB, 'org_owner']] as const) {
      const u = await User.create({ email: `${name}@example.test`, passwordHash, fullName: `Person ${name}` });
      userIds[name] = u._id as Types.ObjectId;
      await Membership.create({ organizationId: org, userId: u._id, role, isDefault: true, status: 'ACTIVE' });
      tokens[name] = (await request(app).post('/api/v1/auth/login').send({ email: `${name}@example.test`, password: 'Password123!' })).body.data.accessToken;
    }
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await Promise.all([CalendarSettings.deleteMany({}), Notification.deleteMany({})]);
  });

  const as = (who: string, org: Types.ObjectId = orgA) => ({ Authorization: `Bearer ${tokens[who]}`, 'X-Organization-Id': String(org) });
  const get = (who = 'manager', org = orgA) => request(app).get('/api/v1/calendar-settings').set(as(who, org));
  const put = (body: object, who = 'manager', org = orgA) => request(app).put('/api/v1/calendar-settings').set(as(who, org)).send(body);
  const valid = (over: Record<string, unknown> = {}) => ({
    defaultView: 'week', timezone: 'Asia/Kolkata', weekStartsOn: 1, defaultProjectId: null,
    workingHours: { start: '10:00', end: '19:00' }, reminder: { enabled: true, leadMinutes: 60 },
    autoRefresh: { enabled: true, intervalSeconds: 120 }, notifications: { publishSuccess: false, publishFailed: true }, ...over,
  });

  describe('restoring settings', () => {
    it('with nothing saved, returns the defaults, marked as not saved, with no change to how the calendar behaves', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ ...CALENDAR_DEFAULTS, saved: false });
      expect(res.body.data.reminder.enabled).toBe(false);
      expect(res.body.data.autoRefresh.enabled).toBe(false);
      expect(await CalendarSettings.countDocuments({})).toBe(0); // reading never saves
    });

    it("the default time zone is the organization's own, falling back to Asia/Kolkata", async () => {
      expect((await get('manager', orgA)).body.data.timezone).toBe('Asia/Kolkata');
      expect((await get('otherOwner', orgB)).body.data.timezone).toBe('Asia/Dubai');
    });

    it('a saved set comes back exactly as it was saved, on the next visit', async () => {
      const body = valid({ defaultProjectId: projectA });
      const saved = await put(body);
      expect(saved.status).toBe(200);
      expect(saved.body.data).toMatchObject({ ...body, saved: true });
      const again = await get();
      expect(again.body.data).toMatchObject({ ...body, saved: true });
      expect(again.body.data.updatedAt).toBeTruthy();
    });

    it('saving twice updates the same row', async () => {
      await put(valid());
      await put(valid({ defaultView: 'list' }));
      expect(await CalendarSettings.countDocuments({})).toBe(1);
      expect((await get()).body.data.defaultView).toBe('list');
    });

    it('clearing the default property with null works', async () => {
      await put(valid({ defaultProjectId: projectA }));
      await put(valid({ defaultProjectId: null }));
      expect((await get()).body.data.defaultProjectId).toBeNull();
    });
  });

  describe('whose settings they are', () => {
    it('each person has their own, and saving one never changes another', async () => {
      await put(valid({ defaultView: 'list' }), 'manager');
      await put(valid({ defaultView: 'week', weekStartsOn: 6 }), 'viewer');
      expect((await get('manager')).body.data).toMatchObject({ defaultView: 'list', weekStartsOn: 1 });
      expect((await get('viewer')).body.data).toMatchObject({ defaultView: 'week', weekStartsOn: 6 });
      expect(await CalendarSettings.countDocuments({})).toBe(2);
    });

    it('settings are kept per organization', async () => {
      await put(valid({ defaultView: 'list' }), 'manager', orgA);
      expect((await get('otherOwner', orgB)).body.data.saved).toBe(false);
    });

    it('a request cannot name another person or organization to save for', async () => {
      await put({ ...valid(), userId: String(userIds.viewer), organizationId: String(orgB) });
      expect(await CalendarSettings.countDocuments({})).toBe(0); // refused as unknown keys
      await put(valid(), 'manager');
      const row = await CalendarSettings.findOne({});
      expect(String(row!.userId)).toBe(String(userIds.manager));
      expect(String(row!.organizationId)).toBe(String(orgA));
    });

    it('needs a login', async () => {
      expect((await request(app).get('/api/v1/calendar-settings')).status).toBe(401);
      expect((await request(app).put('/api/v1/calendar-settings').send(valid())).status).toBe(401);
    });
  });

  describe('validation: a bad value is refused and nothing is saved', () => {
    it.each([
      ['an unknown view', { defaultView: 'year' }],
      ['an unknown time zone', { timezone: 'Mars/Base' }],
      ['an empty time zone', { timezone: '' }],
      ['a week start that is not Sunday, Monday or Saturday', { weekStartsOn: 3 }],
      ['a week start as text', { weekStartsOn: 'monday' }],
      ['a property id that is not an id', { defaultProjectId: 'abc' }],
      ['working hours that end before they start', { workingHours: { start: '18:00', end: '09:00' } }],
      ['working hours that start and end together', { workingHours: { start: '09:00', end: '09:00' } }],
      ['an impossible working time', { workingHours: { start: '25:00', end: '26:00' } }],
      ['a reminder time that is not offered', { reminder: { enabled: true, leadMinutes: 7 } }],
      ['a reminder switch that is not true or false', { reminder: { enabled: 'yes', leadMinutes: 30 } }],
      ['a refresh time that is not offered', { autoRefresh: { enabled: true, intervalSeconds: 5 } }],
      ['a notification switch that is not true or false', { notifications: { publishSuccess: 'no', publishFailed: true } }],
      ['an extra field', { somethingElse: true }],
      ['an extra field inside a group', { reminder: { enabled: true, leadMinutes: 30, sms: true } }],
    ])('refuses %s', async (_n, over) => {
      const res = await put(valid(over));
      expect(res.status).toBe(400);
      expect(await CalendarSettings.countDocuments({})).toBe(0);
    });

    it.each(['defaultView', 'timezone', 'weekStartsOn', 'workingHours', 'reminder', 'autoRefresh', 'notifications', 'defaultProjectId'])('refuses a save that leaves out %s', async (key) => {
      const body: Record<string, unknown> = valid();
      delete body[key];
      expect((await put(body)).status).toBe(400);
      expect(await CalendarSettings.countDocuments({})).toBe(0);
    });

    it('a refused save leaves the earlier saved settings untouched', async () => {
      await put(valid({ defaultView: 'list' }));
      expect((await put(valid({ defaultView: 'year' }))).status).toBe(400);
      expect((await get()).body.data.defaultView).toBe('list');
    });

    it('accepts every offered choice', async () => {
      for (const defaultView of ['month', 'week', 'list']) expect((await put(valid({ defaultView }))).status).toBe(200);
      for (const weekStartsOn of [0, 1, 6]) expect((await put(valid({ weekStartsOn }))).status).toBe(200);
      for (const leadMinutes of [5, 10, 15, 30, 60, 120, 1440]) expect((await put(valid({ reminder: { enabled: true, leadMinutes } }))).status).toBe(200);
      for (const intervalSeconds of [30, 60, 120, 300]) expect((await put(valid({ autoRefresh: { enabled: true, intervalSeconds } }))).status).toBe(200);
      expect((await put(valid({ timezone: 'America/New_York' }))).status).toBe(200);
      expect((await put(valid({ workingHours: { start: '00:00', end: '23:59' } }))).status).toBe(200);
    });

    it("a property from another organization is refused, with a clear reason", async () => {
      const res = await put(valid({ defaultProjectId: projectB }));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('PROPERTY_NOT_FOUND');
      expect(await CalendarSettings.countDocuments({})).toBe(0);
    });

    it('a property that does not exist is refused', async () => {
      expect((await put(valid({ defaultProjectId: String(new Types.ObjectId()) }))).status).toBe(422);
    });
  });

  describe('publishing notification settings apply to the notifications list', () => {
    const seed = async () => {
      await Notification.create([
        { organizationId: orgA, title: 'failed one', message: 'm', category: 'SYSTEM', metadata: { kind: 'publish_failed' } },
        { organizationId: orgA, title: 'success one', message: 'm', category: 'SYSTEM', metadata: { kind: 'publish_success' } },
        { organizationId: orgA, title: 'lead one', message: 'm', category: 'LEAD_INBOUND' },
        { organizationId: orgA, title: 'budget one', message: 'm', category: 'BUDGET_ALERT', metadata: { other: 1 } },
      ]);
    };
    const titles = async (who: string) => ((await request(app).get('/api/v1/notifications').set(as(who))).body.data as Array<{ title: string }>).map((n) => n.title).sort();

    it('with nothing saved, every notification is shown', async () => {
      await seed();
      expect(await titles('manager')).toEqual(['budget one', 'failed one', 'lead one', 'success one']);
    });

    it('switching off failed notices hides only failed publishing notices', async () => {
      await seed();
      await put(valid({ notifications: { publishSuccess: true, publishFailed: false } }));
      expect(await titles('manager')).toEqual(['budget one', 'lead one', 'success one']);
    });

    it('switching off success notices hides only success notices', async () => {
      await seed();
      await put(valid({ notifications: { publishSuccess: false, publishFailed: true } }));
      expect(await titles('manager')).toEqual(['budget one', 'failed one', 'lead one']);
    });

    it('switching both off still shows every other kind of notification', async () => {
      await seed();
      await put(valid({ notifications: { publishSuccess: false, publishFailed: false } }));
      expect(await titles('manager')).toEqual(['budget one', 'lead one']);
    });

    it("one person's choice does not hide notices from someone else", async () => {
      await seed();
      await put(valid({ notifications: { publishSuccess: false, publishFailed: false } }), 'manager');
      expect(await titles('viewer')).toEqual(['budget one', 'failed one', 'lead one', 'success one']);
    });

    it('the scheduler tags the failure notices it creates, so this setting can find them', async () => {
      await (reelScheduler as unknown as { notify: (o: Types.ObjectId, t: string, m: string) => Promise<void> }).notify(orgA, 'Facebook Reel was not published', 'why');
      const n = await Notification.findOne({ title: 'Facebook Reel was not published' });
      expect(n!.metadata).toMatchObject({ kind: 'publish_failed' });
    });
  });
});
