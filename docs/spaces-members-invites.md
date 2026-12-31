# Spaces M0.3 — members, invites, roles

Date: 2026-12-27. Owner: Bob. Source: `pm/initiatives/spaces/2026-12-27-spaces-outline.md`
§2/§4 flows 2-3/§5/§7, `people/plans/spaces-m0-delivery-plan.md` M0.3,
`security/reviews/spaces-m0-threat-model.md` F3/F6/F7/F8.

## Endpoints (session + CSRF)

All mutations require `X-CSRF-Token`, a same-origin `Origin`/`Sec-Fetch-Site`, the shared
per-user rate limit and a JSON body where a body is expected. Archived workspaces return
409 `workspace_archived` for mutations; reads stay allowed. A non-member gets 404 (no
existence oracle); a member who is not owner/admin gets 403.

| Method | Path | Owner | Admin | Member | Stranger |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/workspaces/:id/members` | yes | yes | yes | 404 |
| PATCH | `/api/workspaces/:id/members/:uid` | yes | yes* | 403 | 404 |
| DELETE | `/api/workspaces/:id/members/:uid` | yes | yes* | 403 | 404 |
| GET | `/api/workspaces/:id/invites` | yes | yes | 403 | 404 |
| POST | `/api/workspaces/:id/invites` | yes | yes† | 403 | 404 |
| DELETE | `/api/workspaces/:id/invites/:inviteId` | yes | yes | 403 | 404 |

\* Admin cannot modify or remove an owner, and cannot grant the owner role.
† Admin may invite `admin` or `member`; only an owner may invite `owner` (403 otherwise).
`POST /api/workspaces/:id/invites` takes `{email, role}` with role in
`owner|admin|member` (default `member`). Emails are trimmed and lowercased; no Gmail
dot/plus or domain folding. A pending invite for the same email returns 409
`invite_exists`; expired pending invites are marked expired and replaced. Invites expire
after 14 days. `GET invites` returns only pending, unexpired invites.

`PATCH /api/workspaces/:id/members/:uid` takes `{role}` and returns
`{member, changed}`. `DELETE` returns `{removed, user_id, sessions_revoked}`. Removing a
member clears the workspace from `users/{uid}.workspace_ids` and revokes that user's
Spaces sessions (membership is also re-read on every request, so removal takes effect
immediately). `DELETE /invites/:inviteId` sets `revoked_at`/`status=revoked` and deletes
the lock only if it points at that invite; already-revoked is idempotent.

Body `workspace_id` / `workspace_slug` values that differ from the path are 400
`workspace_mismatch`. An invite or member id from another workspace is 404 and the other
workspace is untouched.

## Roles and legacy docs (Cipher F8)

Workspace roles are `owner | admin | member`. Existing shared `members` docs with
`manager`/`viewer` are not rewritten: they read as `member` (read-only in Spaces, never
admin). A missing or unknown role grants no access (404 on every workspace route). The
members list exposes `role` (normalized), `raw_role` and `legacy_role` so the UI can show
the truth. Workforce keeps its own write role set (`owner/admin/manager`); `viewer` stays
read-only there.

## Last-owner guard and transactions (Cipher F7)

`PATCH`/`DELETE` re-read the actor's and target's memberships inside the store
transaction (SQLite `BEGIN IMMEDIATE`; Firestore `runTransaction`), count owners with a
query in the same transaction, and reject with 409 `last_owner` when demoting/removing
the last owner. Two concurrent owner demotions therefore leave exactly one owner. The
owner count and role checks run in `lib/spaces-core.mjs`
(`assertRoleChangeAllowed`/`assertMemberRemovalAllowed`) from all three stores.

## Invite claim on login (Cipher F6)

Claim uses the **verified Google email only**; it never reads an email from a request
body. Exact normalized match, no folding. Per invite, inside one transaction: invite must
be pending and unexpired; `invite_locks/{sha256(email)}.invite_id` must equal the invite
id (a stale duplicate lock is 409 `invite_lock_mismatch`); the workspace must not be
archived; then create the member (if absent), add the workspace to
`users/{uid}.workspace_ids`, mark the invite accepted, delete the lock and write the audit
row. Replay/revoked/expired are 409; a mismatched email is 403 and does not consume the
invite. If the user is already a member, the existing role is kept (no role change on
replay) and the invite is still marked accepted.

Claim paths:

1. **tenon.page login callback** (primary for the invite link, which is the generic login
   URL): after Google OIDC verifies `email_verified === true`, tenon signs a short-lived
   single-use `sp1` token (`iss=tenon.page`, `aud=spaces`, `sub/email/name/jti`, <=120s)
   with `SPACES_SSO_KEY` and calls `POST /api/invite-claims` on Spaces. Spaces verifies
   the signature/audience/expiry, consumes the `jti` (replay is 401 `token_replayed`),
   upserts the user from the token claims and claims pending invites. The tenon root
   chooser also calls this for an already-signed-in user. No email is sent.
2. **Spaces login** (`/auth/sso` from tenon.page, or the Google OIDC fallback): after
   `upsertUser` from the verified email, Spaces calls the same internal claim function
   before creating its session. This covers a user who lands on `spaces.tenon.page`
   directly.

`POST /api/invite-claims` is service-authenticated (Bearer `sp1`), rate-limited per IP,
and returns `{user_id, email, claimed: [{workspace_id, invite_id, role,
member_created}]}`. It never accepts a session cookie.

## Audit

Rows go to `workspaces/{wid}/audit` in the same transaction as the mutation:
`invite.create` (email, role, expires_at), `invite.revoke`, `member.add` (role,
invite_id, via: invite), `member.role` (old_role, new_role), `member.remove` (old_role,
sessions_revoked). `invite.claim` is written instead of `member.add` when the claim finds
an existing member (no membership change).

## tenon.page cutover (`TENON_SPACES_MEMBERS`)

`TENON_SPACES_MEMBERS=off` (default) keeps the legacy tenon pages and writes.
`TENON_SPACES_MEMBERS=on`:

- `GET/HEAD /w/:slug/settings/members` → 303 to
  `${SPACES_PUBLIC_URL}/w/:slug/members`.
- `GET/HEAD /w/:slug/invites` → 303 to the same Spaces members page.
- `POST /w/:slug/settings/members/:uid/{role,remove}` and
  `POST /w/:slug/invites[/:id/revoke]` → 409 with `Location` set to the Spaces page and
  **no tenon write** (single writer, Cipher F15).
- `POST /w/:slug/invites` create and the login claim call go to Spaces instead of the
  local store.
- `/w/:slug/settings/keys` stays in tenon, unchanged.

Cutover order: deploy Spaces M0.3 routes → set `TENON_SPACES_MEMBERS=on` on tenon.page →
verify redirects/claim → remove the legacy tenon member/invite code in M0.6. Rollback:
set the flag back to `off` (no data migration; Spaces and tenon read the same shared
docs).

## Invite emails (Resend)

`invite.create` sends the invitee a sign-in link through the Resend HTTP API
(`lib/invite-email.mjs`, no new npm dependencies). Wired on all three create paths:
Spaces JSON `POST /api/workspaces/:id/invites`, Spaces HTML
`POST /w/:slug/members/invites`, and legacy tenon `POST /w/:slug/invites`.

- `RESEND_API_KEY` — Resend API key. Read at call time; when unset the send is skipped
  (`[invite-email] skipped: RESEND_API_KEY not set`), no fetch is attempted and invite
  creation is unchanged. The copy-link fallback stays on every page.
- `RESEND_FROM` — optional From header; default `Tenon <invites@tenon.page>`. Only enable
  sending after the `tenon.page` domain is verified in Resend.
- `RESEND_WEBHOOK_SECRET` — Svix signing secret (`whsec_...`) for
  `POST /api/webhooks/resend`. Unset => 503 (unverified events are never accepted).
- Timeout: 5 s per send (`AbortSignal.timeout`). A send failure never fails the invite.
- Logs: structured `[invite-email] sent/failed/skipped` lines (no API key, no provider
  response body, no recipient email). Audit rows: `invite.email_sent` (outcome `ok`,
  metadata `provider=resend, provider_id, invite_id`) and `invite.email_failed` (outcome
  `error`, metadata `provider=resend, status, code, error, invite_id`).
- Bounce webhook: verify `svix-id` / `svix-timestamp` / `svix-signature` against
  HMAC-SHA256 of `${id}.${timestamp}.${rawBody}` with the base64-decoded secret; >5 min
  skew rejected. `email.bounced` / `email.failed` log `[invite-email] bounce/failed ...`
  and append `invite.email_bounced` / `invite.email_failed` when the event tags carry a
  resolvable `workspace_id` (no recipient email in metadata). Return 200 for verified
  events. Webhook URL to register in Resend: `https://spaces.tenon.page/api/webhooks/resend`.
