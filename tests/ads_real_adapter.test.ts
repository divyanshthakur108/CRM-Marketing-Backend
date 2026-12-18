/** What the real Meta code would send. fetch is replaced, so nothing leaves this computer. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'crypto';
import { realMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { loadAdImage } from '../src/modules/publishing/adMedia.js';

const auth = { accessToken: 'TEST_TOKEN', adAccountId: 'act_1' };
const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body }) as Response;
const stub = (body: unknown, ok = true) => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply(body, ok));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
const sent = (fetchMock: ReturnType<typeof stub>) => new URLSearchParams(String(fetchMock.mock.calls[0][1]?.body));

describe('real Meta ads requests', () => {
  beforeEach(() => {
    process.env.META_ADS_WRITES_ENABLED = 'true';
  });

  afterEach(() => {
    delete process.env.META_ADS_WRITES_ENABLED;
    vi.unstubAllGlobals();
    delete process.env.META_APP_SECRET;
  });

  it('sends a paused housing campaign with the token in the body, never in the address', async () => {
    process.env.META_APP_SECRET = 'test-secret';
    const fetchMock = stub({ id: 'c1' });
    await realMetaAdapter.createCampaign({ ...auth, name: 'n', objective: 'OUTCOME_TRAFFIC', specialAdCategories: ['HOUSING'], countries: ['IN'], status: 'PAUSED', idempotencyKey: 'k1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/act_1\/campaigns$/);
    expect(url).not.toContain('TEST_TOKEN');
    expect((init?.headers as Record<string, string>)['X-Client-Idempotent-Key']).toBe('k1');
    const form = sent(fetchMock);
    expect(form.get('access_token')).toBe('TEST_TOKEN');
    expect(form.get('appsecret_proof')).toBe(createHmac('sha256', 'test-secret').update('TEST_TOKEN').digest('hex'));
    expect(form.get('status')).toBe('PAUSED');
    expect(form.get('special_ad_categories')).toBe('["HOUSING"]');
    expect(form.get('special_ad_category_country')).toBe('["IN"]');
    expect(form.get('is_adset_budget_sharing_enabled')).toBe('false');
  });

  it('sends the budget in paise, an end time and location-only targeting', async () => {
    const fetchMock = stub({ id: 's1' });
    await realMetaAdapter.createAdSet({
      ...auth, campaignId: 'c1', name: 'n', dailyBudget: 500, endTime: '2027-01-05T23:59:59+0530', billingEvent: 'IMPRESSIONS',
      optimizationGoal: 'LINK_CLICKS', destinationType: 'WEBSITE', pageId: 'p1', countries: ['IN'], cities: [{ key: '1017', radiusKm: 25 }], status: 'PAUSED',
    });
    const form = sent(fetchMock);
    expect(form.get('daily_budget')).toBe('50000');
    expect(form.get('end_time')).toBe('2027-01-05T23:59:59+0530');
    expect(JSON.parse(form.get('targeting')!)).toEqual({
      geo_locations: { cities: [{ key: '1017', radius: 25, distance_unit: 'kilometer' }] },
      targeting_automation: { advantage_audience: 0 },
    });
  });

  it('uploads the picture first and uses its hash', async () => {
    const fetchMock = stub({ images: { 'ad.jpg': { hash: 'abc' } } });
    const { imageHash } = await realMetaAdapter.uploadAdImage({ ...auth, filename: 'ad.jpg', bytes: Buffer.from('picture') });
    expect(imageHash).toBe('abc');
    expect(sent(fetchMock).get('bytes')).toBe(Buffer.from('picture').toString('base64'));
  });

  it("passes on Meta's error without the token", async () => {
    stub({ error: { message: 'Invalid parameter' } }, false);
    await expect(realMetaAdapter.setObjectStatus('TEST_TOKEN', 'c1', 'ACTIVE')).rejects.toThrow('Invalid parameter');
  });

  it('reads the status Meta reports', async () => {
    const fetchMock = stub({ status: 'ACTIVE', effective_status: 'WITH_ISSUES' });
    expect(await realMetaAdapter.getObjectStatus('TEST_TOKEN', 'c1')).toEqual({ status: 'ACTIVE', effectiveStatus: 'WITH_ISSUES' });
    expect(fetchMock.mock.calls[0][0]).not.toContain('TEST_TOKEN');
  });

  it("will not read another organization's picture or an outside address", async () => {
    const mine = 'a'.repeat(24);
    const theirs = 'b'.repeat(24);
    await expect(loadAdImage(`/storage/creatives/${theirs}/x/4x5.png`, mine)).rejects.toThrow(/does not belong/);
    await expect(loadAdImage(`https://elsewhere.test/${mine}/ad.png`, mine)).rejects.toThrow(/saved in RealCRM/);
    await expect(loadAdImage(`/storage/creatives/${mine}/x/reel.mp4`, mine)).rejects.toThrow(/PNG or JPG/);
  });

  it('starts the ads login with its own configuration and no scope list', async () => {
    Object.assign(process.env, { META_APP_ID: '111', META_LOGIN_CONFIG_ID: 'REEL_CONFIG', META_ADS_LOGIN_CONFIG_ID: 'ADS_CONFIG' });
    const url = new URL(await realMetaAdapter.getAdsAuthorizationUrl('s1', 'http://localhost:5173/connections/ads-callback'));
    expect(url.searchParams.get('config_id')).toBe('ADS_CONFIG');
    expect(url.searchParams.get('scope')).toBeNull();
    for (const key of ['META_APP_ID', 'META_LOGIN_CONFIG_ID', 'META_ADS_LOGIN_CONFIG_ID']) delete process.env[key];
  });

  it('asks only for allowed ad accounts', async () => {
    const fetchMock = stub({ name: 'Mine', currency: 'INR' });
    expect(await realMetaAdapter.listAdAccounts('TEST_TOKEN', ['act_1'])).toEqual([{ id: 'act_1', name: 'Mine', currency: 'INR' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/act_1?');
  });

  it('turns the results Meta returns into numbers', async () => {
    stub({ data: [{ spend: '12.50', impressions: '900', clicks: '40', actions: [{ action_type: 'lead', value: '3' }] }] });
    expect(await realMetaAdapter.getInsights('TEST_TOKEN', 'c1')).toEqual({ spend: 12.5, impressions: 900, clicks: 40, leads: 3 });
  });

  it('builds a video ad with its thumbnail', async () => {
    const fetchMock = stub({ id: 'cr1' });
    await realMetaAdapter.createAdCreative({ ...auth, name: 'n', pageId: 'p1', message: 'm', link: 'https://example.test', callToAction: 'LEARN_MORE', videoId: 'v1', imageUrl: 'https://example.test/t.jpg' });
    const story = JSON.parse(sent(fetchMock).get('object_story_spec')!);
    expect(story.video_data).toMatchObject({ video_id: 'v1', image_url: 'https://example.test/t.jpg' });
    expect(story.link_data).toBeUndefined();
  });

  it('sends nothing that creates or activates while writes are blocked', async () => {
    delete process.env.META_ADS_WRITES_ENABLED;
    const fetchMock = stub({ id: 'x' });
    const blocked = /blocked/;
    await expect(realMetaAdapter.createCampaign({ ...auth, name: 'n', objective: 'OUTCOME_TRAFFIC', specialAdCategories: ['HOUSING'], countries: ['IN'], status: 'PAUSED' })).rejects.toThrow(blocked);
    await expect(realMetaAdapter.uploadAdImage({ ...auth, filename: 'a.jpg', bytes: Buffer.from('p') })).rejects.toThrow(blocked);
    await expect(realMetaAdapter.uploadAdVideo({ ...auth, filename: 'a.mp4', bytes: Buffer.from('v') })).rejects.toThrow(blocked);
    await expect(realMetaAdapter.setObjectStatus('TEST_TOKEN', 'c1', 'ACTIVE')).rejects.toThrow(blocked);
    expect(fetchMock).not.toHaveBeenCalled();
    // stopping spend is never blocked
    await realMetaAdapter.setObjectStatus('TEST_TOKEN', 'c1', 'PAUSED');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
