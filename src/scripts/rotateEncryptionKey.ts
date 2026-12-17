/**
 * Re-encrypts saved Meta tokens from the old ENCRYPTION_KEY to a new one. SAFE BY DEFAULT: it only reports (dry run).
 *
 * Steps (see docs/ENCRYPTION_KEY_ROTATION.md):
 *   1. Back up the database.
 *   2. In .env set ENCRYPTION_KEY=<new key> and ENCRYPTION_KEY_PREVIOUS=<old key>. Restart. (The app reads both.)
 *   3. npx tsx src/scripts/rotateEncryptionKey.ts            (dry run: shows what would change)
 *   4. npx tsx src/scripts/rotateEncryptionKey.ts --apply    (writes)
 *   5. Check connections work, then remove ENCRYPTION_KEY_PREVIOUS and restart.
 *
 * It never prints keys or tokens. A token is only rewritten after the new value is proven to decrypt to the same text.
 */
import mongoose from 'mongoose';
import { MetaConnection } from '../models/MetaConnection.js';
import { PendingMetaSelection } from '../models/PendingMetaSelection.js';
import { decryptToken, encryptToken } from '../utils/crypto.js';

export interface RotationReport {
  total: number;
  alreadyNew: number;
  rotated: number;
  unreadable: number;
  applied: boolean;
}

export async function rotateEncryptionKey(oldKey: string, newKey: string, apply: boolean): Promise<RotationReport> {
  if (!oldKey || !newKey) throw new Error('Both the old and the new key are needed');
  if (oldKey === newKey) throw new Error('The new key must be different from the old key');
  const report: RotationReport = { total: 0, alreadyNew: 0, rotated: 0, unreadable: 0, applied: apply };

  const connections = await MetaConnection.find({ 'facebookPage.accessToken': { $exists: true, $ne: null } });
  for (const conn of connections) {
    const stored = conn.facebookPage?.accessToken;
    if (!stored) continue;
    report.total++;
    try {
      decryptToken(stored, newKey);
      report.alreadyNew++;
      continue;
    } catch {
      /* not readable with the new key: try the old one */
    }
    let plain: string;
    try {
      plain = decryptToken(stored, oldKey);
    } catch {
      report.unreadable++;
      continue;
    }
    const fresh = encryptToken(plain, newKey);
    if (decryptToken(fresh, newKey) !== plain) {
      report.unreadable++;
      continue;
    }
    if (apply) {
      await MetaConnection.updateOne({ _id: conn._id }, { $set: { 'facebookPage.accessToken': fresh } });
    }
    report.rotated++;
  }
  // Unfinished "choose a Page" records hold tokens for at most 10 minutes; drop them so nothing is left on the old key
  if (apply) await PendingMetaSelection.deleteMany({});
  return report;
}

async function main(): Promise<void> {
  const { env } = await import('../config/env.js');
  const oldKey = process.env.ENCRYPTION_KEY_PREVIOUS || '';
  const newKey = env.ENCRYPTION_KEY;
  const apply = process.argv.includes('--apply');
  if (!process.env.ENCRYPTION_KEY) throw new Error('Set ENCRYPTION_KEY to the NEW key first');
  if (!oldKey) throw new Error('Set ENCRYPTION_KEY_PREVIOUS to the OLD key first');
  await mongoose.connect(env.MONGODB_URI);
  try {
    const r = await rotateEncryptionKey(oldKey, newKey, apply);
    console.log(
      `${apply ? 'APPLIED' : 'DRY RUN (nothing written)'}: ${r.total} saved token(s); ` +
        `${r.rotated} ${apply ? 'rewritten' : 'to rewrite'}, ${r.alreadyNew} already on the new key, ${r.unreadable} unreadable (left untouched).`
    );
    if (r.unreadable > 0) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && /rotateEncryptionKey\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error('Rotation stopped:', err instanceof Error ? err.message : 'unknown error');
    process.exit(1);
  });
}