- Server flag for UI copy: `inviteEmailEnabled` (boolean from `RESEND_API_KEY` presence)
  is exported by `spaces/server.mjs` and passed to `renderMembersPage`; legacy
  `renderInvitesPage` receives it on its `ctx`. `spaces/ui.mjs` and the legacy invites
  page copy are unchanged here (Kit owns that stacked branch).

## Ops prerequisites (for Quinn/Otto)

- Invite emails: set `RESEND_API_KEY` (Secret Manager) and, once `tenon.page` is verified
  in Resend, optionally `RESEND_FROM`; set `RESEND_WEBHOOK_SECRET` and register the
  webhook URL `https://spaces.tenon.page/api/webhooks/resend` for `email.bounced` and
  `email.failed`. Without `RESEND_API_KEY` sending is a no-op.
- No new Spaces env vars for members/invites otherwise; uses `SPACES_SSO_KEY` (already
  shared with tenon.page) and the existing store.
- tenon.page: add `TENON_SPACES_MEMBERS=on` at cutover (`SPACES_PUBLIC_URL` and
  `SPACES_SSO_KEY` already exist from M0.1).
- Firestore: the collection-group index on `invites(email, status)` already exists in
  `firestore.indexes.json`; no new index. No schema migration: SQLite creates
  `workspace_invites`/`invite_locks` with `CREATE TABLE IF NOT EXISTS`; Firestore
  subcollections need none.
- No deploy in this task; no live writes.

## UI wiring

The Spaces API is complete. `spaces/ui.mjs` currently has no members/invites renderer, so
the Spaces pages `/w/:slug/members` (and the copy/move pages) are not wired yet; that is
Kit's M0.3 renderer. The tenon redirect target is the agreed `/w/:slug/members`, so it
will resolve once Kit lands the page. Until then the redirect points at a 404 on Spaces.
No UI file was edited here.

## Tests

- `tests/spaces-members.test.mjs` — role matrix (owner/admin/member/stranger, legacy
  manager/viewer, unknown role), invite create/list/duplicate/revoke/expiry/lock,
  claim on SSO login and `POST /api/invite-claims`, replay/mismatch, last-owner guard and
  concurrent race, admin vs owner powers, cross-workspace 404, body/path mismatch, CSRF,
  Origin, archived 409, audit rows.
- `tests/spaces-members-firestore.test.mjs` — same invariants on the Firestore adapter
  with the in-memory fake (transactions, lock check, workspace_ids, session revocation).
- `tests/spaces-members-redirect.test.mjs` — tenon flag on: 303 redirects, frozen writes
  (409, no mutation), `/settings/keys` still 200, login claim calls Spaces with a valid
  `sp1` token.
