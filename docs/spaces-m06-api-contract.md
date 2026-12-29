# Spaces M0.6 — export, purge, Workforce purge, tenon redirects (API contract v2)

**v2 (2026-12-29, after Cipher FIX FIRST review SP-M06-SEC-01..09):**
- **Export is POST-only** (SEC-04): `POST /api/workspaces/:id/export` with
  `Content-Type: application/json`, body `{}`, same-origin, and `x-csrf-token`.
  `GET`/`HEAD` return `405 { "error": "Method not allowed", "code": "method_not_allowed" }`
  and write no export record or audit row. The UI must not render a GET export link.
- **Purge idempotency is server-owned** (SEC-01): a fresh purge ignores any client `purge_id` and
  returns the generated `purge_id` in the 200 response (or `details.purge_id` on `purge_incomplete`).
  A retry must send that exact `purge_id`; a different one returns `409 purge_in_progress`.
- **Purge verifies services are empty** (SEC-02): if either service reports `remaining > 0`, the
  workspace stays `purging` and the response is `409 { "code": "purge_incomplete",
  "details": { "remaining": { "workforce": N, "tenon": N }, "retryable": true } }`.
- **Re-auth is single-use atomically** (SEC-03); a second concurrent purge gets
  `403 reauth_required`.
- **Keys page frozen** (SEC-05): `GET/HEAD /w/:slug/settings/keys` redirects `303` to
  `${SPACES_URL}/w/<slug>/settings/keys`; `POST` (create or revoke) returns `409` with `Location`
  and writes nothing in tenon.

Status: v1 written 2026-12-28; v2 written 2026-12-29 after the Cipher FIX FIRST review, and synced
into this repo on 2026-12-29 to match the shipped implementation (main @ e2e78b1).
Source: `people/plans/spaces-m0-delivery-plan.md` §M0.6, `pm/initiatives/spaces/2026-12-27-spaces-outline.md` §4/§5/§9,
`security/reviews/spaces-m0-threat-model.md` F4/F9/F10/F11/F12/F13,
`qa/reports/spaces-m0-test-plan.md` M0.6.

This is the build contract for the Spaces settings danger zone. Field names and error codes below are
authoritative for the UI; if a later implementation detail differs, this file is updated first.

## 0. Common rules

- `:id` is the workspace id or slug; resolved server-side to the canonical workspace.
- All `/api/workspaces/*` routes use the Spaces session cookie `__Host-spaces_session`. Mutations
  require `x-csrf-token` (from `GET /api/session`) and a same-origin `Origin`/`Sec-Fetch-Site`.
- Role rules: export is **owner or admin**; purge is **owner only**. A non-member (stranger) gets
  `404 not_found`; a member/admin below the required role gets `403 forbidden`. Legacy
  `manager`/`viewer` read as `member` and never qualify.
- Errors are JSON: `{ "error": "<message>", "code": "<code>", "details"?: ... }`.
- A workspace that is being purged (`purging_at` set) rejects every other mutation with
  `409 workspace_purging` (code `workspace_purging`). Reads remain available until the registry row
  is deleted.
- Archived workspaces keep the M0.4 rule: reads work, every normal mutation returns
  `409 workspace_archived`. Purge is the exception (see §2).

## 1. `POST /api/workspaces/:id/export`

Owner or admin. Member `403 forbidden`; stranger `404 not_found`; no session `401 unauthorized`.

### Request

```
POST /api/workspaces/:id/export
Cookie: __Host-spaces_session=<session>
Content-Type: application/json
x-csrf-token: <csrf from GET /api/session>
Origin: <same origin>

{}
```

`GET`/`HEAD` are rejected with `405` and write no export record or audit row. Missing/invalid
CSRF or cross-origin `POST` is `403`; non-JSON content type is `415`.

Rate limited per user (`export:user:<uid>`, 10 per minute; over limit `429 rate_limited` with
`Retry-After`). Never cached. No workspace data is mutated; the server writes an export record and
one `workspace.export` audit row.

### Response 200

Headers:

