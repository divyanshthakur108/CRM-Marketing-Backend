# Marketing Manager: implementation plan

Status: steps 1 to 4 are done and tested (`tests/invite_security.test.ts`, `tests/manager_permissions.test.ts`,
frontend `e2e/team_permissions.spec.ts`). Built differently from the text below: two permissions, `social:connect` and
`social:publish`, held by owner and platform admin; a manager can never approve their own Reel; history is stored in
`reel.people`. Step 5 is not built. Step 6 is done for the Facebook actions only.

Open: Video Studio has no screen for managers (it is in the platform-admin Creative Lab); managers can still launch
ad campaigns and, under the existing approval rules, approve creative that is not a Reel.

## What already exists (reuse, do not duplicate)

| Need | Existing piece |
|---|---|
| Role `marketing_manager` and its permissions | `src/config/permissions.ts` |
| Invite, list, change role, switch off, revoke invite | `POST /auth/invite`, `src/modules/team/`, Team page |
| Organization isolation | `middleware/resolveTenant.ts`, `creativelab/tenantGuard.ts` |
| Submit vs approve | permissions `plans:update` (submit) and `approvals:decide` (approve); `APPROVAL_REQUIRE_SEPARATE_APPROVER` |
| Activity log | `models/AuditLog.ts` |

## Problems to fix first

1. **Fixed (step 1): account takeover through invitations.** It was: `POST /auth/accept-invite` signs in an *existing* account with
   only the invite token, and the inviter receives that token. Reproduced on test data: an owner of client B got a
   session as client A's platform admin, with no password. `POST /auth/invitations/:token/accept` also sets a new
   password for an existing account.
   Fix: an existing account must prove its own password (or be signed in as that email) before the membership is
   added; neither endpoint may change an existing, active account's password.
2. **A manager can change Facebook credentials.** Connect, select Page and disconnect (`modules/meta/routes.ts`) only
   need `campaigns:create`. Require `org:manage` (owner and platform admin). Status stays readable.
3. **Approval can be skipped.** `POST /meta/reels` publishes directly with `campaigns:create` and a confirm box.
   Decided by the owner: only the owner publishes directly; managers submit content for approval and the
   scheduler publishes it.

## Roles

| Action | Owner | Manager | Creator (submitter) | Client approver |
|---|---|---|---|---|
| Invite or remove people, change ownership | yes | no | no | no |
| Connect or disconnect Facebook | yes | no | no | no |
| Videos, content, Calendar | yes | yes | content and videos | view |
| Campaigns | yes | yes | no | no |
| Submit for approval | yes | yes | yes | no |
| Approve | yes | yes | no | yes |

Separate submitter and approver already works by role. Add one per-organization setting, "the submitter cannot
approve their own post", which the owner can switch on (today it is one server-wide variable, which stays as an
override).

## Who did what

Already stored: approval `requestedBy`, `decidedBy`; item `approvedBy`; upload record `requestedBy` (empty for
scheduled posts). Missing: who created, who set the time, who published.

Add `createdBy`, `submittedBy`, `scheduledBy` and `publishedBy` to calendar items (optional fields, so old data keeps
working), and write one `AuditLog` entry for each of: created, submitted, approved, rejected, scheduled, published.
For an automatic post, `publishedBy` is "scheduler", with the approver's id beside it. Show the history on the item.

## Steps (one commit each, test first)

1. Fix the invitation takeover (both endpoints).
2. Restrict Facebook connect, select and disconnect to owners.
3. Direct publishing for the owner only.
4. Who-did-what fields and audit entries.
5. Per-organization separate-approver setting.
6. Team page: hide what a role cannot do; show the invite link and explain it works only on this computer.

## Tests (in-memory database, never real data)

Two organizations, one user per role. For each role: every action in the table is allowed or refused as written;
another organization's ids answer "not found"; a manager cannot invite, change roles or touch the Facebook
connection; the submitter cannot approve when the setting is on; each action records the right person; the takeover
attempt above fails.

## Limits

No email is sent: the inviter sees the link, so they could open an account for an email address that has none yet.
Email delivery, so that only the invited person receives the link, is needed before deployment. Invite and password
reset links are also printed in the server log.

The app runs only on localhost, so an invite link opens only on this computer until it is deployed.
