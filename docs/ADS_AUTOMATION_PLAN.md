# Plan: automatic Facebook ad DRAFTS from published Reels (human approval always required)

Status: PLAN ONLY. Written 22 Dec 2026. No code, Meta setting, permission, connection or ad was changed. Every step below needs the owner's "go" before it starts. Nothing is committed or pushed.
Checked against code in `backend/src` (branch `feature/meta-ads-phase1`). Findings marked "verified" were read in code on 22 Dec; "not verified" needs a live run.

## 1. Final decisions (from the owner, 22 Dec 2026)
| # | Decision | Status in code today |
|---|---|---|
| D1 | Ad approval: Owner and Platform Admin only | **Already true.** `ads:authorize` is held only by `org_owner` and `platform_admin` (`config/permissions.ts`); approve, reject, resume need it (`campaignRoutes.ts:25-27`); activation checks it in the controller (`campaignController.ts:64`) |
| D2 | Marketing Managers create and prepare, but cannot approve or launch | **Already true.** Managers have `campaigns:publish` (prepare, edit, submit, pause) but not `ads:authorize` (verified). `POST /campaigns/deploy` cannot skip the owner (`campaignController.ts:34`) |
| D3 | Each client uses their own Business Manager and ad account | Partly: one ad account per organization in the database (`MetaAdsConnection`, unique per organization and per account). The allowlist is one global `.env` list (`META_ADS_ALLOWED_ACCOUNT_IDS`) |
| D4 | Clients pay for their own advertising | Nothing in RealCRM bills for ad spend (verified: no such code). Payment lives in the client's own ad account |
| D5 | Daily and monthly limits at client and platform level | Partial: per-campaign daily cap (`META_ADS_MAX_DAILY_BUDGET`, default 5000) and a monthly check per project (`assertWithinBudget`, `adCampaignService.ts:89-121`). **No** client-level or platform-level daily/monthly limit |
| D6 | Version 1 uses the Reel MP4 to create ad drafts | Not built. Ads need an APPROVED `Creative` whose `renderedAssetUrl` is an mp4/png/jpg (`adCampaignService.ts:57-64,136-160`); the video loader accepts own-organization files up to 200 MB (`adMedia.ts`) |
| D7 | AI never approves or launches without authorized human approval | Verified: no AI or automatic path calls `approve`. The only automatic start (`adScheduler.ts`) runs for campaigns a named human approved with "automatic start" ticked, and re-checks that person's permission. **Gap:** `activate()` and `approve()` do not check the role themselves (only the route/controller and scheduler do) |
| D8 | Emergency Stop All Ads | Not built. Per-campaign `pause()` exists, confirms with Meta, and is never blocked by switches (`adCampaignService.ts:401`) |
| D9 | Keep all ads paused until explicitly approved | Already true: Meta objects are created PAUSED; activation is a separate human action |

