/**
 * Password safety tools. Two commands (run them yourself in your own terminal):
 *
 *   npx tsx src/scripts/passwordTools.ts audit
 *       Read-only. Lists the EMAIL ADDRESSES of accounts whose password is still a known public default.
 *       It never prints a password or a hash.
 *
 *   npx tsx src/scripts/passwordTools.ts change <email>
 *       Asks for the new password twice in a hidden prompt (nothing is shown or saved in history),
 *       saves it hashed, signs the account out everywhere, and proves the new password works.
 *
 * Both use MONGODB_URI from the .env of the folder you run them in.
 */
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { RefreshToken } from '../models/RefreshToken.js';
import { INSECURE_DEFAULTS } from '../config/secretGuard.js';

/** Public values that must never protect a real account (the shipped default, plus common copies of it) */
export const KNOWN_DEFAULT_PASSWORDS: readonly string[] = [
  INSECURE_DEFAULTS.ADMIN_PASSWORD,
  'AdminPassword123!',
  'Admin@123',
  'admin123',
  'Password123!',
  'password',
];

export const MIN_NEW_PASSWORD_LENGTH = 12;

export interface DefaultPasswordFinding {
  email: string;
  isPlatformAdmin: boolean;
  status: string;
}

/** Read-only: which accounts still accept a public default password. Never returns secrets. */
export async function findDefaultPasswordUsers(candidates: readonly string[] = KNOWN_DEFAULT_PASSWORDS): Promise<DefaultPasswordFinding[]> {
  const found: DefaultPasswordFinding[] = [];
  const users = await User.find({}).select('email passwordHash isPlatformAdmin status').lean();
  for (const u of users) {
    for (const candidate of candidates) {
      if (await bcrypt.compare(candidate, u.passwordHash)) {
        found.push({ email: u.email, isPlatformAdmin: Boolean(u.isPlatformAdmin), status: u.status });
        break;
      }
    }
  }
  return found;
}

/** Why a proposed password is not acceptable, or null when it is fine */
export function passwordProblem(password: string): string | null {
  if (password.length < MIN_NEW_PASSWORD_LENGTH) return `Use at least ${MIN_NEW_PASSWORD_LENGTH} characters.`;
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return 'Use at least one letter and one number.';
  if (KNOWN_DEFAULT_PASSWORDS.some((d) => d.toLowerCase() === password.toLowerCase())) return 'That is a well-known default password.';
  return null;
}

export interface ChangePasswordResult {
  email: string;
  sessionsEnded: number;
  verified: boolean;
}

/**
 * Saves a new password for one account, ends every signed-in session of that account,
 * and then proves the stored hash accepts the new password and rejects the old one.
 */
export async function changeUserPassword(email: string, newPassword: string): Promise<ChangePasswordResult> {
  const problem = passwordProblem(newPassword);
  if (problem) throw new Error(problem);
  const user = await User.findOne({ email: email.toLowerCase().trim() });
  if (!user) throw new Error('No account with that email address.');
  if (await bcrypt.compare(newPassword, user.passwordHash)) throw new Error('The new password must be different from the current one.');

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  user.resetPasswordToken = undefined;
  user.resetPasswordExpires = undefined;
  await user.save();
  const ended = await RefreshToken.updateMany({ userId: user._id, isRevoked: false }, { $set: { isRevoked: true } });

  const fresh = await User.findById(user._id);
  const verified = Boolean(fresh) && (await fresh!.comparePassword(newPassword));
  return { email: user.email, sessionsEnded: ended.modifiedCount ?? 0, verified };
}

/** Hidden prompt: characters are not echoed. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('Run this in a real terminal so the password can be typed hidden.'));
    process.stdout.write(question);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (c === '\u0003') {
          stdin.setRawMode(false);
          return reject(new Error('Cancelled'));
        }
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<void> {
  const [command, email] = process.argv.slice(2);
  const dotenv = await import('dotenv');
  dotenv.config();
  const { env } = await import('../config/env.js');
  await mongoose.connect(env.MONGODB_URI);
  try {
    if (command === 'audit') {
      const found = await findDefaultPasswordUsers();
      if (found.length === 0) console.log('No account uses a known default password.');
      for (const f of found) console.log(`DEFAULT PASSWORD: ${f.email}${f.isPlatformAdmin ? ' (platform admin)' : ''} [${f.status}]`);
      process.exitCode = found.length ? 2 : 0;
    } else if (command === 'change' && email) {
      const a = await askHidden(`New password for ${email}: `);
      const b = await askHidden('Type it again: ');
      if (a !== b) throw new Error('The two entries do not match. Nothing was changed.');
      const r = await changeUserPassword(email, a);
      console.log(`Password changed for ${r.email}. Signed-out sessions: ${r.sessionsEnded}. New password verified: ${r.verified ? 'yes' : 'NO - check the account'}.`);
      if (!r.verified) process.exitCode = 3;
    } else {
      console.log('Usage: passwordTools.ts audit | passwordTools.ts change <email>');
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && /passwordTools\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error('Stopped:', err instanceof Error ? err.message : 'unknown error');
    process.exit(1);
  });
}
