# AI photo cleaning in the Creative Lab button (approved 2026-12-03)

**Why:** the ffmpeg clean-up is not professional enough. The user approved the quality of a Gemini website test on 3 photos.

**Approaches:** (1) AI edit replaces the basic fixes for photos: **chosen**, matches the test. (2) Basic fixes then AI: processes twice, softer. (3) Paste AI pixels only where objects were removed: loses sky and colour, seams.

**Design**
- Flag `CREATIVE_LAB_AI_CLEAN` (off by default). Off: nothing changes.
- Photos: Gemini image model at 2K with the approved rules plus the file's clutter list (permanent barriers, gates and signs filtered out). Videos keep the basic clean-up.
- Fixed signs: located with one text request, original pixels pasted back if the surroundings still line up; otherwise the file is noted for checking.
- Output with changed framing is rejected. AI failure marks the file FAILED; no silent basic fallback.
- Spend: $0.101 per photo recorded per returned image; cap `CREATIVE_LAB_AI_BUDGET_USD` (5). The page shows count and estimate before starting.
- "Clean all" with AI also redoes unapproved basic photo results. Approved and earlier AI results are left alone.
- Results carry `method: 'ai'`, shown as AI-ENHANCED; each needs approval; originals kept.