## 2. Requirements (new or hardened)
**R1 Human approval is absolute.** No code path may approve, submit-as-approved, or activate except a request made by a logged-in user with `ads:authorize`, or the existing one-time auto-start of a campaign whose approver ticked it (re-checked). Any new automation creates **DRAFT** campaigns only.
**R2 Service-level authority.** `approve`, `activate`, `resume` and auto-start must require an actor with `ads:authorize` inside the service, not only in routes, so new callers cannot bypass it. Calls carrying an "automation" actor are refused.
**R3 Spending limits (client and platform), each with daily and monthly values**
- *Platform limit:* set only by a Platform Admin, stored in the database (a fallback in `.env` is allowed). Applies to the sum over all clients, per currency.
- *Client limit:* a ceiling per organization, set by the Platform Admin; the owner may set a lower one.
- Both are checked together with the existing per-campaign cap and the monthly project Budget entry, at **approve, activate, resume and auto-start**, counting every ACTIVE or approved-and-scheduled campaign (same counting method as `assertWithinBudget`).
- A limit of 0 or an unset limit means **no ads may start** (fail closed).
- Different currencies are never added together; a client whose currency differs from the platform's is measured against a per-currency platform limit.
- Pausing is never blocked by limits.
**R4 Stop All Ads.** (a) *Client level:* owner, platform admin and (decision needed) marketing manager can stop all of one organization's ads. (b) *Platform level:* platform admin only, all organizations. Each pauses every ACTIVE campaign through the existing `pause()` (Meta must confirm), reports which ones Meta did not confirm ("may still be spending, pause in Ads Manager"), writes an audit record, and engages a **kill switch** (stored in the database): while engaged, approve-creation, activate, resume and auto-start refuse with a clear message. Releasing the platform switch needs a Platform Admin; releasing a client switch needs owner or platform admin. It works regardless of the `META_ADS_*` switches.
**R5 Reel MP4 ad drafts (version 1).** A published Reel can produce a DRAFT campaign that uses the same MP4 as the ad video. The ad copy (headline, text, destination link or lead form, budget, dates, cities) is entered or confirmed by a person before the draft can be submitted. A draft records its source (Reel, calendar item, content fingerprint). If the Reel file or caption changes, the draft needs review again.
**R6 Compliance carried over.** HOUSING special category, location-only targeting 25–80 km, `advantage_audience` set explicitly, RERA and fact checks, and the labels ACTUAL / ENHANCED / ILLUSTRATIVE per `AGENTS.md`. The ad draft must not be submittable if the Reel's own approval is stale or withdrawn.
**R7 Per-client Business Manager and ad account.** The platform admin approves each client's ad account in the database (replacing the global `.env` allowlist), after an onboarding checklist: their Business Manager and Page, ad account active with a payment method and a Meta-side spending limit, Page and ad account in the same Business, and acceptance of Meta's terms. The client pays Meta directly; RealCRM holds no payment details.
**R8 Notifications** to approvers when a draft needs approval, and to owner and platform admin on activation, Meta refusal, limit reached, and Stop All Ads.
**R9 Audit trail** for every prepare, submit, approve, reject, activate, pause, stop-all, limit change and kill-switch release (who, when, what).
**R10 Feature flags (all default off):** existing `META_ADS_ENABLED`, `_WRITES_ENABLED`, `_ACTIVATION_ENABLED`, `_SCHEDULER_ENABLED`; new `META_ADS_REEL_DRAFTS_ENABLED` for automatic draft creation. Flags are turned on in order and only with the owner's explicit "go".
**R11 Tests first, mock mode only.** In-memory database, no network. Each step ends with tests, lint, build and a diff summary, then waits for "go".

## 3. Data changes (small, additive)
| Where | Change |
|---|---|
| `Campaign` | add `source` ({type: 'REEL', reelPublicationId, planItemId, contentHash}), `createdBySystem` (boolean), `autoDraft` (boolean) |
| `Creative` | allow a video creative created from a Reel (`type`/`format` already support video; add `source` pointer); starts DRAFT, never auto-APPROVED unless the source Reel approval is valid and a human decision is on record (see question Q6) |
| New `AdSpendLimit` | scope (`PLATFORM` or `ORGANIZATION`), organizationId, currency, dailyLimit, monthlyLimit, updatedBy, updatedAt |
| New `AdsKillSwitch` | scope, organizationId?, engaged, engagedBy, engagedAt, reason, releasedBy, releasedAt |
| `MetaAdsConnection` | add `approvedByPlatformAdmin` (bool), `approvedBy`, `approvedAt`, `checklist` snapshot (replaces the global allowlist when on) |
| `PlanItem` | add `promoteAfterPublish` ({enabled, dailyBudget?, startDate?, endDate?, cities?}) |

