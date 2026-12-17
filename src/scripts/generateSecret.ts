/**
 * Prints a new random secret (96 hex characters) to YOUR terminal so you can paste it into .env yourself.
 *   npx tsx src/scripts/generateSecret.ts
 * Nothing is saved, sent or logged anywhere else. Do not paste the value into chat.
 */
import crypto from 'crypto';

console.log(crypto.randomBytes(48).toString('hex'));
