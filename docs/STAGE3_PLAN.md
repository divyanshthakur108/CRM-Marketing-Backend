# Stage 3 plan: photo feed posts, then scheduled feed posts

Status: APPROVED by the project owner (with the answers below). Branch `feature/meta-ads-phase1`.
Everything is behind off-by-default flags. Reel behaviour (including approvals) must not change.

## Decisions (owner's answers)
1. Single photo now; multi-photo posts later as Stage 3b.
2. JPEG and PNG only.
3. Caption limit of 2,000 characters. This is OUR product limit; Meta's Page Photos reference states no caption limit.
4. Caption notes for every label (below). Plus a small visible corner badge ("AI-enhanced" / "Illustrative") on ILLUSTRATIVE and AI-ENHANCED images,
   drawn on a COPY; the original file is kept and linked. ACTUAL photos and non-AI ENHANCED photos are never changed (caption note only).
5. ENHANCED requires a linked original image.
6. The Reel scheduler (`reelScheduler.ts`) is NOT refactored.
7. `Project.reraNumber` exists. A RERA-like number in a caption must equal it exactly; if the project has none, any RERA-like number is refused.
8. `META_ORGANIC_DAILY_LIMIT`, default 10.

## Meta facts used (Graph v27.0, Page Photos and Page Feed references)
- `POST /{page-id}/photos`, multipart file (`source`), caption field is `caption` (`message` is deprecated), `published` default true.
- Files: jpeg, bmp, png, gif, tiff; "can not exceed 10MB"; PNG over 1MB may look pixelated (advice only).
- Pixel dimensions and caption length: not stated by Meta, so not enforced from Meta. Our own caption limit is 2,000.
- Response has `id` and `post_id` (the page does not say which is the feed post; we store both and confirm in the live test).
- Token: Page access token with `pages_manage_posts`, `pages_read_engagement`, `pages_show_list`. Sent in the Authorization header, never in the URL.

## Labels (AGENTS.md: ACTUAL / ENHANCED / ILLUSTRATIVE, original always kept)
| Label | Caption note added by the server | Image |
|---|---|---|
| ACTUAL | none | never changed |
| ENHANCED, not AI | "Image enhanced." | never changed; original linked |
| ENHANCED, AI | "AI-enhanced image." | corner badge "AI-enhanced" on a COPY; original linked |
| ILLUSTRATIVE | "Illustrative image. Artist's impression." | corner badge "Illustrative" on a COPY; original kept |
A person must pick the label (no default). An image whose library label is ILLUSTRATIVE cannot be posted as ACTUAL.
Only approved media with confirmed rights can be posted. No invented amenities or RERA numbers in captions (RERA rule above; the approver's fact checklist covers amenities).

## Build order
- Step 2 (A and B): photo check, labels, badge copy, RERA caption rule, adapter photo upload (real and mock), local-link refusal, PlanItem.photo, exactly-once publish record, publish-now service behind the organic gate.
- Step 3 (C and D): approvals integration, scheduler (`META_ORGANIC_SCHEDULER_ENABLED`, `META_ORGANIC_MAX_LATE_MINUTES` default 30), routes, deauthorize/deletion stop scheduled posts, UI.
- Steps 4 to 6: real tests A (manual photo), B (scheduled photo), C (cancel and edit; nothing posts). At most 4 real posts; only A and B appear on the Page.