```
Content-Type: application/json; charset=utf-8
Cache-Control: no-store
Pragma: no-cache
X-Content-Type-Options: nosniff
Content-Disposition: attachment; filename="spaces-export-<slug>.json"
```

Body:

```json
{
  "export_id": "exp_...",
  "exported_at": "2026-12-30T12:00:00.000Z",
  "version": "0.1.0-m0",
  "workspace": { "id": "ws_...", "name": "Acme", "slug": "acme", "role": "owner" },
  "content_hash": "<sha256 hex of the canonical JSON of the bundle without export_id/exported_at/content_hash>",
  "tasks": {
    "exported_at": "...",
    "version": "...",
    "workspace": { "id": "ws_...", "name": "Acme", "slug": "acme" },
    "goals": [],
    "goal_events": [],
    "tasks": [],
    "action_items": [],
    "task_events": [],
    "heartbeats": []
  },
  "workforce": {
    "format": "tenon.workforce.export",
    "format_version": 1,
    "exported_at": "...",
    "workspace": { "id": "ws_...", "name": "Acme", "slug": "acme" },
    "org": { },
    "teams": [],
    "positions": [],
    "employees": [],
    "reporting_edges": [],
    "contracts": [],
    "employee_events": [],
    "sync_changes": []
  },
  "service_manifest": {
    "generated_at": "...",
    "services": [
      { "service": "tasks", "name": "Tasks", "used": true, "status": "used", "counts": { }, "link_url": "..." }
    ]
  },
  "context4": {
    "exported": false,
    "pointers": [
      { "source": "goal", "id": "goal_1", "context_ref": "login/ctx_1" },
      { "source": "employee", "id": "emp_1", "context_ref": "login/ctx_2" }
    ]
  },
  "counts": {
    "tasks": { "goals": 0, "tasks": 0, "action_items": 0, "task_events": 0, "goal_events": 0, "heartbeats": 0 },
    "workforce": { "employees": 0, "teams": 0, "positions": 0, "reporting_edges": 0, "contracts": 0, "employee_events": 0, "sync_changes": 0 },
    "context4_pointers": 0
  }
}
```

Rules:

- `tasks` is the tenon.page workspace export (`GET` service export, same rows as tenon's existing
  `handleExport`). `workforce` is the Workforce `exportData` payload. If either service is
  unreachable the request fails `502 tenon_unavailable` / `502 workforce_unavailable` and no export
  record is written.
- `service_manifest.services` is the same card list as `GET /api/workspaces/:id/services`.
- Context4 pointers are **listed, never exported**: only `context_ref` strings from goals in `tasks`
  and employees in `workforce`. No context pack content, no Context4 calls.
- No API keys, session ids, tokens, secrets, invite emails or member emails are in the bundle.
- A successful export writes a server-side record `{export_id, workspace_id, actor_user_id, actor,
  created_at, content_hash, counts}` (valid 24h) and audit `workspace.export` with
  `{export_id, content_hash, counts}`. `export_id` is returned to the caller; purge checks the
  record, not a client checkbox.

## 2. `DELETE /api/workspaces/:id?confirm=<slug>`

Owner only. Admin/member `403 forbidden`; stranger `404 not_found`; no session `401 unauthorized`.
CSRF required.

### Inputs

| Where | Field | Required | Meaning |
| --- | --- | --- | --- |
| query | `confirm` | yes* | Typed workspace slug. |
| body | `confirm_slug` (alias `confirm`) | yes* | Typed workspace slug (trimmed, lowercased, exact). |
| body | `delete_now` | no (default `false`) | Explicit boolean allowing purge of a **non-archived** workspace. |
| body | `purge_id` | no | Retry idempotency key. Only accepted when it matches the in-progress `workspace.purge_id`; a fresh purge always generates one server-side. |
| query/body | `delete_now` | no | `1`/`true` accepted as the explicit boolean. |

\* Either the query `confirm` or the body `confirm_slug` must be present and match
`workspace.slug` (normalized). Missing → `400 confirm_slug_required`; wrong → `400 slug_mismatch`.
`workspace_id`/`workspace_slug` in the body that differ from the path → `400 workspace_mismatch`.

