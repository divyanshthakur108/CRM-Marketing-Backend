/**
 * Extra safety copy of the ONLY collection the encryption-key migration changes (metaconnections).
 * It is not a replacement for a full database backup (mongodump / Atlas snapshot); it makes the rollback of
 * this one collection quick and exact.
 *
 *   npx tsx src/scripts/backupMetaConnections.ts backup <file.json>
 *   npx tsx src/scripts/backupMetaConnections.ts restore <file.json>      (puts the saved copies back)
 *
 * The file holds tokens in their ENCRYPTED form. Treat it like a secret: keep it outside the project and out of git.
 */
import fs from 'fs';
import mongoose from 'mongoose';
import { MetaConnection } from '../models/MetaConnection.js';

export async function backupMetaConnections(file: string): Promise<number> {
  const docs = await MetaConnection.find({}).lean();
  fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), docs }), { mode: 0o600 });
  return docs.length;
}

export async function restoreMetaConnections(file: string): Promise<number> {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; docs: Array<Record<string, unknown> & { _id: string }> };
  if (parsed.version !== 1 || !Array.isArray(parsed.docs)) throw new Error('This is not a backup made by this tool.');
  let n = 0;
  for (const d of parsed.docs) {
    // Put back only the encrypted token fields; every other field of the live record stays as it is now
    const page = (d.facebookPage ?? {}) as { accessToken?: string };
    if (!page.accessToken) continue;
    const r = await MetaConnection.updateOne({ _id: d._id }, { $set: { 'facebookPage.accessToken': page.accessToken } });
    n += r.modifiedCount ?? 0;
  }
  return n;
}

if (process.argv[1] && /backupMetaConnections\.(ts|js)$/.test(process.argv[1])) {
  (async () => {
    const [cmd, file] = process.argv.slice(2);
    if (!file || !['backup', 'restore'].includes(cmd)) throw new Error('Usage: backupMetaConnections.ts backup|restore <file.json>');
    (await import('dotenv')).config();
    const { env } = await import('../config/env.js');
    await mongoose.connect(env.MONGODB_URI);
    try {
      const n = cmd === 'backup' ? await backupMetaConnections(file) : await restoreMetaConnections(file);
      console.log(`${cmd === 'backup' ? 'Saved' : 'Restored'} ${n} connection record(s) ${cmd === 'backup' ? 'to' : 'from'} ${file}`);
    } finally {
      await mongoose.disconnect();
    }
  })().catch((e) => {
    console.error('Stopped:', e instanceof Error ? e.message : 'unknown error');
    process.exit(1);
  });
}
