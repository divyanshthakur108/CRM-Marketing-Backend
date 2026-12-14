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

## Professional quality pass (Step 3, 2026-12-14)

No paid service is used. Everything below runs on the computer with ffmpeg, arithmetic and the Remotion template.

- **Footage check** (`studio/footage.ts`): samples each file at 4 pictures a second and measures sharpness, camera
  shake (how much the movement changes) and brightness. It also makes a small fingerprint to spot the same footage
  uploaded twice. Results are cached by file hash in `<RENDER_TEMP_DIR>/footage-cache`. Files are only read, never
  changed or deleted. Blurry or shaky files rank lower; the best seconds of a clip are chosen.
- **Narration matching** (`studio/narration.ts`, `studio/autoPlan.ts`): `POST /projects/:id/studio/auto-plan` accepts
  `voiceId`. Each spoken line (Punjabi, Hindi or English keywords) is matched to a topic and gets one scene showing
  it: location → map, amenities → amenities screen, kitchen → a kitchen clip, and so on. A room is never named on a
  shot of something else; if no clip shows a room the notes say so. Office rooms, ceiling-only shots and
  hands-in-cupboard close-ups are avoided using the AI's own shot descriptions.
- **Stabilising** (`animated.ts`, `stabiliser`): `vidstabdetect` then `vidstabtransform` on every video clip. If this
  ffmpeg lacks vidstab the clip is used as it is (a warning is logged). On three real clips shake fell 28–56%.
- **Template** (`remotion/src/Reel.tsx`): camera move per scene (push, pull, drift, tilt; set by the room, never the
  same twice in a row), a transition per scene type (rise, slide, dissolve, zoom, doors), kinetic captions placed
  above the bottom safe zone (gold keywords may span several words: `*3 & 4 BHK*`), a map with curved connections to
  the named places, amenity cards with line icons, and a new opening and closing card.
- **Workflow**: switching style re-arranges an untouched automatic plan; a hand-made plan keeps its order and gains the
  map and amenities screens. The approved voice and the property name as title persist after a reload.

Limits: caption words are timed inside each spoken line by word length, not by true speech alignment (there is no
free Punjabi aligner here), and the captions are in the script language the user typed. Source clips are low
resolution, which limits sharpness. A clip with no good seconds is still used if nothing better exists.

## Several properties per client (Step 4, 2026-12-14)

A client workspace (organization) holds many properties. A Creative Lab **project is the property**: files, voices,
videos and AI results already carry `projectId`, so there is no new collection and no data migration. Existing
projects appear as properties as they are. Backup taken before the work: `D:\backups\creative_lab_2026-12-14`.

**Backend** (`src/modules/creativelab/properties.ts`, routes under `/api/v1/admin/creative-lab`)
- `GET /projects?status=active|archived|all` (default `active`; a project with no status counts as active).
- `POST /projects/:id/archive` and `/restore`. Archive is reversible and deletes nothing. It is refused with 409
  `PROPERTY_BUSY` while a file is being analysed, a voice is being made or a video is rendering.
- An archived property can be read, restored or hard-deleted (existing route), but every other write is refused with
  409 `PROJECT_ARCHIVED` (checked in `tenantGuard.ts`, so uploads, voices, reels and results are all covered).
- `PUT /projects/:id/details`: name (required) plus developer, locality, city, type, configurations, highlights and
  amenities. No AI request. Values are kept in `briefOverrides` and win over later AI re-reading of the text.
- `GET/PUT /preferences/last-property`: last property per user per client (`creativelabpreferences`, unique on user +
  organization). Returns `null` if the property was archived or is not visible to the user.
- Isolation is unchanged: the client comes from the user's membership, never the body. Another client's property id
  answers 404 on every route, including the new ones.

**AI scoping.** Each file is analysed with only its own property's facts and its own picture (one request per file);
`tests/creativelab_properties.test.ts` records the real request and checks that property A never contains B's picture
or text. Veo is not used in Creative Lab. A video started on a property keeps that `projectId` whatever is selected later.

