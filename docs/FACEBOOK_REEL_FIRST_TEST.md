# Facebook Reel: first real test (test Page only)

> **Result (reported by the owner, December 2026): Test A PASSED.** Page Realcrm API (1591353004055106), Facebook video id 2317933528781653, 1080x1920, 33.5 s, 27.1 MB, upload successful, processing Ready, state Draft. Do not upload this video again. Not yet confirmed: where the draft shows in Facebook and who can see it. Test B (through the app) is not done.

Nothing in this file publishes anything by itself. Every step that talks to Facebook is run by you, on your machine.
**Never paste a token, App Secret or password into chat, a file, a screenshot or a commit.**

## 0. Where the code is
All Facebook work is on the local branch `feature/facebook-reels`, checked out in **`D:\realcrm_audit\backend`** (and `D:\realcrm_audit\frontend`). Your main folders `D:\realcrm\...` do not have it yet, and I have not merged anything.
- **Test A** runs from `D:\realcrm_audit\backend` and only reads the video from your main folder. It needs no `.env` and no database.
- **Test B** (the app) and the encryption-key rotation need this branch merged into your working branches. That needs your approval; tell me when you want it.

## 1. What Meta's documentation says (checked against the official pages, December 2026)
| Topic | What the docs say |
|---|---|
| Steps | start (`POST /{page-id}/video_reels`, `upload_phase=start`) -> upload to the `upload_url` (header `Authorization: OAuth <Page token>`, `offset`, `file_size`) -> check status -> finish (`upload_phase=finish`, `video_state`) |
| `video_state` | `DRAFT`, `SCHEDULED`, `PUBLISHED`. Scheduled needs `scheduled_publish_time` 10 minutes to 29 days ahead (not built yet) |
| Permissions | Page token from a user who can create content on the Page; login permissions `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` |
| Video | MP4, 9:16, at least 540x960 (1080x1920 best), 24-60 fps, 3-90 seconds, H.264, AAC audio (the exact audio and keyframe settings are not in the pages checked this session; the format checker only warns on them) |
| Limit | 30 API-published Reels per Page per 24 hours |
| API version | `v27.0` in the current examples (the code uses it; change with `META_GRAPH_VERSION`) |
| **Not stated by Meta** | where an API **draft** shows up (Business Suite? Page Reels drafts?), whether a draft can be published later through the API, whether drafts expire, whether a Development-mode app may publish, and how to get a non-expiring Page token |

So: the first test uses `DRAFT`, and we confirm with our own eyes where it appears. Do not assume.

## 2. The video chosen for the test (already exists, nothing was generated)
`D:\realcrm\CRM-Marketing-Backend\storage\creative-lab\6ae477756c6134c0bd8bab32\studio\reels\1797226058878-0a571527-reel.mp4`
(Video Studio reel from 14 Dec 2026)

