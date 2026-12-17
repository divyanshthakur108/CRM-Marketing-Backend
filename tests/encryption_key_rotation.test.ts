import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MetaConnection } from '../src/models/MetaConnection.js';
import { encryptToken, decryptToken, decryptTokenWithFallback } from '../src/utils/crypto.js';
import { rotateEncryptionKey } from '../src/scripts/rotateEncryptionKey.js';

const OLD = 'old-test-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NEW = 'new-test-key-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('ENCRYPTION_KEY rotation (isolated test database, test keys only)', () => {
  let mongod: MongoMemoryServer;
  const orgs = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await MetaConnection.deleteMany({});
    await MetaConnection.create({ organizationId: orgs[0], facebookPage: { connected: true, pageId: 'p1', accessToken: encryptToken('token-one', OLD) } });
    await MetaConnection.create({ organizationId: orgs[1], facebookPage: { connected: true, pageId: 'p2', accessToken: encryptToken('token-two', NEW) } });
    await MetaConnection.create({ organizationId: orgs[2], facebookPage: { connected: true, pageId: 'p3', accessToken: 'not-a-valid-ciphertext' } });
  });

  const stored = async (i: number) => (await MetaConnection.findOne({ organizationId: orgs[i] }))!.facebookPage.accessToken!;

  it('dry run reports but writes nothing', async () => {
    const before = await stored(0);
    const r = await rotateEncryptionKey(OLD, NEW, false);
    expect(r).toMatchObject({ total: 3, rotated: 1, alreadyNew: 1, unreadable: 1, applied: false });
    expect(await stored(0)).toBe(before);
  });

  it('apply re-encrypts old tokens, keeps the plain text identical, skips new and unreadable ones', async () => {
    const newOne = await stored(1);
    const broken = await stored(2);
    const r = await rotateEncryptionKey(OLD, NEW, true);
    expect(r).toMatchObject({ rotated: 1, alreadyNew: 1, unreadable: 1, applied: true });
    expect(decryptToken(await stored(0), NEW)).toBe('token-one');
    const rewritten = await stored(0);
    expect(() => decryptToken(rewritten, OLD)).toThrow();
    expect(await stored(1)).toBe(newOne);
    expect(await stored(2)).toBe(broken);
  });

  it('is safe to run twice', async () => {
    await rotateEncryptionKey(OLD, NEW, true);
    const again = await rotateEncryptionKey(OLD, NEW, true);
    expect(again).toMatchObject({ rotated: 0, alreadyNew: 2, unreadable: 1 });
    expect(decryptToken(await stored(0), NEW)).toBe('token-one');
  });

  it('refuses identical or missing keys', async () => {
    await expect(rotateEncryptionKey(OLD, OLD, true)).rejects.toThrow();
    await expect(rotateEncryptionKey('', NEW, true)).rejects.toThrow();
  });

  it('while ENCRYPTION_KEY_PREVIOUS is set the app can read tokens from before and after the change', () => {
    const current = process.env.ENCRYPTION_KEY_PREVIOUS;
    process.env.ENCRYPTION_KEY_PREVIOUS = OLD;
    try {
      expect(decryptTokenWithFallback(encryptToken('before', OLD))).toBe('before');
      expect(decryptTokenWithFallback(encryptToken('after'))).toBe('after');
    } finally {
      if (current === undefined) delete process.env.ENCRYPTION_KEY_PREVIOUS;
      else process.env.ENCRYPTION_KEY_PREVIOUS = current;
    }
  });

  it('without a previous key an old-key token fails clearly', () => {
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    expect(() => decryptTokenWithFallback(encryptToken('x', OLD))).toThrow();
  });
});

describe('Full rehearsal: back up, migrate, verify, roll back (isolated database, test keys only)', () => {
  let mongod: MongoMemoryServer;
  const OLDK = 'old-test-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const NEWK = 'new-test-key-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const orgs = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  it('backup -> migrate -> new key reads everything -> restore puts the old ciphertext back', async () => {
    const { backupMetaConnections, restoreMetaConnections } = await import('../src/scripts/backupMetaConnections.js');
    const { PendingMetaSelection } = await import('../src/models/PendingMetaSelection.js');
    const os = await import('os');
    const path = await import('path');
    const fs = await import('fs');
    await MetaConnection.deleteMany({});
    await PendingMetaSelection.deleteMany({});
    await MetaConnection.create({ organizationId: orgs[0], facebookPage: { connected: true, pageId: 'p1', pageName: 'Page One', accessToken: encryptToken('token-one', OLDK) } });
    await MetaConnection.create({ organizationId: orgs[1], facebookPage: { connected: true, pageId: 'p2', pageName: 'Page Two', accessToken: encryptToken('token-two', OLDK) } });
    await PendingMetaSelection.create({ organizationId: orgs[0], pages: [{ id: 'p9', name: 'x', accessToken: encryptToken('t9', OLDK) }] });
    const before = (await MetaConnection.find({}).lean()).map((c) => c.facebookPage.accessToken).sort();

    const file = path.join(os.tmpdir(), `rehearsal-${Date.now()}.json`);
    try {
      expect(await backupMetaConnections(file)).toBe(2);

      const dry = await rotateEncryptionKey(OLDK, NEWK, false);
      expect(dry).toMatchObject({ total: 2, rotated: 2, unreadable: 0, applied: false });
      expect(await PendingMetaSelection.countDocuments({})).toBe(1); // a dry run changes nothing

      const done = await rotateEncryptionKey(OLDK, NEWK, true);
      expect(done).toMatchObject({ total: 2, rotated: 2, unreadable: 0, applied: true });
      expect(await PendingMetaSelection.countDocuments({})).toBe(0); // unfinished Page choices are dropped

      const after = await MetaConnection.find({}).lean();
      const plain = after.map((c) => decryptToken(c.facebookPage.accessToken!, NEWK)).sort();
      expect(plain).toEqual(['token-one', 'token-two']);
      expect(() => decryptToken(after[0].facebookPage.accessToken!, OLDK)).toThrow(); // old key no longer opens them
      expect(after.map((c) => c.facebookPage.pageName).sort()).toEqual(['Page One', 'Page Two']); // other fields untouched

      // Roll back
      expect(await restoreMetaConnections(file)).toBe(2);
      const restored = (await MetaConnection.find({}).lean()).map((c) => c.facebookPage.accessToken).sort();
      expect(restored).toEqual(before);
      expect((await MetaConnection.find({}).lean()).map((c) => decryptToken(c.facebookPage.accessToken!, OLDK)).sort()).toEqual(['token-one', 'token-two']);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('restore refuses a file that is not a backup of this tool', async () => {
    const { restoreMetaConnections } = await import('../src/scripts/backupMetaConnections.js');
    const os = await import('os');
    const path = await import('path');
    const fs = await import('fs');
    const file = path.join(os.tmpdir(), `bad-${Date.now()}.json`);
    fs.writeFileSync(file, '{"hello":1}');
    try {
      await expect(restoreMetaConnections(file)).rejects.toThrow(/not a backup/);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
