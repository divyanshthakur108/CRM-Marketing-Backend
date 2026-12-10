# Creative Lab: handover (start here)

**Status: 2026-12-03.** Branch `feature/creative-lab-poc-lakshay` in both repos (`CRM-Marketing-Backend`, `CRM-Marketing-Frontend`).
This file is the single entry point: what Creative Lab is, how to run it, what is built, how each part works, which AI is used where, the rules, and the plan. Deeper detail lives in the linked docs.

| Read next | For |
|---|---|
| [`CREATIVE_LAB_POC.md`](CREATIVE_LAB_POC.md) | Full history of the POC, architecture diagrams, manual steps and prompts, API automation plan |
| [`REFERENCE_REELS.md`](REFERENCE_REELS.md) | 5 reference reels (the finished look we want), shot by shot, caption animations, style guide |
| [`IDEA_LIBRARY.md`](IDEA_LIBRARY.md) | Reel / post ideas |
| [`../poc/creative-lab/README.md`](../poc/creative-lab/README.md) | The hand-run POC scripts that built the first reels |

---

## 1. What Creative Lab is

RealCRM makes real-estate marketing content (reels and posts) from what a builder uploads. Target: **4–5 reels + 6–7 posts per project per month, as cheaply as possible, facts only from the builder.**

Creative Lab is the **admin-only test page** where we build and prove each step before it goes into the product:
`http://localhost:5173/admin/creative-lab` (platform admin only). Test data is in its own database (`realcrm_creative_lab`), never mixed with real projects.

Pipeline we are building, step by step:

```
Builder input ──► 1. Understand ──► 2. Clean up ──► 3. Brand & location ──► 4. Make shots ──► 5. Edit reel ──► Review ──► Publish
 (facts + files)   (knowledge        (fix every      (logo, nearby         (AI image →       (captions, voice,
                    cards, Gemini)    file first)     places, map card)     AI video)         grade, logo, map)
     ✅ built         ✅ built (A)      ✅ built            ⏳ partly (POC)    ⏳ POC scripts      ⏳ later
```

---

## 2. New developer setup

Things **not in git** that every machine needs. The page shows a **Setup checklist** (top of the left column, `GET /admin/creative-lab/setup`): it turns amber and prints the fix when something is missing.