## 4. Implementation steps (each = one local commit after "go"; no push)
| Step | What | Files (expected) | Size | Flag / risk |
|---|---|---|---|---|
| S0 | **Done with this document.** Confirm decisions and answer the questions in section 6 | this file | S | none |
| S1 | Service-level authority (R1, R2): add an `Actor` with role/permission, refuse non-human actors in `approve`, `activate`, `resume`; keep the scheduler path; tests proving a manager, a viewer and an "automation" actor are refused even when calling the service directly | `adCampaignService.ts`, controller, scheduler, `tests/ads_authority.test.ts` | S | none; behaviour for real users unchanged |
| S2 | Stop All Ads + kill switch (R4, R9): model, service, org and platform endpoints, refusal checks in approve/activate/resume/scheduler, audit, tests (including "Meta did not confirm" reporting and "works with all switches off") | new model + `adStopService.ts`, routes, `tests/ads_stop_all.test.ts` | M | none; only pauses |
| S3 | Spending limits (R3): models, limit service shared with `assertWithinBudget`, admin endpoints, checks at approve/activate/resume/auto-start, fail-closed defaults, tests for day, month, multi-campaign, multi-client, currency, boundaries | `adRules.ts`, `adSpendLimitService.ts`, routes, `tests/ads_limits.test.ts` | M | none; with no limit set, activation is refused (fail closed) |
| S4 | Reel MP4 ad draft, manual button (R5, R6): "Create ad draft" on a published Reel; creates the Creative and a DRAFT Campaign with `source`; copy and link entered by the person; staleness check against the Reel fingerprint | `reelAdDraftService.ts`, `adCampaignService.ts`, `Campaign` model, routes, tests | M | none; DRAFT only |
| S5 | Frontend (approval screen and controls): Stop All Ads button (client and platform), limit settings, "Create ad draft" and "Promote this Reel" choice, source badge on drafts, clear status text | `frontend/src/components/ads/*`, `CalendarPage.tsx`, Connections page | M | none |
| S6 | Automatic draft after publish (R5, R10): when a Reel becomes PUBLISHED and `promoteAfterPublish.enabled`, create the DRAFT and notify approvers. **Never submit, approve or activate.** Behind `META_ADS_REEL_DRAFTS_ENABLED` (off) | `reelScheduler`/`reelPublishingService` hook, tests | S–M | flag off by default |
| S7 | Notifications (R8): approver requested, activated, Meta refused, limit reached, stop-all; in-app first; email/WhatsApp only if you choose | `Notification` use, tests | S–M | none |
| S8 | Per-client ad-account approval (R7): platform admin approves an ad account in the database with a checklist, replacing the global allowlist (allowlist kept as a fallback until you say otherwise) | `MetaAdsConnection`, `adAccountService.ts`, admin UI, tests | M | none |
| S9 | Live gates (**no code; each needs your explicit approval**): confirm Meta dashboard items; `META_ADS_ENABLED=true` only; connect the client's ad account; `META_ADS_WRITES_ENABLED=true`; create **one paused picture ad** at a very small budget; read it back; then one paused video ad from a Reel; verify Stop All Ads against real Meta while paused | you + me | S–M | spends nothing while paused |
| S10 | Only after S9 passes and you say so: first real activation at a tiny budget with an account spending limit; later the auto-start scheduler | you + me | S | **spends money; explicit approval required** |
| S11 | Meta App Review, Business Verification, Advanced access for other clients (documents, screencasts, public HTTPS URLs) | you + me | L (mostly non-code) | long lead time; start early |

Order is S1 to S4 first because they add the safety net (authority, stop, limits) before any automation exists. S6 comes after S5 so a human can already see and approve drafts.

## 4a. Progress log
| Step | Status | Result |
|---|---|---|
| S1 authority in the service | **Built 22 Dec 2026, tested, not committed** | `adAuthority.ts`; approve, reject, resume, activate need a real active person with `ads:authorize`; automation refused; 20 new tests |
| S2 Stop All Ads + kill switch | **Built 22 Dec 2026, tested, not committed** | `AdsKillSwitch` model, `adKillSwitch.ts`, `adStopService.ts`, org routes `/campaigns/stop-all` (+`/release`, `/status`), platform routes `/admin/ads/stop-all` (+`/release`, `/status`); 36 new tests |
| S3 spending limits | **Built 22 Dec 2026, tested, not committed** | `AdSpendLimit` + `AdSpendLock` models, `adSpendLimits.ts`, `adSpendAdminRoutes.ts`; client limits at `/campaigns/spend-limits` (GET any campaign reader, PUT owner or platform admin), platform limits and any client's limits at `/admin/ads/spend-limits`; checked at approve, resume, activate and so the automatic start; 64 new tests |

