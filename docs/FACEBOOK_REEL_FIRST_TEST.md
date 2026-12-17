# Facebook Reel: first real test (test Page only)

Everything below is done by you, on your machine. No secret is ever written in a file or chat.

## Before you start (must be done first)
1. In Meta for Developers, revoke/regenerate any token or App Secret that was ever pasted into a chat, file or screenshot. Use only fresh ones.
2. Rotate `ENCRYPTION_KEY` (see `docs/ENCRYPTION_KEY_ROTATION.md`). Real mode (`META_ADAPTER=meta`) refuses to run while it is the public default.
3. Make sure you are only using the **Realcrm API** test Page.

## Test A: no database, no app (recommended first)
Uses a fresh Page access token only for this one command. Replace the angle-bracket parts.
```
cd CRM-Marketing-Backend
$env:META_TEST_PAGE_TOKEN="<fresh Page token>"
$env:META_TEST_PAGE_ID="<test Page id>"
$env:META_REEL_ALLOWED_PAGE_IDS="<test Page id>"
npx tsx src/scripts/reelSmokeTest.ts "<path\to\small-test.mp4>" --dry-run      # checks only
npx tsx src/scripts/reelSmokeTest.ts "<path\to\small-test.mp4>" --draft --confirm   # private draft on the Page
```
Then open the Page in Facebook -> Reels -> Drafts and look at it. Only after that, and only if you approve, run again with `--publish --confirm`.
Close the terminal afterwards (the token lived only in that window).

Video rules (Meta): MP4, 9:16, at least 540x960 (1080x1920 best), 24-60 fps, 3-90 seconds, H.264, AAC audio.

## Test B: through the app
Needs `META_ADAPTER=meta`, `META_APP_ID`, `META_APP_SECRET`, `META_REDIRECT_URI`, `META_REEL_PUBLISH_ENABLED=true`, `META_REEL_ALLOWED_PAGE_IDS` in `.env`; connect the Page in the app, then `POST /api/v1/meta/reels` with `{ "sourceKey": "<file in storage>", "caption": "...", "asDraft": true, "confirmPublish": true }` and poll `GET /api/v1/meta/reels/:id`.
Not tested live yet. The connect screen in the frontend must also pass the `state` value back on the callback before this works.
