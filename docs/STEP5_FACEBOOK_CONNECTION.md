# Step 5: Security and the real Facebook connection (what you do locally)

No secret appears in this file. Never paste passwords, tokens or the App Secret into chat.
Run everything in your own PowerShell window. All commands run in `D:\realcrm_audit\backend`
(the branch with this work). It has no `.env`, so first copy yours (it stays on your computer and is ignored by git):

```powershell
cd D:\realcrm_audit\backend
Copy-Item D:\realcrm\CRM-Marketing-Backend\.env .env
$env:TEMP="D:\tmp_tsc"; $env:TMP="D:\tmp_tsc"
```

## A. Admin passwords
1. See which accounts still use a public default (read-only; prints e-mail addresses only):
   `npx tsx src/scripts/passwordTools.ts audit`
2. For each account listed (the platform admin first):
   `npx tsx src/scripts/passwordTools.ts change admin@realcrm.in`
   You type the new password twice in a hidden prompt (12+ characters, a letter and a number, not a known default).
   The script saves it hashed, signs that account out everywhere, and prints `New password verified: yes`.
3. Run the audit again. It must say `No account uses a known default password.`
4. Open the app and sign in with the new password. In `.env` set `ADMIN_PASSWORD` to something else or delete the line
   (`seedAdmin.ts` would otherwise put the old value back if you ever run it).

## B. Encryption key (do NOT do this until you approve it)
Everything is tested on a throwaway database (`tests/encryption_key_rotation.test.ts`: backup, migrate, read with the new key, roll back).
When you approve, in this order:
1. Full backup: Atlas snapshot (or `mongodump`). Then the extra copy of the one collection that changes:
   `npx tsx src/scripts/backupMetaConnections.ts backup D:\backups\metaconnections.json` (keep the file private, outside the project).
2. New key (shown only in your window): `npx tsx src/scripts/generateSecret.ts`. Save it in your password manager.
3. `.env`: `ENCRYPTION_KEY_PREVIOUS=<old>` and `ENCRYPTION_KEY=<new>`. Restart the backend.
4. Dry run: `npx tsx src/scripts/rotateEncryptionKey.ts` -> must say `0 unreadable`.
5. Apply: `npx tsx src/scripts/rotateEncryptionKey.ts --apply`. Check Connections still shows Connected.
6. Remove `ENCRYPTION_KEY_PREVIOUS`, restart. Keep the old key and the backup file for 30 days.
Rollback: put the old key back as `ENCRYPTION_KEY`, then `npx tsx src/scripts/backupMetaConnections.ts restore D:\backups\metaconnections.json`.
What the key protects: only `metaconnections.facebookPage.accessToken` and the 10-minute "choose a Page" holding records (the apply step deletes those).

## C. Meta app settings (developers.facebook.com, app RealCRM Automation, App ID 1147297828058829)
- Facebook Login for Business -> Settings -> Valid OAuth Redirect URIs: add exactly
  `http://localhost:5173/connections/callback` (no trailing slash). Production later needs its own https address.
- Configuration 1196004209602625: token type **User access token** (the app lists Pages with `/me/accounts`, which a system-user token cannot do),
  permissions `pages_show_list`, `pages_manage_posts`, `pages_read_engagement`.
- Your Facebook account must have a role on the Page "Realcrm API" (Page ID 1591353004055106), and be a developer/tester of the app while it is in Development mode.
- App Secret: Settings -> Basic -> Show. Copy it only into `.env` yourself.

## D. `.env` for the live connection test (never commit)
```
META_ADAPTER=meta
META_APP_ID=1147297828058829
META_APP_SECRET=<you type it>
META_REDIRECT_URI=http://localhost:5173/connections/callback
META_LOGIN_CONFIG_ID=1196004209602625
META_REEL_ALLOWED_PAGE_IDS=1591353004055106
META_REEL_PUBLISH_ENABLED=false
META_REEL_SCHEDULER_ENABLED=false
```
Keep both Reel switches off in Step 5: connecting does not publish anything.

Link/text posts from the Publishing screen are a separate switch, `META_ORGANIC_PUBLISH_ENABLED` (off by default), plus `META_ORGANIC_ALLOWED_PAGE_IDS` (empty by default). With `META_ADAPTER=meta` nothing is posted to a Page unless both are set. Leave them unset in Step 5.
Check it (no network, no database, no secret printed): `npx tsx src/scripts/checkFacebookConfig.ts` -> every line must start with `OK`.
`ENCRYPTION_KEY` must be rotated first (section B): with the public default the app refuses to store a real token (`ENCRYPTION_KEY_INSECURE`).

## E. The live connection test (needs your approval first)
Connections -> Connect Meta Suite -> Facebook login (authorize) -> choose **Realcrm API** if asked -> "Connected successfully".
The page must show the Page name `Realcrm API`, ID `1591353004055106`, `Stored (encrypted)` and the token status.
Disconnect (button on the page) wipes the saved token and Page; Connect again reconnects. Each client has its own connection.

## How the connection works (Meta documentation)
- Login for Business: the login address carries `config_id` and `response_type=code` (no `scope`); the redirect address must match the dashboard exactly.
- Server swaps the code for a user token, then asks for a long-lived one (`grant_type=fb_exchange_token`). A refusal keeps the first token.
- `/me/accounts` with that token returns the Pages and their Page tokens. Meta says Page tokens from a long-lived user token carry no expiry date, but can be invalidated (password change, app removed, permissions revoked).
- The Page token is then checked with `debug_token` (app secret in a header, never in an address): invalid tokens are refused and any expiry date is stored.
  When a token stops working the app shows "Reconnect Facebook".
- The Page token is encrypted (AES-256-GCM) before saving and is never returned to the browser or written to logs.
- Several Pages shared: the person chooses one (names only); the others' tokens are held encrypted for 10 minutes then deleted.

## Not verified live yet
How the Configuration-ID login actually hands back a Page token for your configuration, and the exact `expires_at` value Facebook reports for it
(the docs do not say what `0` means; the app treats it as "no expiry date reported"). Section E answers both.