`DELETE` with a JSON body requires `Content-Type: application/json`.

### Guards, in order (all before any deletion)

1. Session, CSRF, same-origin, shared write rate limit.
2. Resolve workspace; caller membership. Non-member `404`; non-owner `403`.
3. If a purge is already in progress (`workspace.purging_at` set): resume it (see retry) — the
   remaining guards below are skipped because they were checked when the purge started. Only the
   owner may resume. If the resuming owner differs from the owner who started the purge, a fresh
   single-use re-auth is required (`403 reauth_required`).
4. Typed slug check → `400 confirm_slug_required` / `400 slug_mismatch`.
5. **Re-auth (F4):** the caller's session must have `reauth_at` within the last 5 minutes, recorded
   server-side by a fresh Google login (`max_age=0`) bound to this session+user, and not already
   consumed by a purge. Missing/old/consumed → `403 reauth_required`.
6. **Export record (F9):** a server-side export record for this workspace+actor exists and is less
   than 24h old (written by `POST /export`). Missing/expired → `409 export_required`.
7. **Delete-now policy:** if the workspace is not archived and `delete_now` is not explicitly
   `true` → `409 workspace_not_archived`. An archived workspace may be purged without `delete_now`.
8. If the workspace is archived, purge is allowed (it is the terminal step of the archive flow).
   Other mutations on an archived workspace still return `409 workspace_archived`.

The purge consumes the re-auth window (single use). A retry of an in-progress purge is allowed
without a second re-auth; a new purge attempt after the workspace is gone returns `404 not_found`.

### Execution order (F10)

1. Build counts from the export bundle / service usage. Write the top-level tombstone
   `workspace_audit/{wid}` **before** deleting anything, with `action: "workspace.delete"`,
   `status: "purging"`, `purge_id`, actor, workspace id/slug/name, counts, `started_at`.
2. Mark the workspace `purging_at` / `purging_by` / `purge_id`. Every other mutation now 409s.
3. Call Workforce `POST /api/org/purge` (service token) with `purge_id`; it deletes the org and all
   Workforce tenant data, unpublishes the public org, revokes Workforce keys/tokens, unlists
   (does not delete) shared agents owned by the workspace, and returns counts. Idempotent.
4. Call tenon `POST /api/service/workspaces/:id/purge` (service token) with `purge_id`; it calls
   `deleteWorkspace` with `keepRegistry: true`, deleting tasks/goals/action items/events/heartbeats/
   attachments/api keys, and returns counts. Idempotent.
