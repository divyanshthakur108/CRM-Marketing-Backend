# Plan: approved Reels publish automatically from the RealCRM Calendar

Status: PLAN ONLY. Nothing below is built yet. Real automatic publishing stays OFF until the owner approves.
Branch: `feature/facebook-reels` (local). No push, no merge.

## 1. What already exists (reuse, do not rebuild)
| Need | Existing piece | Notes |
|---|---|---|
| Calendar entry | `PlanItem` (+ `CalendarPage`, `usePlans.ts`) | has `scheduledDate`, `scheduledTime`, `scheduledAt`, `timezone`, `channel` (FACEBOOK), `approvalStatus`, `publishStatus` (UNSCHEDULED, SCHEDULED, PUBLISHING, PUBLISHED, FAILED, PAUSED, CANCELLED), `version`, `creativeId` |
| Approval | `Approval` model + `approvals` module + `ApprovalsQueuePage` | already has `PLAN_ITEM` type, role check (org_owner, marketing_manager, client_approver), fact checklist, and it syncs `PlanItem.approvalStatus` |
| Publishing | `reelPublishingService.publishReel` | duplicate lock, UNCERTAIN state, safe retry, secure media ids, reconnect flag, allowlist, flags |
| Per-client Facebook | `MetaConnection` (one per organization), `ReelPublication.organizationId` | tokens encrypted per client |
| Timer | `setInterval(...).unref()` pattern in `index.ts`, atomic `findOneAndUpdate` claims | no new queue system needed |
| Notifications | `notifications` module | use for failures and "needs reconnect" |
| Status colours / UI | `reelStateStyles.ts`, existing calendar cards | extend, do not redraw |

What is missing: (a) nothing publishes a PlanItem at its time (only `publishOrganicPost`, which is image-only and immediate); (b) a PlanItem cannot point at a generated video; (c) approval is not tied to the exact video and caption; (d) no scheduler loop for Reels.

## 2. Findings to fix on the way (existing code)
1. `scheduledAt` is built with `setHours` in the **server's** timezone and ignores `PlanItem.timezone` (Asia/Kolkata). On a server in UTC a "6 pm" post would go out at 11:30 pm IST. Must use the item's timezone. Covered by tests.
2. `updatePlanItem` lets a caller set `approvalStatus` directly. Anyone with edit access could self-approve. Auto-publishing must trust only the `Approval` decision, not that field.
3. `publishOrganicPost` marks the item PUBLISHED without any duplicate lock. Left alone (images, not in scope), but the Reel path must never go through it.

## 3. Design
### 3.1 Data (small additions to `PlanItem`, no new collection)
- `reel.mediaId` (secure id of a generated video, same ids the publish dialog uses), `reel.caption`, `reel.hashtags`, `reel.aiGenerated` (default true)
- `reel.approvedHash`: SHA-256 of mediaId + file hash + caption + hashtags + scheduledAt + page id, saved when an approver approves
- `reel.publicationId` (link to the existing `ReelPublication`), `reel.lastError`, `reel.attempts`
No Facebook data is stored here: Page, token and ids stay in `MetaConnection` / `ReelPublication`, per client.

### 3.2 Flow and statuses shown to the client
| Client sees | Meaning (existing fields) |
|---|---|
| **Pending** | `approvalStatus` is DRAFT / PENDING_APPROVAL / CHANGES_REQUESTED |
| **Scheduled** | APPROVED, `publishStatus` SCHEDULED, `scheduledAt` in the future |
| **Processing** | `publishStatus` PUBLISHING (upload or Facebook processing) |
| **Published** | PUBLISHED, shows the Facebook link |
| **Failed** | FAILED with a plain reason and the button that fixes it (Reconnect, Retry, Reschedule) |
A sixth, "Needs a check" (UNCERTAIN: Facebook did not confirm), is shown inside Failed with its own text; it is never retried by itself.

Steps: choose video, caption, Page, date and time on the calendar card -> "Send for approval" (creates an `Approval` of type PLAN_ITEM with the preview) -> approver approves (hash saved, item becomes SCHEDULED) -> at the time the worker publishes.
Changing the video, caption, Page or time after approval clears the approval and returns the item to Pending. The worker re-checks the hash right before sending, so a stale approval can never publish.

