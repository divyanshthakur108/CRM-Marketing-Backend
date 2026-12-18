/** What the real Meta code would send. fetch is replaced, so nothing leaves this computer. */
import { describe, it, expect, afterEach, vi } from 'vitest';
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
  afterEach(() => {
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
});