**Frontend** (`PropertySwitcher.tsx`, `PropertyDetailsForm.tsx`, `AdminCreativeLabPage.tsx`)
- Header dropdown (both Video Studio and Lab tools) with file counts, "Show archived", Archive, and a Restore banner.
- The page opens the last-used property (server side), else the newest. Switching clears the selected file; the
  query key includes the property id, so the old property's data is not shown, and the Studio dims while loading.
- Upload progress is tagged with its property, so a switch mid-upload does not show it under the wrong one.
- "Property details" card in Lab tools edits the fields above.

**Not done / limits.** No new hard delete. Upload storage paths stay `creative-lab/<orgId>/<kind>/<uuid>` (no
per-property folder). Two old projects with no client stay visible to platform admins only.

## Clip library, Phase 1: original videos and analysis (Step 5, 2026-12-14)

Branch `feature/creative-lab-clips` (both repos). This phase only stores originals, checks them for free, and shows what
the AI found. Cutting clips, the clip grid and the timeline composer come in later phases.

**Collections** (lab database, `clips/model.ts`): `creativelabsources` (one original: file, ffprobe details, free checks,
AI moments, the raw AI answer, warnings) and `creativelabjobs` (type `ingest` or `analyse`, status, percent, stage, attempts,
step log including each AI call). Both carry `organizationId` and `projectId`. Nothing existing changed.

**Flow**
1. `POST /projects/:id/sources` announces a file (type, size and the 1 GB / 20 minute limits are checked first), then
   `PUT .../sources/:sourceId/parts/:n` sends 8 MB parts (a part can be sent again; `GET .../upload-status` lists what arrived),
   then `POST .../complete`.
2. Job `ingest` joins the parts, writes the original ONCE to `creative-lab/<orgId>/sources/<uuid>.<ext>` (sha256 kept),
   reads resolution, fps, codec, duration and orientation with ffprobe, and runs the free checks (`clips/prepass.ts`):
   hard shot cuts (ffmpeg scene filter) and, per second, sharpness, brightness and camera jerk. Stretches that are blurry,
   shaky or dark are listed. Same file twice in one property gives a warning.
3. `GET .../analyse/estimate` shows requests (1), model, seconds sent (max 10 minutes), tokens and today's usage.
   `POST .../analyse` with `{approve:true}` is the approval; without it the API answers 400 `APPROVAL_REQUIRED` and
   nothing is sent. Job `analyse` makes a small 640 px, 5 fps copy WITHOUT sound, sends only that to Gemini (one request,
   inline), and stores the answer as it came back (`GET .../raw-ai`).
4. `clips/analysis.ts` checks the answer: times inside the video, start before end, categories from the fixed list,
   scores 0 to 1, boundaries within 0.6 s moved onto a detected cut, moments over 15 s cut to 15 s, moments under 2 s,
   mostly weak footage, or the same view as a better moment are marked `dropped` with the reason. Dropped moments stay
   visible, so nothing is hidden. Thumbnails come from the original.
5. `POST .../retry`: a failed upload processing is retried for free from the parts on the server. A failed analysis keeps
   earlier results and needs approval again.

**Jobs** (`clips/jobs.ts`): the database is the queue; one job at a time in this server process; on start-up
(`resumeJobs`, `src/index.ts`) running jobs go back to the queue, up to 3 attempts, then FAILED with a message. A restart in
the middle of an analysis therefore repeats that job, and the user is not charged twice because the usage counter is only
bumped by an actual Gemini call. The UI polls every 2 s while something is running.