Decisions fixed during S2 (22 Dec): marketing managers, owners and the platform admin may stop a client; only owner or platform admin may release a client; only the platform admin may stop or release the whole platform; a safety process (automation) may stop but never release; releasing restarts nothing (campaigns stay paused and an owner or platform admin starts each one again); stopping clears the automatic-start flag of every campaign it covers; while stopped, approve, resume, activate, any push to Meta and the start timer refuse with `ADS_STOPPED` (423), and if the stop state cannot be read the answer is `ADS_STOP_STATE_UNKNOWN` (503, fail closed); drafts, edits, pausing and syncing keep working; the stop does not depend on any `META_ADS_*` switch.

Decisions fixed during S3 (22 Dec): limits are in rupees (INR) only for now, and an ad account in another currency is refused rather than guessed at; with no limit saved the decided defaults apply (client 500 a day and 10,000 a month, platform 2,000 and 30,000; changeable through `META_ADS_DEFAULT_*` settings), while a limit that cannot be read or is damaged stops every start (fails closed), which replaces the earlier "no limit set means refused" wording because defaults now always exist; committed money means the daily budget of every approved campaign on each day it is scheduled to run, a campaign that was started and is now paused or finished counts only up to today, and a restarted one counts in full again; approve, resume and activate check and commit inside one short database lease (`AdSpendLock`) so campaigns decided at the same moment take turns; the Platform Admin may raise or lower any limit, an owner may only lower their own client's limits, a client limit cannot be raised above the platform limit, daily cannot exceed monthly; marketing managers and every automatic process cannot change limits at all; a lowered limit never stops a running campaign, it only blocks new approvals, resumes and starts; the platform limits trail is kept on the platform record (no client owns it), client changes and refusals go to the audit log.

## 5. Tests that must exist before any live step
- A manager, viewer, sales agent, an automation actor and a suspended or demoted former approver cannot approve, activate, resume or auto-start (service level).
- Auto-draft creates DRAFT only, never changes `approvalStatus` beyond DRAFT, and creates nothing when the flag is off.
- Stop All pauses every ACTIVE campaign of the organization (and, for the platform switch, of all organizations), reports unconfirmed ones, and blocks new activation until released; works with every `META_ADS_*` switch off.
- Limits: exact boundary, month crossing, several campaigns, two clients, mixed currencies, limit missing or zero (fails closed), pausing never blocked.
- Reel draft: stale or withdrawn Reel approval blocks submit; cross-organization isolation; own-organization file only.
- Existing suites unchanged: `ads_phase1`, `ads_connection`, `ads_real_adapter`, Reel and approval baseline.

## 6. Questions for the owner (answers change the build)
Q1 Marketing manager and **Stop**: may a Marketing Manager press Stop All Ads for their client (pausing is already allowed for preparers today)? Recommended: yes.
Q2 Who may set limits: Platform Admin sets the platform limit and each client's ceiling; the client's owner may only lower it. Agree?
Q3 Limit values: what daily and monthly amounts (in INR) for the platform, and the default per client?
Q4 Is each client's currency INR, or can clients use other currencies?
Q5 Platform limit meaning: since clients pay Meta directly, the platform limit is a safety cap against mistakes. Do you want it, as you said, and should it count only RealCRM-created campaigns?
Q6 Creative approval: should a Creative made from an approved Reel be marked APPROVED automatically (because a person already approved that exact video), or must someone approve the Creative again?
Q7 Who writes the ad copy and destination for a Reel draft: the person who ticks "Promote", or the project's saved defaults (with a person confirming)?
Q8 Should the old global allowlist remain as a fallback during S8, or be removed once the database approval exists?
Q9 What should a client acknowledge before connecting (Meta terms, that they pay Meta directly)? Legal wording must come from you; I will not invent it.
Q10 Order: build S1 to S4 now, or finish the live Reel tests and Stage 3 step 3 first?

## 7. What is explicitly not done
No permission was removed or added in Meta. No ad account connected. No ad created or activated. No money spent. No environment variable changed. No code changed.
