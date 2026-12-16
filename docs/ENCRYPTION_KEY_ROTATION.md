# Rotating ENCRYPTION_KEY and other credentials

No secret values are written in this file. Never paste real keys into chat, tickets or commits.

## What ENCRYPTION_KEY protects
Only one thing: the saved Facebook Page access token in `MetaConnection.facebookPage.accessToken` (AES-256-GCM).
If the key is changed without migrating, every saved Meta connection stops working and clients must reconnect.
No other field uses this key.

## Why rotate
The current key equals the default that is committed in the code, so anyone with the code can decrypt a copy of the
database. A production start already refuses the default key (`src/config/secretGuard.ts`).

## Zero-downtime rotation
1. **Back up** the database (Atlas snapshot or `mongodump`). Do not skip this.
2. Make a new key: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` and keep it in a password manager.
3. In the backend `.env`: set `ENCRYPTION_KEY=<new>` and `ENCRYPTION_KEY_PREVIOUS=<old>`. Restart the backend.
   The app now reads tokens written with either key.
4. Dry run (writes nothing): `npx tsx src/scripts/rotateEncryptionKey.ts`
   Expect `0 unreadable`. If any are unreadable, stop and investigate (they stay untouched).
5. Apply: `npx tsx src/scripts/rotateEncryptionKey.ts --apply`
6. Check Connections works for a client, then delete `ENCRYPTION_KEY_PREVIOUS` from `.env` and restart.
7. Keep the old key in the password manager for 30 days in case the backup must be restored, then destroy it.

The script is idempotent, rewrites a token only after proving the new ciphertext decrypts to the same text, and never prints keys or tokens.
Tested in `tests/encryption_key_rotation.test.ts` on an in-memory database with test keys only.

## Other credentials to rotate (checklist)
| Credential | Where | Action |
|---|---|---|
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | `.env` | Rotated locally on this machine. Rotate on every other environment. All users sign in again. |
| Admin passwords (`ADMIN_PASSWORD` account and any other platform admin) | Database | Change in the app by each admin. The old default is public. |
| `ENCRYPTION_KEY` | `.env` | Follow the steps above. |
| `MONGODB_URI` (Atlas user password) | `.env` | Rotate if the connection string was ever shared. Create a new Atlas user, update `.env`, delete the old user. |
| `GEMINI_API_KEY`, `SARVAM_*`, `ELEVENLABS_*`, `CLOUDINARY_*`, `META_APP_SECRET` | `.env` | Rotate in each provider dashboard if the file or a screenshot was shared. |
| Test password strings in `e2e/` and `tests/` | Git | They are test-only values, but must never match a real account. |

Git history still contains the old default values. They are public defaults, not live secrets, once the live ones are rotated.
