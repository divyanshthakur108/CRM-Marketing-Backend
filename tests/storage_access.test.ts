import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { createApp } from '../src/app.js';
import { generateAccessToken } from '../src/utils/token.js';
import { signStorageUrl, hasValidSignature, storageKeyFromPath } from '../src/middleware/storageAccess.js';

const ORG_A = 'a'.repeat(24);
const ORG_B = 'b'.repeat(24);
const dirA = path.resolve(process.cwd(), 'storage', `org_${ORG_A}`);
const sharedDir = path.resolve(process.cwd(), 'storage', 'zz-storage-access-test');
const fileA = `org_${ORG_A}/secret.txt`;
const fileShared = 'zz-storage-access-test/shared.txt';

const tokenFor = (organizationId: string | undefined, isPlatformAdmin = false) =>
  generateAccessToken({ userId: 'u1', email: 'u@example.test', isPlatformAdmin, organizationId, role: 'OWNER' });

describe('/storage needs a login or a signed link', () => {
  const app = createApp();
  beforeAll(() => {
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'secret.txt'), 'org a file');
    fs.writeFileSync(path.join(sharedDir, 'shared.txt'), 'shared file');
  });
  afterAll(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(sharedDir, { recursive: true, force: true });
  });

  it('refuses a request with no login', async () => {
    const res = await request(app).get(`/storage/${fileA}`);
    expect(res.status).toBe(401);
    expect(res.text).not.toContain('org a file');
  });

  it('refuses a bad token', async () => {
    const res = await request(app).get(`/storage/${fileA}`).set('Authorization', 'Bearer not-a-token');
    expect(res.status).toBe(401);
  });

  it('lets the owning organization read its file (header or cookie)', async () => {
    const t = tokenFor(ORG_A);
    const viaHeader = await request(app).get(`/storage/${fileA}`).set('Authorization', `Bearer ${t}`);
    expect(viaHeader.status).toBe(200);
    expect(viaHeader.text).toBe('org a file');
    const viaCookie = await request(app).get(`/storage/${fileA}`).set('Cookie', `accessToken=${t}`);
    expect(viaCookie.status).toBe(200);
  });

  it("blocks another organization from reading an org's file", async () => {
    const res = await request(app).get(`/storage/${fileA}`).set('Authorization', `Bearer ${tokenFor(ORG_B)}`);
    expect(res.status).toBe(403);
    expect(res.text).not.toContain('org a file');
  });

  it('lets a platform administrator read any organization file', async () => {
    const res = await request(app).get(`/storage/${fileA}`).set('Authorization', `Bearer ${tokenFor(undefined, true)}`);
    expect(res.status).toBe(200);
  });

  it('serves shared folders to any signed-in user but not to anonymous visitors', async () => {
    expect((await request(app).get(`/storage/${fileShared}`)).status).toBe(401);
    expect((await request(app).get(`/storage/${fileShared}`).set('Authorization', `Bearer ${tokenFor(ORG_B)}`)).status).toBe(200);
  });

  it('serves a file with a valid signed link and rejects a tampered or expired one', async () => {
    const link = signStorageUrl(fileA, 600);
    const ok = await request(app).get(link);
    expect(ok.status).toBe(200);

    expect((await request(app).get(link.replace(/sig=[0-9a-f]+/, `sig=${'0'.repeat(64)}`))).status).toBe(401);
    expect((await request(app).get(link.replace('secret.txt', 'other.txt'))).status).toBe(401);
    const expired = signStorageUrl(fileA, 60, Date.now() - 3600_000);
    expect((await request(app).get(expired)).status).toBe(401);
  });

  it('a signature for one file does not unlock another', () => {
    const url = new URL('http://x' + signStorageUrl(fileA, 600));
    expect(hasValidSignature(fileA, url.searchParams.get('exp'), url.searchParams.get('sig'))).toBe(true);
    expect(hasValidSignature(fileShared, url.searchParams.get('exp'), url.searchParams.get('sig'))).toBe(false);
  });

  it('rejects path tricks', () => {
    expect(storageKeyFromPath('/../.env')).toBeNull();
    expect(storageKeyFromPath('/a/%2e%2e/b')).toBeNull();
    expect(storageKeyFromPath('/a\\b')).toBeNull();
    expect(storageKeyFromPath('/a/b.png')).toBe('a/b.png');
  });
});