| # | What | How | If missing |
|---|---|---|---|
| 1 | Repos | Clone both repos side by side in one `realestate/` folder; checkout `feature/creative-lab-poc-lakshay` | — |
| 2 | Backend `.env` | Copy `.env.example`. Ask the team for the shared values: `MONGODB_URI` (shared Atlas cluster), `CLOUDINARY_*`, `GEMINI_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`. **Never commit `.env`; never paste keys in chats** | With a local DB / no Cloudinary you won't see the team's projects, files or results |
| 3 | ffmpeg (full build) | macOS: `brew install ffmpeg-full`, set `FFMPEG_PATH=/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg` | Stabilise / deflicker / captions fail |
| 4 | Real-ESRGAN (AI upscaler) | `cd CRM-Marketing-Backend && npm run setup:realesrgan` → official release v0.2.5.0 (~50 MB) into `realestate/tools/realesrgan/` (outside git). Elsewhere: set `REALESRGAN_PATH`. Needs a Vulkan GPU (Apple Silicon OK) | Clean-up still runs but only enlarges (not sharper) |
| 5 | Run backend | `PORT=5050 npm run dev` (port 5000 is macOS AirPlay) | — |
| 6 | Run frontend | `API_PROXY_TARGET=http://127.0.0.1:5050 npm run dev` | **403 at login** = frontend is talking to AirPlay on 5000 |
| 7 | Sign in | Platform admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD` (`npm run seed:admin`) | Others get "Platform administrator privileges required" |

**Where the work lives:** code in the repos; every file (uploads, cleaned files, logos, map cards, finished reels) in **Cloudinary**; all records in the **shared MongoDB** (`realcrm_creative_lab`). So whatever one developer makes on the page, everyone sees. Hand-made POC outputs stay on the original developer's machine in `realestate/poc-output/` (not in git); the good ones were published to the page.

---

## 3. What is built (on the page)

Page: `CRM-Marketing-Frontend/src/pages/AdminCreativeLabPage.tsx`. Backend module: `CRM-Marketing-Backend/src/modules/creativelab/`.

| Part | Where on the page | Status |
|---|---|---|
| Test project + typed info → **facts (brief)** | 1. Project | ✅ |
| Upload photos / videos → **knowledge card** per file (what's in it, shots, quality, best uses) | 2. Upload, 3. What the AI understood | ✅ |
| **Clean-up** per file: before / after, approve | File detail → "Clean-up (step 1)" | ✅ safe fixes (A). AI tidy (B): see the next two rows and section 4.2 |
| **Attach AI-tidied photo** (made by hand on the Gemini website) | File detail → "Clean-up (step 1)", photos only | ✅ (2026-12-03) |
| **AI photo cleaning through the paid API** | "Clean up" / "Clean all files" | Built, **off by default**, not yet run against the real API |
| **Brand & location**: logo upload, nearby places, **map card** (flat / 3D) | Left column card | ✅ |
| **Generated results**: finished reels shared with the team | 4. Generated results | ✅ (4 POC reels published) |
| **Clean all files** + before / after list with Approve / Reject | Top of "3. What the AI understood" | ✅ (2026-12-03) |
| **Setup checklist** | Top of left column | ✅ |
| **Photos as shots** (Video Lab, up to 15 shots, photo length/motion) | `/admin/video-lab` → Shots | ✅ (2026-12-09) |
| **Narration** (Video Lab, typed script, paid voice with approval) | `/admin/video-lab` → Narration | ✅ (2026-12-09) |
| **Background image** (Video Lab) | `/admin/video-lab` → Background image | ✅ (2026-12-09) |
| **Background music**: library, volume, start point (Video Lab) | `/admin/video-lab` → Background music | ✅ (2026-12-09), library empty until licensed tracks are added |
| **Multilingual voiceover** (Hindi / English / Punjabi, Sarvam) for the AI Studio presenter walkthrough | API only (no page yet) | ✅ backend (2026-12-09) |

Backend files:

| File | What |
|---|---|
| `model.ts` | `CreativeLabProject` (brief, brand, places, mapCards), `CreativeLabAsset` (knowledge, fixPlan, cleaned), `CreativeLabResult` |
| `knowledge.ts` | All Gemini prompts + the pure functions that clean Gemini's answers (brief, image/video knowledge, fix plan, places, map card prompts) |
| `service.ts` | Upload + analysis queue, clean-up queue, brand/places/map cards, results |
| `cleanup.ts` | Clean-up engine: tilt measurement, ffmpeg filter chains, Real-ESRGAN, setup check |
| `mapCardRender.ts` | Draws map-card text, pins, labels and logo on an AI background (exact text) |
| `routes.ts` | All endpoints (below) |
| `src/scripts/publishCreativeLabResults.ts` | `npm run creative-lab:publish`: puts finished reels from `poc/creative-lab/results.json` on the page |
| `scripts/setup-realesrgan.sh` | `npm run setup:realesrgan` |

Tests: `tests/creativelab_knowledge.test.ts`, `tests/creativelab_cleanup.test.ts` (`npx vitest run tests/creativelab_*`). Full suite on 2026-12-03: 468 of 469 passed; the one failure is older (showcase_poster, long project name wraps to 3 lines). Tests and the E2E server import `src/utils/testIsolation.ts` first: it blanks outside-service keys from `.env`, uses test-only database and login values, and refuses network connections that leave the machine (only the MongoMemoryServer download host is allowed). So `npm test` can no longer spend paid API credits (before this, it called the real Fal.ai API when FAL_KEY was set).

---

## 4. How each part works

### 4.1 Understanding uploads (knowledge cards)
Upload → file stored in Cloudinary → queued (one at a time) → **Gemini** looks at the photo, or the video (with scene cuts and audio) → JSON knowledge card: space, elements, finishes, quality issues, shots with best start/end, keep/skip, best idea uses. Same file again = card reused, no AI request. Facts come only from what is visible or typed.

### 4.2 Clean-up (step 1): make every file usable before anything uses it
Button **"Clean up"** on a file → queued → result shown **before / after** with the list of fixes → **Approve** (later steps use the cleaned file) or **Reject** (original is used). An **Orientation** selector overrides the AI.

Order of work for each file:

| # | Step | How | AI? |
|---|---|---|---|
| 1 | **AI check** (fix plan) | Gemini looks at the photo / 3 video frames: orientation (upside down / sideways), tilt, leaning vertical lines, exposure, colour cast, noise, blur, temporary clutter. Stored as `fixPlan` (1 request, reused) | Gemini (reads only) |
| 2 | Trim | Video cut to the "keep" shots from the knowledge card | No |
| 3 | **Stabilise** | 2-pass vidstab, strong smoothing → gimbal-like (only if "shaky") | No |
| 4 | **Deflicker** | Removes auto-exposure brightness pumping (videos) | No |
| 5 | Turn upright | Flip / quarter turn (found a WhatsApp clip filmed upside down) | No |
| 6 | **Straighten** | Tilt **measured from wall / door edges** (Sobel edges, ±12°, accurate to ~0.5°); only applied when confident, never guessed | No |
| 7 | Vertical lines | Perspective fix when the camera pointed up / down | No |
| 8 | Light & colour | Exposure, contrast, saturation, colour cast | No |
| 9 | **AI upscale** | **Real-ESRGAN**: photos ×4 (`realesrgan-x4plus`, ~1 min), videos ×2 every frame (`realesr-animevideov3`, ~0.5 s/frame → ~7 min for 18 s). Restores detail, removes WhatsApp blocks / grain. Does not add or remove objects | AI (detail only) |
| 10 | Final | Resize to long side 1920, light sharpen, original sound kept | No |

**Clean all files** (`POST /projects/:id/clean-all`) queues every analysed file that has no cleaned version or failed last time. Files that are ready, approved or rejected are never overwritten. The page asks for confirmation with the number of Gemini requests first, and each result still needs its own approval. Queued files have their time stamp refreshed every minute, so a long queue is not mistaken for work lost in a restart.

**Attach AI-tidied photo (free, by hand).** `POST /assets/:assetId/cleaned/upload` takes a photo edited on the Gemini website and makes it the file's cleaned version: photos only, refused if the shape differs from the original, original sign lettering put back where possible, labelled AI-ENHANCED, status "check" until approved. An approved version must be undone before it can be replaced. The original is never overwritten. Test: `tests/creativelab_ai_clean.test.ts`.

**Website AI tidy, batch 1 (2026-12-03).** Tried on villa frames and 1 photo on the Gemini website (free tier), with one redo each for v1, v2 and v4. **Result: originals kept.** v1 erased dark plaster patches and two wall points; v2 added panelling inside a window and left clutter; v4 guessed the railing behind a removed ladder and added slab marks; v3 was kept as original by decision; the extra photo (p5) shows a different property and is excluded from reel G. Nothing from this batch was approved or attached. Lesson: compare every AI edit closely; when the property changes, keep the original.

**AI photo cleaning (paid, off by default).** With `CREATIVE_LAB_AI_CLEAN=true`, photos are cleaned by the Gemini image model at 2K (`creativelab/aiClean.ts`): clutter, wires, people and parked two-wheelers removed, light/colour/sky improved, the property unchanged. Original sign pixels are pasted back after aligning. About $0.101 per photo, recorded per returned picture, stopped at `CREATIVE_LAB_AI_BUDGET_USD` (5). "Clean all files" shows the estimate (`GET /projects/:id/clean-all/estimate`) and also redoes unapproved basic photo results. AI failure marks the file failed (no silent basic result). Videos keep the basic clean-up. Results are labelled AI-ENHANCED and need approval. Not yet run against the real API.

If Gemini is busy or out of free requests, clean-up still runs (measured straightening + all non-AI fixes) and says "Clean again later". Results on 3 samples: 464×832 shaky upside-down clip → upright, steady, flicker-free, 1070×1920, crisp; photos clearly sharper with the same building.

### 4.3 Brand & location (map card)
- **Logo / icon** upload (PNG/JPG/WebP; SVG refused for security).
- **Nearby places** (up to 8): name + time (min/hr) and/or distance (km/m) + optional direction (N…NW, north up). **Only what is typed is ever shown.**
- **Map card** (9:16), style **Flat** or **3D**, 4 looks each; Regenerate = next look:
  - **Generate (free)** — default: **Cloudflare Workers AI (FLUX.1 schnell)** draws only the background scene (no text). Our code (`mapCardRender.ts`) draws the pin, project name, labels with time/distance chips, lines, north arrow, "Not to scale" and the logo. **Text is always exact.**
  - **Gemini (paid)**: Gemini draws everything (looks more integrated, may misspell). Needs Gemini billing.
  - **Show prompt / Upload image I made**: make it on the Gemini website by hand and attach it.
  - Every card starts **Needs check**; approve after ticking "names and numbers are correct".

### 4.4 Generated results (finished reels)
Finished reels are uploaded to Cloudinary and listed on the project page for everyone. Add one: edit `poc/creative-lab/results.json`, run `npm run creative-lab:publish` (safe to re-run). Each has a verdict (Good to use / Check first / Don't use) and an **"AI used"** note.

### 4.6 Multilingual voiceover (Hindi / English / Punjabi)
Code: `src/modules/ai/languages.ts` (shared language type), `voiceProvider.ts` (which voice), `sarvamTts.ts` (Sarvam client), `voiceoverService.ts` (entry point). Used today by the **AI Studio presenter walkthrough** (`POST /ai/projects/:id/presenter-video`). Video Lab narration is a later step.

- **One language type:** `'hi' | 'en' | 'pa' | 'hinglish'`. The API still accepts the old names (`Hindi`, `English`, `Hinglish`) and now `Punjabi` and the short codes; stored documents keep the long names (`Creative.language` now also allows `Punjabi`).
- **Script:** the presenter script is written by Gemini in the chosen language and script (Devanagari for Hindi, Gurmukhi for Punjabi).
- **Voice provider, chosen once per voiceover (never per sentence, so a reel never changes voice):**

| Setting | Result |
|---|---|
| `TTS_PROVIDER=sarvam` + `SARVAM_API_KEY` | Sarvam for every language |
| Punjabi + `SARVAM_API_KEY` (any `TTS_PROVIDER`) | Sarvam (ElevenLabs' fixed voice and the Google voice don't speak Punjabi well) |
| `TTS_PROVIDER=elevenlabs`, fully configured | ElevenLabs, one fixed voice (unchanged) |
| otherwise | Google generic voice (unchanged) |

- **Sarvam:** plain HTTP `POST https://api.sarvam.ai/text-to-speech` (no package), model `SARVAM_TTS_MODEL` (default `bulbul:v3`), speaker `SARVAM_TTS_SPEAKER` (default `shubh`, same for all languages), `target_language_code` `hi-IN` / `en-IN` / `pa-IN`. Long text is split on sentence ends (2400 characters per request) and joined into one MP3.
- **Cost gate:** Sarvam is paid. A new request stops with `409 VOICE_COST_APPROVAL_REQUIRED` and an estimate (`characters`, `estimatedInr`) until the caller sends `voiceCostApproved: true`. The estimate uses `SARVAM_TTS_PRICE_PER_10K_INR` (₹ per 10,000 characters; `bulbul:v3` = 30 (default), `bulbul:v4-flash` = 20; change it together with `SARVAM_TTS_MODEL`).
- **Script reuse on approval:** the 409 answer also carries `scriptText`, the `script` and a `scriptDraftId`. The approved resend sends `voiceCostApproved: true` + `scriptDraftId`; the backend then reuses that exact script with **no second Gemini call** (`presenterVoice.ts`, `scriptDrafts.ts`). The script stays on the server (the browser only holds the id), is kept 20 minutes in memory, and is only valid for the same organization, project, unit and language. An expired id gives `410 SCRIPT_DRAFT_EXPIRED` (start again); it never silently writes a new script.
- **Punjabi without `SARVAM_API_KEY`:** `422 VOICE_LANGUAGE_UNAVAILABLE` ("Punjabi voice needs Sarvam; add SARVAM_API_KEY"), checked before any paid request. It never falls back to Google or English.
- **Cache:** `storage/cache/voiceover/<sha256 of model|speaker|language|text>.mp3`. The same text again costs nothing and needs no approval.
- Tests: `tests/voiceover_languages.test.ts`, `tests/voiceover_sarvam_flow.test.ts` (no real API calls).