Checked with ffprobe (read-only) and with the project's own format checker:
H.264 High, 1080x1920 (9:16), 30 fps progressive, 33.5 s, 27 MB, AAC-LC 48 kHz stereo, MP4. **All Facebook rules pass.**
Keyframes are every 3-8 s. I could not confirm a Meta rule about this, so it is only a thing to watch: if Facebook processes the video badly, we re-encode a copy.
Before you send it, look at it yourself and confirm it is fine to appear on the test Page. It was made with AI voice/scenes, so the test uses `--ai` (adds Facebook's "AI-generated" label).

## 3. Credentials: what, where
| Item | Secret? | Where it lives | Needed for |
|---|---|---|---|
| App ID `1147297828058829` | no | `.env` -> `META_APP_ID` | app flow (Test B) |
| Configuration ID `1196004209602625` | no | `.env` -> `META_LOGIN_CONFIG_ID` | app flow (Test B) |
| Page ID `1591353004055106` | no | `.env` -> `META_REEL_ALLOWED_PAGE_IDS`; terminal variable for Test A | both |
| **Page access token** (fresh) | **yes** | only in the terminal window for Test A (hidden prompt below). For Test B it is saved encrypted by the app after login | both |
| **App Secret** | **yes** | `.env` -> `META_APP_SECRET` on your own computer only | Test B only |

`.env` is the file `D:\realcrm\CRM-Marketing-Backend\.env`. It is not committed to git. Never put a secret in `.env.example`.

### Revoke anything that was ever exposed
1. If an App Secret or token was ever pasted into chat, a file or a screenshot: in the Meta App Dashboard -> App settings -> Basic, **reset the App Secret**; then, on Facebook, open Settings -> Business integrations, remove **RealCRM Automation** and add it again by logging in. Old user and Page tokens stop working when the app is removed/re-authorised.
2. Generate a brand-new Page token (step 5A-2). Use it once; do not save it.

## 4. Two blockers and how to clear them safely
Test A (below) does **not** need either of these, because it keeps the token only in memory and saves nothing. **Test B (the app) refuses to run in real mode until both are done.**

### 4a. Default admin password
The platform admin password in `.env` is still the public default. To change it:
1. Generate a strong secret on your machine (it prints in your terminal only):
   `cd D:\realcrm_audit\backend` then `npx tsx src/scripts/generateSecret.ts`
2. Open `.env`, set `ADMIN_PASSWORD=` to a new password you choose (the generated value works), save.
3. In `D:\realcrm\CRM-Marketing-Backend` (your main folder, which has your `.env`) run `npx tsx src/scripts/seedAdmin.ts`. It updates the admin account's password to the `.env` value in the database that `MONGODB_URI` points to. **Check `MONGODB_URI` first: if it is not your local test database, stop and tell me.**
4. Sign in again. Any other account that still has a default password: use "Forgot password", or tell me which accounts.
I did not do this for you: it changes real accounts.

### 4b. Default ENCRYPTION_KEY (needs your approval)
It protects saved Facebook tokens. Rotation is built and tested (6 tests on a fake database) but **not applied**. To apply it, you approve it, I merge this branch into your working branch (the rotation script is only on this branch), and then in `D:\realcrm\CRM-Marketing-Backend`:
1. **Back up the database first** (for example `mongodump`, or an Atlas snapshot). Do not continue without a backup.
2. Generate a new key: `npx tsx src/scripts/generateSecret.ts`
3. In `.env`: set `ENCRYPTION_KEY_PREVIOUS=<the old key currently in .env>` and `ENCRYPTION_KEY=<the new key>`. Restart the backend.
4. Dry run (changes nothing): `npx tsx src/scripts/rotateEncryptionKey.ts`. It must report 0 unreadable.
5. Apply: `npx tsx src/scripts/rotateEncryptionKey.ts --apply`. Then check the Connections page still shows Connected.
6. Remove `ENCRYPTION_KEY_PREVIOUS` from `.env` and restart. Keep the backup until everything works.
Details and the safety reasoning: `docs/ENCRYPTION_KEY_ROTATION.md`.

## 5. Test A: one command, no database (recommended first)
### 5A-1. Get a fresh Page token
1. Open Graph API Explorer (developers.facebook.com/tools/explorer).
2. Meta App: **RealCRM Automation**. User or Page: **Get Page Access Token**. Permissions: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`. Generate, and pick **Realcrm API** when asked.
3. Copy the token. Do not paste it anywhere except step 5A-2.

### 5A-2. Run the test (PowerShell, in the backend folder)
```powershell
cd D:\realcrm_audit\backend

# hidden prompt: the token is not shown and not saved in history
$s = Read-Host "Paste the NEW Page token" -AsSecureString
$env:META_TEST_PAGE_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
$env:META_TEST_PAGE_ID = "1591353004055106"
$env:META_REEL_ALLOWED_PAGE_IDS = "1591353004055106"
$env:FFMPEG_PATH = (Get-Command ffmpeg).Source

$video = "D:\realcrm\CRM-Marketing-Backend\storage\creative-lab\6ae477756c6134c0bd8bab32\studio\reels\1797226058878-0a571527-reel.mp4"

# 1) checks the file and settings only; sends nothing
npx tsx src/scripts/reelSmokeTest.ts $video --draft --ai --dry-run

# 2) sends it to the test Page as a private DRAFT (needs your OK)
npx tsx src/scripts/reelSmokeTest.ts $video --draft --ai --confirm

# 3) clean up: forget the token
Remove-Item Env:META_TEST_PAGE_TOKEN
```
Expected: `Video: h264 1080x1920 ... ✔ Video format is accepted`, then steps 1/4 to 4/4, and finally `✔ Done. Video id ..., state: draft`.

### 5A-3. Look for the draft
Check **Meta Business Suite** (Content -> Reels / Drafts) and the Page's **Reels** tab (draft section), as the Page admin. Tell me what you see and where. That is the missing fact in Meta's docs.
Public publishing (`--publish --confirm`) is a separate step: only after you have seen the draft and told me to go ahead.

### If something fails
| Message | Meaning / fix |
|---|---|
| code 190 | token expired or invalid: make a new one |
| code 10 or 200-299 | missing permission, or you are not allowed to create content on the Page, or the app mode blocks it (see the app's mode and your role on the app) |
| 1363128 / 1363127 / 1363129 / 1363040 | duration / resolution / frame rate / aspect ratio rejected |
| `Still processing after about 3 minutes` | wait, then look at the Page; do not re-run blindly (it would upload a second copy) |

## 6. Test B: through the app (only after 4a and 4b)
1. In `.env` (never commit it):
```
META_ADAPTER=meta
META_APP_ID=1147297828058829
META_APP_SECRET=<from the App Dashboard; you type it here yourself>
META_REDIRECT_URI=http://localhost:5173/connections/callback
META_LOGIN_CONFIG_ID=1196004209602625
META_REEL_PUBLISH_ENABLED=true
META_REEL_ALLOWED_PAGE_IDS=1591353004055106
```
2. Add `http://localhost:5173/connections/callback` to the app's Valid OAuth Redirect URIs in the Meta dashboard. Restart the backend.
3. Connections -> Connect Meta Suite -> Facebook login -> choose **Realcrm API**. The page returns to Connections showing the Page name.
4. Video Studio (step 8) or Creative Lab results -> **Publish to Facebook**. The Page shows "Live Facebook". Pick the reel, **Save as Draft**, confirm.
Not tested live yet: this app login flow, and how the Configuration ID flow hands back a Page token (the Meta pages I read do not say). If the connection step fails, Test A still works, and we fix the app flow next.

## 7. Safe defaults to keep
- Publishing needs `META_REEL_PUBLISH_ENABLED=true`, an allowed Page id, a confirmation click each time, and a safe `ENCRYPTION_KEY`.
- A video can go to a Page only once. A timeout is treated as "unknown": Retry first asks Facebook and never posts twice.
- Scheduling is not built; it comes only after the first real test works.