**Guarantees:** the original is never rewritten after it is READY (a test compares its sha256 before and after analysis); all
routes sit behind the same tenant guard (another client, or another property's id in the URL, answers 404); an archived
property takes no uploads; a property with a running clip job cannot be archived.

**Settings:** `SOURCE_VIDEO_MAX_MB` (default 1024) and `SOURCE_VIDEO_MAX_MINUTES` (default 20), documented in `.env.example`.
No new dependency (ffmpeg and ffprobe are already required).

**Limits:** only the first 10 minutes are measured and analysed. Gemini's timestamps are approximate, which is why
boundaries snap to cuts. The token numbers are an estimate from Google's published video rate; the price is not shown
because it depends on the account's current Gemini rates.

## Clip library, Phase 2: cutting clips and the library (Step 5, 2026-12-14)

No AI and no cost in this phase. Cutting only reads the original.

**Collection** `creativelabclips` (`clips/model.ts`): organization, property, source video, name, start / end / duration (seconds in the
original), description, category, tags, quality, usefulness, file (`creative-lab/<orgId>/clips/<uuid>.mp4`), size, resolution, fps,
orientation, audio, thumbnail, status `QUEUED | PROCESSING | READY | FAILED`, error, `archived`, `trimmed`. Clips live apart from
originals (different folder and collection); one clip can be used in many videos later.

**Cutting** (`clips/extract.ts`, job type `extract`, free so it resumes on its own after a restart)
- `POST .../sources/:sourceId/extract` makes a clip for every KEPT moment that has none yet (a moment that overlaps an existing clip
  by more than half is skipped, archived and failed clips included, so nothing is made twice), then cuts them one by one.
- The cut is frame accurate: ffmpeg seeks before the input and encodes again with libx264 CRF 16, never stream copy (which can only
  start on a keyframe). Size, frame rate and shape stay those of the original (only an odd size is rounded to even). Sound is kept.
  After the cut the file is measured: if its length is off by more than about a quarter second it counts as failed.
- Thumbnail: the sharpest well-lit, steady second inside the clip (from the free per-second checks), not the first frame.
- One clip failing does not stop the others: it is marked FAILED with the reason, the rest are saved, the job is DONE. Only if none
  could be cut does the job fail. `POST .../extract/retry` cuts only the failed ones. Every clip is a line in the job log.
- Near-duplicate removal happens inside one original (overlapping moments, in `analysis.ts`); it does not yet compare different originals.

**Library API** (`clips/routes.ts`): `GET /projects/:id/clips?status=active|archived|all&category&tag&sourceId&q` (also returns the tags and
categories in use), `GET` / `PATCH` (name, tags, category) a clip, `PUT .../clips/:clipId/trim {start,end}` (1 to 30 s, inside the video;
cuts again, and the file it replaces is deleted only after the new one is ready), `POST .../archive` and `.../restore`, and
`POST /projects/:id/clips/bulk {ids, action: archive|restore|addTags|setCategory}`. A bulk call with any id that is not in the property
changes nothing and answers 404. The storage path is not sent to the browser. Isolation is the same tenant guard as before, plus a check
that the clip belongs to the property in the URL.

**Screen** (`ClipLibrary.tsx`, `ClipGrid.tsx`): Clip Library tab has two parts, Clips and Original videos. The grid has filters (category, tag,
original video, name), a hover preview, click to open a player with details, rename / tags / category, trim start and end with "Cut
again", archive / restore, a multi-select bar (archive, restore, add tags, set category), and a status on every card while it is waiting or
cutting. Archived properties are read-only.

**Not done in this phase:** the timeline composer and rendering (Phase 3), 16:9 and smart crop (Phase 4). A clip's file name is not
the clip name (it is a random id), so renaming never moves files.

## Clip library, Phase 3: timeline composer and 9:16 render (Step 5, 2026-12-14)

**Collection** `creativelabtimelines` (`clips/timeline.ts`): organization, property, name, aspect (`9:16` only for now), origin
(`manual | auto | ai`), `items` (the edit list), transition (`fade | cut`), music (optional), notes, status
`DRAFT | QUEUED | RENDERING | DONE | FAILED`, progress, stage, error, step log, output (file, size, length, size in pixels).

**Edit list (JSON):** `items: [{clipId, inSec, outSec, caption?}]`. `inSec`/`outSec` are seconds inside the clip (missing = the whole clip).
`GET .../timelines/:id/edit-list` returns it as plain JSON. Checks on every save and again just before a render: all clips belong to this
property, are cut (READY) and not archived; the part used lies inside the clip and is at least 1 s; 1 to 30 clips; the video is 3 to 90 s
(fades overlap clips by 0.4 s). A clip archived after saving makes the render stop with a clear message instead of using it.

**Storyboard**
- *Free:* `POST .../timelines/auto {targetSeconds}` picks the best clip per category in story order (aerial, exterior, living room,
  interior, kitchen, bedroom, bathroom, balcony / view, amenities, location, construction, other), then the next best until the target is
  near. A clip is never used twice and clips of one video are not put back to back when another fits. No AI.
- *AI (paid, approval first):* `GET .../timelines/ai/estimate` gives tokens, dollars (at most) and today's usage; `POST .../timelines/ai` needs
  `approve:true` or answers 400 `APPROVAL_REQUIRED` without calling Gemini. Text only, 1 request: the clip list (id, category, length, scores,
  description). No video, no property facts, only this property's clips. The answer is checked: invented ids are dropped, an id used twice
  is used once, seconds are kept inside the clip. If nothing usable is left (or the request fails) the free arrangement is saved instead and
  the notes say so. The daily Gemini limit is honoured. Never run automatically, never on restart.

**Render** (`POST .../timelines/:id/render`, free, ffmpeg on this server, one at a time per property): every clip is scaled to fill and
centre-cropped to 1080×1920, 30 fps, joined with soft fades (or straight cuts), optional music mixed with the existing reel audio graph (levelled, fade in/out). Clip sound is not used. Output
is checked (length within 0.5 s, size) before it is saved under `creative-lab/<org>/timelines/`. Clips are only read. A render
interrupted by a restart is marked FAILED with "press Make video again" at startup (it costs nothing to run again). A property cannot be
archived while a render is running.

**Routes:** list / create / get / put / archive / restore timelines, `auto`, `ai/estimate`, `ai`, `render`, `edit-list`. Same tenant guard
as the clips; a timeline of another property or client answers 404.

**Screen:** Clip Library → "Make a video": arrange automatically (free), arrange with AI (estimate box with dollars, Approve), start by hand;
an editor with each clip's picture, from / to seconds, move up / down, remove, add a clip, soft fade or cut, total length, Save, "Make video
(free)", a progress state, the finished 9:16 player and download, and the JSON edit list.

**Not in this phase (Phase 4):** 16:9, smart crop (landscape clips are centre-cropped for now, so the sides of a wide shot are lost),
captions, branding / end card, music picker in the screen (the API already accepts a music file), voice-over.

## Clip library, Phase 4: 16:9, smart crop, captions, closing card, music (Step 5, 2026-12-14)

All free (ffmpeg and sharp on this server). No new AI call: the only paid call in the composer is still the approved text storyboard.

- **Shape:** each timeline is `9:16` (1080×1920) or `16:9` (1920×1080); chosen when arranging or in the editor. Changing it makes the video a draft again.
- **Framing per clip** (`clips/framing.ts`): `smart` (default), `center`, `fit`.
  - *Smart crop:* for a clip wider than the frame, 5 frames of the part used are measured and the crop window is placed where the most detail
    (edges) is, with a small pull to the middle so a flat wall does not make it jump to a side. No AI. A clip as tall as the frame is only trimmed top and bottom.
  - *Fit:* the whole picture is shown over a blurred, slightly darkened copy of itself. Use it for a portrait clip in a wide video, or a wide shot you do not want to lose the sides of.
  - Not face or object tracking: it follows detail, not meaning. Per-clip override is always there.
- **Captions:** optional text per clip, burned in with the bundled Noto Sans through libass. They sit above the bottom UI zone (400 px at 1080×1920, 64 px side margins; 16:9 keeps 110 px / 160 px) and never on the closing card. A switch turns all captions off.
- **Closing card** (on by default, 3.5 s): dark card with the property name, "By <developer>", contact and "RERA: …", plus the client's logo when there is one, and the line "Real property footage" and the music credit. Only what the property's own details contain is drawn: a missing contact or RERA is simply left out, nothing is made up. Text uses the bundled Playfair Display / Noto Sans so it looks the same on every machine; long names shrink to stay inside the side margins.
- **Music:** pick a licensed track from the existing music library, set volume; it is levelled, faded in and out and mixed with the existing reel audio graph. A file that is not a library music file is refused. Clip sound is still not used. The credit the licence asks for is printed on the closing card.
- **API additions:** `aspect`, `endCard`, `captions`, `framing` and `caption` per item are accepted by create / put / auto / ai and returned by `edit-list`.
- **Tests:** framing and caption maths, smart-focus on clips with detail left or right, closing card only with given details, 16:9 render with portrait and wide clips, caption drawn in the right place and off when switched off, music render with sound, plus the earlier timeline tests.

**Not done:** voice-over for the composer, face/object-aware crop, per-clip speed or colour, drag-and-drop timeline, near-duplicate removal across different original videos.

## Gemini limits, retries and error messages (2026-12-14)

- `GEMINI_DAILY_LIMIT` (default 20) is now a hard stop: at the limit nothing is sent and the user is told why. Before, it only wrote a warning.
- Every attempt that reaches Google is counted, retries included.
- A busy service (503) is tried once more. A per-minute rate limit is not retried. After Google reports its daily quota is used up, that model gets no requests for 30 minutes (kept in memory; a restart clears it).
- Errors now say what happened: busy, rate limit, daily limit, no network, unreadable answer, a problem on Google's side, or Google's own reason.

## Backup AI services, local photo checks and retry queue (2026-12-14)

**Switch:** `AI_FALLBACK_ENABLED=false` by default. Off: photo analysis uses Gemini only, as before.

**Order:** Gemini, then Groq (`qwen/qwen3.8-27b`), then OpenRouter (`google/gemma-4-31b-it:free`). A service without a key is skipped. Used for photo knowledge cards only; video analysis, the clean-up plan, storyboards, captions, voice and image generation stay on Gemini.

**Moves on when** the service is busy (503), rate limited (429), out of requests, too slow (90 s), has a server or network fault, or answers in the wrong shape. It does **not** move on when Gemini refuses the photo itself (safety block, bad input).

**Limits:** `GROQ_DAILY_LIMIT` (200) and `OPENROUTER_DAILY_LIMIT` (45) are hard stops, counted in `AiProviderUsage`. A backup gets one retry for a passing fault, none for 429. After 3 failures a service is left alone for 2 minutes; after a daily-limit or key error, 30 minutes.

**Free tiers checked 2026-12-14** (they change; check again before relying on them): Groq 30 requests/min, 1,000/day, 8,000 tokens/min, 200,000 tokens/day for the Qwen model, so only a few photos per minute. OpenRouter free models 20/min and 50/day without bought credit, failed calls included.

**Privacy.** Switching on sends a smaller copy of the photo (no camera metadata) and the property notes, with phone numbers and email addresses removed, to the service used. Groq states it does not keep inference data by default, may log up to 30 days for reliability and abuse checks, and offers Zero Data Retention in its Data Controls. OpenRouter requests are sent with `data_collection: deny`, so hosts that may train on data are not used; this may leave a free model with no host, which shows as "model not available". Get the client's agreement before switching on, and enable Zero Data Retention in Groq.

**Retry queue:** with the switch on, a photo that fails for a passing reason is tried again after 2, 10 and 60 minutes, then stays Failed. Archived properties wait. The file and its data are never removed.

**Local checks (free, OpenCV):** at upload each photo gets blur, too dark, too bright, small size and look-alike (difference hash, same property only) notes. They warn only; nothing is rejected, and similar photos are still analysed. An identical file is still answered from the earlier result without an AI request.

**Admin:** `GET /api/v1/admin/creative-lab/ai-providers` and the "AI services" line on the Creative Lab page show state, model, requests today, limit and last problem. No keys.

**New package:** `@techstark/opencv-js` (WebAssembly, loaded on first use).