### 4.5 The POC reels (made by hand, before the page could do it)
Built with scripts in `poc/creative-lab/` + AI shots made on websites (Gemini/Veo, Kling, Hailuo) through the Claude in Chrome extension. Best so far: **Reel F** (AI Punjabi presenter "Sardar ji" intro + real villa footage + lux captions + Punjabi voice). Details: `CREATIVE_LAB_POC.md` sections 3–8.

---

## 5. Which AI / tool is used where

| Job | Tool | Cost / limit |
|---|---|---|
| Knowledge cards, briefs, clean-up check | **Gemini** text model (`GEMINI_TEXT_MODEL`) | Free tier ≈ 20 requests/day per model |
| Map card background (free) | **Cloudflare Workers AI**, `@cf/black-forest-labs/flux-1-schnell` | Free daily allowance (resets 05:30 IST) |
| Map card full image | **Gemini image** (`GEMINI_IMAGE_MODEL`, "Nano Banana") | Paid only (free tier = 0) |
| Upscale / detail restore | **Real-ESRGAN** (local, open source) | Free, uses the Mac GPU |
| Stabilise, deflicker, straighten, colour, encode | **ffmpeg** (full build) | Free |
| Voice (POC) | **Sarvam** TTS `bulbul:v3` (Hindi / Punjabi) | Paid key |
| AI video shots (POC) | **Veo** on the Gemini website (also tried Kling, Hailuo) | Website free limits (~4–5 Veo clips/day) |
| AI image edits (POC) | **Nano Banana** on the Gemini website | Website free limits |