### 3.3 The worker (default OFF: `META_REEL_SCHEDULER_ENABLED=false`)
Every 60 s:
1. Atomically claim due items: `findOneAndUpdate({publishStatus:'SCHEDULED', approvalStatus:'APPROVED', scheduledAt:{$lte:now}}, {publishStatus:'PUBLISHING'})`. Two server copies can never take the same item.
2. Gates, in this order, any failure marks the item FAILED with a reason (never silently skips): global flags (`META_REEL_PUBLISH_ENABLED`, scheduler flag), allowlisted Page, connected and not `reconnectRequired`, approval hash matches, video still exists and belongs to that client, format check passes, per-Page limit of 30 per 24 h not reached.
3. Call the existing `publishReel` (it holds the duplicate lock `org:page:sha256`). Copy the result back to the PlanItem.
4. **Late rule:** if the item is more than 2 hours past its time (server was down), do not post; mark FAILED "missed its time, reschedule". A surprise post hours later is worse than a missed one.
5. **No automatic retries after upload started.** Clear rejections before sending: FAILED, owner retries. Unclear answers: UNCERTAIN, the existing retry asks Facebook first. Expired or revoked token: FAILED, connection flagged, notification sent, other clients are not affected.
6. Pause / Cancel / Reschedule on the calendar cancel a due item before the claim; if already PUBLISHING they are refused with an explanation.

### 3.4 Per-client separation
The worker loads the connection by the item's `organizationId` only. A failure in one client's loop (expired token, bad file) is caught and recorded on that item; the loop continues with the next. Tests use two organizations with different Pages.

### 3.5 Facebook-side scheduling (not used)
Meta supports `video_state=SCHEDULED` (10 min to 29 days ahead), but the docs do not say whether a scheduled Reel can be cancelled by API. Our own timer keeps the approval and pause controls in RealCRM until the last minute. Revisit later.

### 3.6 UI (existing design only)
- Calendar card inspector: "Facebook Reel" section: video picker (the same dialog parts as today), caption, hashtags, Page (read-only per client), date/time (already there), "Send for approval".
- Status chips on cards and the list reuse `reelStateStyles` / existing chip classes. Drag-to-reschedule keeps working and resets approval if needed.
- Approvals queue: PLAN_ITEM approvals for a Reel show the video preview, caption, Page and the exact time, with the existing fact checklist.
- Failed items show the reason and one action button. Never shows a token.

## 4. Mock scheduling tests (written first, no network, fake clock, in-memory DB)
1. Not approved -> never published. Approved then edited (caption/video/time/Page) -> back to Pending, never published.
2. Self-approve through `updatePlanItem` does not make an item publishable.
3. Due item is published once; running the worker twice, or two workers at once, sends one Reel.
4. Not yet due -> untouched. Exactly at the time -> published. Late by under 2 h -> published. Late by over 2 h -> FAILED "missed".
5. Time zone: 18:00 Asia/Kolkata becomes 12:30 UTC whatever the server zone is.
6. Pause / Cancel / Reschedule before due -> not published; during PUBLISHING -> refused.
7. Two clients, two Pages: each publishes only to its own Page; one client's expired token (code 190) fails only that client's items and flags only that connection.
8. Unclear Facebook answer -> UNCERTAIN, worker never re-sends it; manual retry checks Facebook first.
9. Expired token -> FAILED + reconnect needed + notification; after reconnect and "retry", it publishes once.
10. Facebook rate limit (30 per 24 h) -> extra items FAILED with a clear reason, not sent.
11. Flags off or Page not on the allowlist -> FAILED with reason, nothing sent.
12. Video deleted or belongs to another client -> FAILED, nothing sent.

## 5. Order of work (approval between steps)
1. This plan (now). 2. Fix the time-zone issue and add the `reel` fields (tests 5, 1, 2). 3. Worker + flags with the mock Facebook (tests 3-12). 4. Calendar and Approvals UI. 5. One browser pass on fake data. 6. Live readiness: only after the credential blockers below and your explicit go-ahead; first live run = one item, a few minutes ahead, on the Realcrm API Page.

## 6. Blockers before ANY live automation (unchanged, none done)
Default admin password changed; default `ENCRYPTION_KEY` rotated (backup + approval); branch merge approved; App Secret and callback URL set locally; the app login's Page-token hand-over verified live; a decision on the long-lived Page token. Live automation also needs `META_REEL_SCHEDULER_ENABLED=true`, which nothing will set for you.
