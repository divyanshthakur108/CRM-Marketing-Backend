/**
 * Whole-database backup without any extra program (mongodump is not needed).
 *   npx tsx src/scripts/backupDatabase.ts backup <folder>             writes <folder>\backup-YYYYMMDD-HHMMSS\
 *   npx tsx src/scripts/backupDatabase.ts verify <backup-folder>      checks every file against its fingerprint and the live counts
 *   npx tsx src/scripts/backupDatabase.ts restore <backup-folder> <collection> [<collection>...] [--apply]
 *        Puts the saved documents of the NAMED collections back (replaces by _id, never deletes). Without --apply it only reports.
 *
 * Reads MONGODB_URI from .env. It only READS the database when backing up or verifying.
 * The backup holds password hashes and encrypted tokens: keep it private, outside the project, never in git.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import readline from 'readline';
import mongoose from 'mongoose';
import { BSON } from 'mongodb';

const EJSON = BSON.EJSON;

export interface BackupManifest {
  version: 1;
  createdAt: string;
  database: string;
  collections: Array<{ name: string; count: number; file: string; sha256: string }>;
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export async function backupDatabase(root: string): Promise<{ dir: string; manifest: BackupManifest }> {
  const db = mongoose.connection.db!;
  const dir = path.join(root, `backup-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true });
  const manifest: BackupManifest = { version: 1, createdAt: new Date().toISOString(), database: db.databaseName, collections: [] };
  const list = await db.listCollections({}, { nameOnly: true }).toArray();
  for (const c of list.filter((c) => !c.name.startsWith('system.')).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = `${c.name}.ndjson`;
    const out = fs.createWriteStream(path.join(dir, file), { encoding: 'utf8' });
    const hash = crypto.createHash('sha256');
    let count = 0;
    for await (const doc of db.collection(c.name).find({})) {
      const line = EJSON.stringify(doc, { relaxed: false }) + '\n';
      hash.update(line);
      if (!out.write(line)) await new Promise<void>((r) => out.once('drain', () => r()));
      count++;
    }
    await new Promise<void>((r) => out.end(r));
    manifest.collections.push({ name: c.name, count, file, sha256: hash.digest('hex') });
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { dir, manifest };
}

export interface VerifyReport {
  ok: boolean;
  problems: string[];
  collections: number;
  documents: number;
}

/** Re-reads every file: fingerprint and line count must match the manifest; live counts are compared too (growth is fine, shrinkage is flagged) */
export async function verifyBackup(dir: string, checkLive = true): Promise<VerifyReport> {
  const problems: string[] = [];
  let documents = 0;
  const mpath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(mpath)) return { ok: false, problems: ['manifest.json is missing'], collections: 0, documents: 0 };
  const manifest = JSON.parse(fs.readFileSync(mpath, 'utf8')) as BackupManifest;
  for (const c of manifest.collections) {
    const fpath = path.join(dir, c.file);
    if (!fs.existsSync(fpath)) {
      problems.push(`${c.name}: file missing`);
      continue;
    }
    const hash = crypto.createHash('sha256');
    let lines = 0;
    let bad = 0;
    const rl = readline.createInterface({ input: fs.createReadStream(fpath, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      hash.update(line + '\n');
      try {
        EJSON.parse(line);
      } catch {
        bad++;
      }
      lines++;
    }
    documents += lines;
    if (hash.digest('hex') !== c.sha256) problems.push(`${c.name}: fingerprint does not match (file changed or damaged)`);
    if (lines !== c.count) problems.push(`${c.name}: ${lines} documents in file, ${c.count} expected`);
    if (bad) problems.push(`${c.name}: ${bad} unreadable line(s)`);
    if (checkLive && mongoose.connection.db) {
      const live = await mongoose.connection.db.collection(c.name).countDocuments({});
      if (live < c.count) problems.push(`${c.name}: database now has ${live}, backup has ${c.count} (documents were removed after the backup)`);
    }
  }
  return { ok: problems.length === 0, problems, collections: manifest.collections.length, documents };
}

export async function restoreCollections(dir: string, names: string[], apply: boolean): Promise<Record<string, number>> {
  const report = await verifyBackup(dir, false);
  if (!report.ok) throw new Error(`The backup does not verify, nothing restored: ${report.problems.join('; ')}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as BackupManifest;
  const result: Record<string, number> = {};
  for (const name of names) {
    const c = manifest.collections.find((x) => x.name === name);
    if (!c) throw new Error(`"${name}" is not in this backup`);
    let n = 0;
    let batch: Array<{ replaceOne: { filter: { _id: unknown }; replacement: Record<string, unknown>; upsert: true } }> = [];
    const flush = async () => {
      if (apply && batch.length) await mongoose.connection.db!.collection(name).bulkWrite(batch as never);
      batch = [];
    };
    const rl = readline.createInterface({ input: fs.createReadStream(path.join(dir, c.file), { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const doc = EJSON.parse(line) as Record<string, unknown> & { _id: unknown };
      batch.push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
      n++;
      if (batch.length >= 500) await flush();
    }
    await flush();
    result[name] = n;
  }
  return result;
}

async function main(): Promise<void> {
  const [cmd, target, ...rest] = process.argv.slice(2);
  if (!cmd || !target || !['backup', 'verify', 'restore'].includes(cmd)) throw new Error('Usage: backupDatabase.ts backup <folder> | verify <backup-folder> | restore <backup-folder> <collection...> [--apply]');
  (await import('dotenv')).config();
  const { env } = await import('../config/env.js');
  await mongoose.connect(env.MONGODB_URI);
  try {
    if (cmd === 'backup') {
      const { dir, manifest } = await backupDatabase(target);
      const docs = manifest.collections.reduce((s, c) => s + c.count, 0);
      console.log(`Backup written to ${dir}\n${manifest.collections.length} collections, ${docs} documents. Next: verify it.`);
    } else if (cmd === 'verify') {
      const r = await verifyBackup(target);
      console.log(r.ok ? `BACKUP OK: ${r.collections} collections, ${r.documents} documents, every fingerprint matches.` : `BACKUP PROBLEMS:\n- ${r.problems.join('\n- ')}`);
      process.exitCode = r.ok ? 0 : 2;
    } else {
      const apply = rest.includes('--apply');
      const names = rest.filter((a) => a !== '--apply');
      if (!names.length) throw new Error('Name the collection(s) to restore.');
      const r = await restoreCollections(target, names, apply);
      console.log(`${apply ? 'RESTORED' : 'DRY RUN (nothing written)'}: ${Object.entries(r).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && /backupDatabase\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error('Stopped:', e instanceof Error ? e.message : 'unknown error');
    process.exit(1);
  });
}