---

## 6. Rules we keep (important)

1. **Facts only from the builder** (typed info / files). Never invent prices, sizes, distances, places, amenities.
2. **Honest visuals.** Clean-up may fix light, colour, sharpness, tilt, shake, and later remove *temporary* clutter. It must **not** paint walls, finish construction, or **add plants / greenery / objects** that aren't there — buyers visit the site. Anything AI-changed gets an **"AI-enhanced"** tag; AI presenters / AI shots are labelled in the reel.
3. **Human approval** before anything is used: cleaned files, map cards and AI shots all start as "check".
4. **Secrets:** keys only in `.env` (git-ignored). Keys pasted in chats must be rotated.
5. Test data stays in `realcrm_creative_lab`.

---

## 7. The plan (in order)

| # | Step | Status | Notes |
|---|---|---|---|
| 1A | **Clean-up: safe fixes** | ✅ Done | Section 4.2, including the "Clean all files" button (2026-12-03) |
| 1B | **Clean-up: AI tidy** | ✅ Closed 2026-12-03, with limits (originals kept for batch 1; video AI tidy not built; paid API not run) | Gemini image edit on photos / key frames: remove litter, stains, loose wires, debris, dull sky; **same layout, buildings, plants**; "AI-enhanced" tag. Videos: cleaned key frame → short Veo clip. Needs Gemini billing, or done by hand on the website |
| — | Brand & location (logo, places, map card) | ✅ Done | Section 4.3 |
| 2 | **Reference-style finishing → reel G** | ✅ Closed 2026-12-04, with limits | Voiced interiors reel approved (30.5 s, Gemini TTS Puck), plus a dark-and-gold sample; hand-built, not published. Carried forward: fact screens, map card, logo / end card, music, publishing next to reel F, use of approved cleaned files |
| 3 | One voice for Sardar ji, in 3–4 settings | ⏳ In progress | Standard voice chosen: Gemini TTS Puck; config, 4 setting scripts and one test take made (2026-12-04). Pending: listening approval, presenter clips in 4 settings, Punjabi lip sync |
| 4 | Image first, then video, for AI shots | ⏳ | Approve the AI image (cheap) before animating it (Veo / Kling) |
| 5 | 3 formats end to end | ⏳ | Presenter walkthrough (like ref R5), project update (R2) or milestone teaser (R3), cinematic real-footage tour |
| 6 | Free testing round | ⏳ | Record tool, cost, time, retries, "building unchanged?" per shot |
| — | **Multilingual voiceover** (Hindi / English / Punjabi) | ✅ Done (backend) | Section 4.6 |
| — | **Auth: parallel refresh** (page reloaded twice in dev logged you out) | ✅ Fixed | Backend `432323c`: 30 s grace after a normal rotation (gets its own new session), reuse after it still revokes all. Frontend `c079aef`: one shared in-flight refresh |
| — | **Music library** (add/edit/remove licensed tracks, credit line for CC BY) | ✅ Done | `VIDEO_LAB.md` "Music library". Library starts empty by design: add your own licensed tracks |
| — | **Product tour** (one short tour, driver.js, Help replay) | ✅ Done | `src/tours/` in the frontend; engine ported from `feat/ui-redesign`. Role filtering in `steps.ts`/`roles.ts`; add steps in `definitions/workspaceTour.ts`; `data-tour` attributes mark targets |
| — | **Photos as main shots** (mixed photo/video timeline, motion, blur-fill) | ✅ Done | `VIDEO_LAB.md` "Photos as main shots". Next: product tour |
| — | **Video Lab narration** (typed script → Sarvam, cost-gated) | ✅ Done | `VIDEO_LAB.md` "Narration" |
| — | **Background image** (end card + non-9:16 clips) | ✅ Done | `VIDEO_LAB.md` "Background image" |
| — | **Background music** (library, volume, start point) | ✅ Done | `VIDEO_LAB.md` "Background music". Next: background image, then Video Lab narration, then product tour |
| 7 | Buy tools, build the API flow | ⏳ | `POST /projects/:id/reels` → jobs → draft reel for review; measure cost per reel |