5. Verify each service reports empty (`remaining: 0` / `already_gone`). If any service call fails:
   keep `purging`, update the tombstone `status: "failed"` with the failed step, return
   `502 workforce_unavailable` / `502 tenon_unavailable` (or the service's error status) and never
   report success. Retry resumes at step 3.
6. In one transaction, delete `members`, `invites`, `invite_locks`, all `slugs` rows for the
   workspace (current and old-slug redirect rows), remove the workspace id from every
   `users.workspace_ids`, delete the workspace's `workspaces/{wid}/audit` rows, then delete the
   registry row `workspaces/{wid}` last.
7. Finalize the tombstone `workspace_audit/{wid}` with `status: "deleted"`, `deleted_at`, final
   counts (tasks, Workforce, shared agents unlisted, slugs deleted, members, invites, keys) and
   `purge_id`. The tombstone is top-level and is not deleted by any step.

### Response 200

```json
{
  "ok": true,
  "purged": true,
  "workspace_id": "ws_...",
  "workspace_slug": "acme",
  "purge_id": "purge_...",
  "purged_at": "2026-12-30T12:00:00.000Z",
  "counts": {
    "tasks": { "goals": 0, "tasks": 0, "action_items": 0, "task_events": 0, "goal_events": 0, "heartbeats": 0, "attachments": 0, "api_keys": 0 },
    "workforce": { "employees": 0, "teams": 0, "positions": 0, "reporting_edges": 0, "contracts": 0, "employee_events": 0, "sync_changes": 0, "usage": 0, "sync_reports": 0, "api_keys": 0 },
    "shared_agents_unlisted": 0,
    "members": 0,
    "invites": 0,
    "invite_locks": 0,
    "slugs": 0,
    "users_updated": 0,
    "audit_rows": 0
  },
  "steps": {
    "workforce": { "ok": true, "already_gone": false, "remaining": 0 },
    "tenon": { "ok": true, "already_gone": false, "remaining": 0 },
    "registry": { "ok": true }
  },
  "audit": { "workspace_id": "ws_...", "status": "deleted" }
}
```

- Partial failure (one service fails): HTTP 502 (or the service's 4xx/5xx), body
  `{ "error": "...", "code": "purge_incomplete", "details": { "purge_id": "...", "workspace_id": "...", "failed_step": "workforce|tenon", "retryable": true, "tombstone_status": "failed" } }`.
  Nothing in the registry is deleted while data remains; a retry with the same `purge_id` resumes.
- Services not empty (remaining data detected after deletion): HTTP 409, body
  `{ "error": "...", "code": "purge_incomplete", "details": { "purge_id": "...", "workspace_id": "...", "retryable": true, "remaining": { "workforce": N, "tenon": N }, "tombstone_status": "incomplete" } }`.
  The workspace stays `purging`; retry with the same `purge_id`.
- Second purge after success: `404 not_found` (registry gone); tombstone remains readable.
- `wf_default` and `main` are refused with `409 protected_workspace` (the default workspace id/slug
  and `ws_main`/`main` are never purgeable through this route).

## 3. Re-auth — `GET /auth/reauth`

Session required; no session → `303 /login`. Starts the Google OIDC flow with `max_age=0` and a
state flag `reauth: true` bound to the current session id hash. On callback the server verifies the
same user, sets `spaces_sessions.reauth_at = now` (server clock), consumes the single-use state, and
redirects back to the validated Spaces return path (`/` by default; the UI supplies `/w/:slug/settings`). It does not
create a new session or rotate the CSRF token. Old sessions are not retroactively re-authed.

`GET /auth/google/start?reauth=1&redirect_to=...` is an internal alias used by the login page; the
UI should link to `/auth/reauth?redirect_to=/w/<slug>/settings`.

Purge checks `reauth_at`:
- absent or older than 5 minutes → `403 reauth_required`;
- present and fresh → consumed by the purge (single use); a retry of the same in-progress purge is
  allowed.

## 4. Service endpoints (not browser-facing)

### 4.1 Workforce `POST /api/org/purge`

Caller: Spaces only, `svc1` HMAC token (`iss=spaces, aud=workforce, op=purge, workspace_id,
actor_user_id, actor_email, purge_id, iat, exp ≤ 120s`). The actor is re-checked as `owner` of the
workspace from the shared `members` collection. Wrong/missing token → `401 service_auth_failed`.
Non-owner → `403 forbidden`.

Body: `{ "purge_id": "purge_...", "dry_run": false }`. `Idempotency-Key` header accepted; if it
differs from the body `purge_id` → `400 idempotency_conflict`.

Response 200:

```json
{
  "ok": true,
  "workspace_id": "ws_...",
  "purge_id": "purge_...",
  "already_gone": false,
  "remaining": 0,
  "deleted": {
    "org": 1, "teams": 0, "positions": 0, "employees": 0, "reporting_edges": 0,
    "contracts": 0, "employee_events": 0, "sync_changes": 0, "usage": 0,
    "sync_reports": 0, "summary": 0, "sync": 0, "move_lock": 0,
    "api_keys": 0, "oauth_tokens": 0, "public_orgs": 0, "webhook_deliveries": 0
  },
  "shared_agents_unlisted": 0,
  "audit": { "id": "aud_..." }
}
```

- Idempotent: a second call with the same `purge_id` returns `already_gone: true`, `remaining: 0`
  and zero counts. A different `purge_id` on an already-empty workspace also returns
  `already_gone: true`.
- Deletes all Workforce tenant data for the workspace: `org`, `teams`, `positions`, `employees`,
  `reporting_edges`, `contracts`, `employee_events`, `sync_changes`, `usage`, `sync_reports`,
  `summary`, `sync`, `move_lock`, `workforce_unique` claims, `workforce_api_keys`, OAuth
  tokens/codes for the workspace, webhooks/deliveries, `public_orgs` row. Shared agents owned by
  the workspace are **unlisted** (`listed: false`, `unlisted_at`, `unlisted_by_purge_id`), never
  deleted; immutable versions and other workspaces' references are untouched.
- Writes an audit row (top-level `workforce_purge_audit/{purge_id}` and/or the workspace audit if
  present) with counts and actor. No PII beyond actor email.
- `dry_run: true` returns the counts that would be deleted, no writes.

### 4.2 tenon `POST /api/service/workspaces/:id/purge`

Caller: Spaces only, `sp2` HMAC token (`iss=spaces, aud=tenon, op=purge, workspace_id,
actor_user_id, actor_email, purge_id, iat, exp ≤ 120s`), signed with `SPACES_SSO_KEY` (the existing
tenon↔Spaces key; no new secret). Wrong/missing token → `401 service_auth_failed`.

Body: `{ "purge_id": "...", "keep_registry": true }`. Calls
`store.deleteWorkspace(workspaceId, { actor, requestId, keepRegistry: true })`, which deletes
tasks, goals, action items, task/goal events, heartbeats, attachments, and tenon API keys, but
**keeps** `workspaces/{wid}`, `members`, `invites`, `invite_locks`, `slugs` and `users.workspace_ids`
for Spaces (the single writer) to remove in step 6.

Response 200: `{ "ok": true, "workspace_id": "...", "purge_id": "...", "already_gone": false, "remaining": 0, "deleted": { ...counts... }, "audit_event_id": "..." }`.
Idempotent: missing workspace returns `already_gone: true` with zero counts.

### 4.3 tenon `GET /api/service/workspaces/:id/export`

Caller: Spaces only, `sp2` token with `op=export`. Returns the same payload as tenon's existing
workspace export (`exported_at`, `version`, `workspace`, `goals`, `goal_events`, `tasks`,
`action_items`, `task_events`, `heartbeats`). No API keys/sessions/members.

### 4.4 Workforce `GET /api/org/export`

Caller: Spaces only, `svc1` token with `op=export`, `workspace_id`, actor. Returns Workforce
`exportData` (format, format_version, exported_at, workspace, org, teams, positions, employees,
reporting_edges, contracts, employee_events, sync_changes). Actor must be owner/admin.

## 5. tenon.page redirects and signup

With `TENON_SPACES_MEMBERS=on` (existing M0.3 cutover flag):

- `GET/HEAD /w/:slug/settings` → `303` to `${SPACES_URL}/w/<slug>/settings`.
- `POST /w/:slug/settings` → `409` with `Location: ${SPACES_URL}/w/<slug>/settings`; no rename is
  written in tenon.
- `GET/HEAD /w/:slug/settings/members` → `303` to `${SPACES_URL}/w/<slug>/members` (existing).
- `GET/HEAD /w/:slug/invites` → `303` to `${SPACES_URL}/w/<slug>/members` (existing).
- `POST` to the members/invites paths → `409`, no write (existing).
- Google signup with zero memberships → `303` to `${SPACES_URL}/new` (no personal workspace is
  created in tenon). Root `/` with zero memberships → `303` to `${SPACES_URL}/new`. `/signup`
  when signed in with zero memberships → `303` to `${SPACES_URL}/new`. Invite claim still runs
  first; a user who claims an invite lands in that workspace.
- `GET/HEAD /w/:slug/settings/keys` → `303` to `${SPACES_URL}/w/<slug>/settings/keys`;
  `POST` to `/w/:slug/settings/keys` or `/w/:slug/settings/keys/:id/revoke` → `409` with
  `Location: ${SPACES_URL}/w/<slug>/settings/keys`; no key is created/revoked in tenon.
