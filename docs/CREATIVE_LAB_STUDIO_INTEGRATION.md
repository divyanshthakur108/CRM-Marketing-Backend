# Creative Lab: Video Studio integration (audit and plan)

Status: audit done 2026-12-07. Written for the "Integrate completed AI features into the application UI" request.
Rule for this work: only completed and verified functionality is integrated; anything that works only on a website (Google Flow, Gemini site) is shown as a **manual workflow**, never as an automated button.

## 1. What the app already has (do not rebuild)

| Area | Where | State |
|---|---|---|
| Project + facts + upload + knowledge cards | `creativelab/service.ts`, `routes.ts`, page cards 1-3 | Working |
| Clean-up per file (stabilise, straighten, colour, upscale), before/after, approve/reject | `cleanup.ts`, `CleanPanel`, `CleanAllPanel` | Working (basic fixes). Output labelled, needs approval |
| AI photo cleaning through the paid Gemini image API | `aiClean.ts` | Built, **off by default** (`CREATIVE_LAB_AI_CLEAN`), never run against the real API, about USD 0.10 per photo |
| Attach a photo tidied by hand on the Gemini website (before/after, approval) | `POST /assets/:id/cleaned/upload` | Working (manual workflow) |
| Logo, nearby places, map card (free background + exact text) | `BrandCard`, `mapCardRender.ts` | Working |
| Generated results list (finished reels shared with the team) | `ResultsCard`, `POST /projects/:id/results` | Working (upload only) |
| Gemini request counter (free-tier limit 20/day) | `videolab/cacheModel.ts` | Working |
| Captions as ASS, FFmpeg renderer, edit director | `videolab/*` | Working, built for a different product flow |
| Legacy voice-over (ElevenLabs, google-tts-api) | `ai/voiceoverService.ts` | Exists; **not** the approved Puck voice |

## 2. What was proven only by hand (this project's experiments) and is NOT in the app

| Capability | Where it lives now | Ready to integrate? |
|---|---|---|
| Punjabi voice, Gemini TTS, voice **Puck**, one request per take | `storage/scratch/reel-g-final/tts_interiors.mjs`, `gdpl-video-plan/step4/voice_config.json` | **Yes.** Free tier, 1 request, needs the free-tier confirmation already recorded |
| Reel render: stabilised real footage, push/pull/drift camera moves, cross-fades, dark-and-gold look, animated gold-keyword captions, label, end card, voice mix | `storage/scratch/reel-g-final/build.mjs`, `build_gold.mjs` (hard-coded scenes and paths) | **Yes, after rewriting** to read scenes from the chosen files (these scripts are scratch code) |
| Caption timing from the real recording (local Whisper) | `align.py` | **Partly.** Needs Python + Whisper on the machine; fall back to even timing when missing |
| AI presenter: fictional approved presenter, Puck voice, clip made in Google Flow | Google Flow website only | **Not automatable.** No API. Manual workflow only |
| Presenter composite over real room (green matte, light wrap, label, Google mark kept) | `gdpl-video-plan/step4/edit/composite_cine.sh` (ffmpeg) | **Yes** for an uploaded Flow clip |
| AI image enhance with Flow/Gemini site | Websites | Manual workflow (attach and approve exists) |
| AI image to video animation | Google Flow | Not automatable. Manual |

## 3. Limits to show honestly in the UI

- Presenter video: **manual** (Google Flow, about 27 free credits per 9-second clip, no API). The app can store the approved presenter picture, hold the dialogue, accept the clip the person downloads, and composite it. It cannot generate it.
- AI image enhancement through the API is paid and off by default; the free way is the website plus "attach cleaned photo".
- Caption timing from the recording needs local Whisper. Without it, captions are spread evenly and the page says so.
- Punjabi wording must be checked by a Punjabi reader before use (the page says so).
- Gemini free tier: 20 requests per day shared with analysis; each voice take is 1 request.

## 4. Plan

| Phase | Work | Test |
|---|---|---|
| 1 | Backend `studio` service: voice (Puck, 1 request, cost info, approval flag), reel render job (scenes from chosen files, template, captions, voice, grade), job status, download | vitest with a fake Gemini and tiny ffmpeg renders |
| 2 | Presenter: stored presenter reference, upload of a Flow clip, composite endpoint | vitest + one real composite |
| 3 | Frontend wizard on `/admin/creative-lab` with 8 steps, reusing Card/Button/Input/Toast, polling for progress | `tsc`, build, Chrome run-through |
| 4 | Docs, limits, regression run of the existing tests | full suite |

Nothing is committed or pushed. Existing files are edited only where a hook is needed (route registration, one new section on the page).

---

## Multi-client (tenant) isolation — added 7 Dec 2026

### How ownership works (reused, not replaced)
RealCRM already has one tenant system: `Organization` + `Membership` (role per user) + `resolveTenant` (reads the
verified membership, or `x-organization-id` for platform admins). Creative Lab did **not** use it (admin-only, no owner on
projects). It now does:

| Piece | Change |
|---|---|
| `CreativeLabProject`, `CreativeLabVoice`, `CreativeLabReel` | new optional `organizationId` (+ index). Files and results belong to a project, so they are checked through it. |
| `creativelab/tenantGuard.ts` (new) | `labTenantAccess` (tenant + role permission), `router.param` guards for project / file / result / voice / reel ids, list filter, tenant storage folders. |
| `creativelab/routes.ts` | admin-only gate replaced by the tenant gate. `/usage` and `/setup` stay platform-admin only. |
| Storage | new files go to `creative-lab/<organizationId>/<kind>/<uuid>`; cleaned copies, voices and reels stay in the same client folder. |
| Voice limit | each client may start `CREATIVE_LAB_ORG_DAILY_VOICE_LIMIT` (default 6) voice takes per 24 h, so one client cannot use the shared free Gemini quota. |
| Frontend | `ClientBar` shows the open client (platform admins get a selector); the React Query cache is cleared on client or user change (`TenantCacheGuard` in `App.tsx`, and on switch). |

Rules enforced on the server: a client id in the body or header is only honoured if the user has an ACTIVE membership
there (otherwise 403); a resource of another client answers 404 (existence is not revealed); role permissions apply
(viewer = read only; approve/reject needs `creatives:approve`; upload/create `media:upload`; delete `media:delete`).
Reel creation already required the voice and every picked photo to be in the same project.

### Tests
`tests/creativelab_tenancy.test.ts` — 23 tests, three clients (A, B, C) with separate user, project, photo, voice and
reel, all through the real HTTP API: own-data listing, read/upload/change/delete/voice/reel attempts across clients,
stolen photo or voice in a reel, platform-only routes, malformed ids, viewer role, inactive membership, platform-admin
switching, legacy projects, tenant folders, concurrent voice takes, per-client limit. With the guard switched off, 5 of
them fail (checked), so they do detect leaks. Full backend suite: 513 pass, 1 fails (`showcase_poster` text-wrap test,
unrelated; it fails the same way without any of my files).

### Not done yet / limits (honest list)
- **Legacy projects** (made before this change) have no owner: only platform admins see them. No data was changed or
  deleted. A migration (assign each old project to a client) needs your decision; take a database backup first.
- **File URLs** are unguessable (random id, per-client folder) but still served as public static files, as in the rest
  of RealCRM. Signed or authenticated file URLs are not built.
- **Client onboarding** (company profile, team) uses the existing Organizations page and invitations. Brand colours,
  contact details and call-to-action are **not yet applied to reels**; only the existing per-project logo exists.
- **Property data** is still the free-text "project info" turned into a fact sheet; structured fields (price, configuration,
  amenities, floor plans) are not added.
- **Jobs**: voice and reel work runs in-process one after another (restart-safe status, no external queue); no cancel
  button, no per-client cost cap besides the voice limit, no automatic draft preparation after upload.
- **Presenter video and image-to-video** remain manual (Google Flow); no API exists.
- Chrome run-through of the new screens is still to do (Chrome would not open the test page).

## Video check, voice matching and languages (2026-12-10)

- **Automatic check** (`studio/quality.ts`): every finished reel is checked for a black screen, a frozen picture,
  missing sound and wrong length. The result is stored on the reel (`quality`) and shown under the video. It never
  blocks a download.
- **Captions follow the voice** (`studio/voiceSync.ts`): when there is one narration line per scene, the pauses in the
  recording are found with ffmpeg (no AI, no cost) and each scene and caption starts with its line. Words inside a
  line are still spread evenly. If the pauses do not fit the lines, timing is estimated from line length as before.
- **Languages:** Punjabi (default), Hindi or English for the voice and the drafted lines. Drafted on-screen captions
  stay in English and can be edited; Hindi and Punjabi captions use their own fonts.
- **Temporary files:** set `RENDER_TEMP_DIR` (for example `D:/realcrm_render`) to keep large render files off the
  system drive.

## Animated reel style (feature flag, off by default)

An optional second look for reels, drawn with Remotion. The classic ffmpeg style is unchanged and stays the default.

**Switch on:** `cd remotion && npm install`, set `CREATIVE_LAB_ANIMATED=true` in `.env`, restart. Needs Google Chrome on the
server (`REMOTION_BROWSER` if it is not in the usual place). Remotion is free for individuals and small companies; larger
companies need a licence (https://www.remotion.dev/license). Check this before using it commercially.

| Part | Where | Notes |
|---|---|---|
| Template | `remotion/src/Reel.tsx` | 1080×1920. Opening, rooms with word-timed captions, map, facts, amenities, price, closing |
| Server side | `studio/animated.ts` | Private temp folder per job; the renderer process does not receive the server's keys |
| Sound effects | `studio/sfx.ts` | Generated by ffmpeg, so there are no sound files to license |
| Scene order | `studio/autoPlan.ts`, `POST /projects/:id/studio/auto-plan` | Rules on the existing knowledge cards. No AI request |

Facts rules: amenities and place names come only from the project details. The map says it is an illustration and not to
scale, and shows a distance only where one was given. A price screen needs a price in the details **and** the user's
confirmation (`priceConfirmed`); it is never added automatically.

Speed: about 3 to 4 minutes for a 33-second reel on the development laptop.