Open problems: Gemini free limits (20/day; image = 0), two different voices in reel F, reel E's end card wrongly says "all actual footage" (kept off the page), POC reels are hand-built (no API yet).

---

## 8. API (all under `/api/v1/admin/creative-lab`, platform admin)

| Method | Path | What |
|---|---|---|
| GET | `/usage` | Gemini requests today |
| GET | `/setup` | Setup checklist for this machine |
| GET | `/ideas` | Idea tags |
| GET / POST | `/projects` | List / create test project (info → brief) |
| GET / PUT / DELETE | `/projects/:id` | Project with assets + results / update info / delete |
| POST | `/projects/:id/assets` | Upload a file (queued analysis) |
| POST | `/assets/:assetId/reanalyze` | Analyze again |
| DELETE | `/assets/:assetId` | Remove file record |
| POST | `/projects/:id/clean-all` | Start clean-up for every file that still needs it |
| POST | `/assets/:assetId/clean` | Start clean-up `{ replan?, orientation? }` |
| POST | `/assets/:assetId/cleaned/status` | `{ status: APPROVED \| REJECTED \| READY }` |
| POST | `/assets/:assetId/cleaned/upload` | Attach a photo tidied by hand (field `file`), waits for approval |
| PUT / DELETE | `/projects/:id/logo` | Upload / remove logo |
| PUT | `/projects/:id/places` | Save nearby places |
| GET | `/projects/:id/map-card/prompt?style=` | Prompt for the website route |
| POST | `/projects/:id/map-cards` | Generate `{ style: flat \| 3d, engine: free \| gemini }` |
| POST | `/projects/:id/map-cards/upload` | Attach a map card made elsewhere |
| POST | `/projects/:id/map-cards/:cardId/status` | `{ status: NEEDS_CHECK \| APPROVED \| REJECTED }` |
| POST | `/projects/:id/results` | Upload a finished reel |
| DELETE | `/results/:resultId` | Remove a result from the page |

---

## 9. How we have been working

- The admin signs in to every website and approves results; Claude Code builds features, runs scripts, and drives Chrome (Claude in Chrome extension) for website-only AI steps, with the user signed in.
- Nothing is committed or pushed without the developer asking.
- When something new is built: update this file (sections 3, 4, 7) and `CREATIVE_LAB_POC.md` section 10.
