import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { backupDatabase, verifyBackup, restoreCollections } from '../src/scripts/backupDatabase.js';

describe('database backup tool (isolated test database)', () => {
  let mongod: MongoMemoryServer;
  let root: string;
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('backs up, verifies, detects damage, and restores a named collection (ids and dates survive)', async () => {
    const db = mongoose.connection.db!;
    const id = new mongoose.Types.ObjectId();
    const when = new Date('2026-12-17T10:00:00Z');
    await db.collection('users').insertMany([{ _id: id, email: 'a@x.com', createdAt: when }, { email: 'b@x.com' }]);
    await db.collection('metaconnections').insertOne({ organizationId: id, facebookPage: { accessToken: 'iv:tag:data' } });

    const { dir, manifest } = await backupDatabase(root);
    expect(manifest.collections.filter((c) => c.count > 0).map((c) => `${c.name}=${c.count}`).sort()).toEqual(['metaconnections=1', 'users=2']);
    expect((await verifyBackup(dir)).ok).toBe(true);

    // damage after the backup
    await db.collection('users').updateOne({ _id: id }, { $set: { email: 'changed@x.com' } });
    await db.collection('users').deleteOne({ email: 'b@x.com' });
    expect((await verifyBackup(dir)).problems.join(' ')).toMatch(/users: database now has 1, backup has 2/);

    // dry run writes nothing, apply restores
    expect(await restoreCollections(dir, ['users'], false)).toEqual({ users: 2 });
    expect(await db.collection('users').countDocuments({})).toBe(1);
    await restoreCollections(dir, ['users'], true);
    const back = await db.collection('users').findOne({ _id: id });
    expect(back).toMatchObject({ email: 'a@x.com' });
    expect(back!._id instanceof mongoose.Types.ObjectId).toBe(true);
    expect((back!.createdAt as Date).toISOString()).toBe(when.toISOString());
    expect(await db.collection('users').countDocuments({})).toBe(2);

    // a changed file is caught
    fs.appendFileSync(path.join(dir, 'users.ndjson'), '{"x":1}\n');
    expect((await verifyBackup(dir, false)).problems.join(' ')).toMatch(/fingerprint/);
    await expect(restoreCollections(dir, ['users'], true)).rejects.toThrow(/does not verify/);
  });
});
