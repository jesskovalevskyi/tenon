# Spaces M0.4 — archive/restore and service-usage registry

Date: 2026-12-28. Owner: Bob. Source: `pm/initiatives/spaces/2026-12-27-spaces-outline.md`
§2/§4 flow 5/§5/§9, `people/plans/spaces-m0-delivery-plan.md` M0.4,
`security/reviews/spaces-m0-threat-model.md` F3/F4/F8.

## Archive and restore

Both routes require a session, CSRF, same-origin `Origin`/`Sec-Fetch-Site`, the shared
per-user rate limit and an owner/admin role. A non-member gets 404 (no existence oracle);
a member gets 403.

| Method | Path | Owner | Admin | Member | Stranger |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/workspaces/:id/archive` | 200 | 200 | 403 | 404 |
| POST | `/api/workspaces/:id/restore` | 200 | 200 | 403 | 404 |

### `POST /api/workspaces/:id/archive`

Body: `{"confirm_slug": "<workspace slug>"}` (aliases accepted: `slug`, `confirm`). The slug is
trimmed, lowercased and compared exactly to `workspace.slug`; missing is 400
`confirm_slug_required`, wrong is 400 `slug_mismatch`. `workspace_id`/`workspace_slug` in the
body that differ from the path are 400 `workspace_mismatch`.

Inside one store transaction (`BEGIN IMMEDIATE` / `runTransaction`):

- set `workspaces/{wid}.archived_at = now`;
- revoke every pending, unexpired invite (`status=revoked`, `revoked_at=now`), delete its
  `invite_locks` row only when the lock points at that invite, and write an `invite.revoke`
  audit row with `metadata.via = "archive"`; accepted/revoked/expired invites are untouched;
- write `workspace.archive` audit row with `{slug, invites_revoked}`.

Response 200:

```json
{
  "workspace": { "id": "ws_…", "name": "…", "slug": "…", "role": "owner", "archived_at": "…" },
  "invites_revoked": 1,
  "changed": true
}
```

Archiving an already-archived workspace is a mutation on an archived workspace and returns
409 `workspace_archived` (no duplicate audit row). Archived workspaces stay readable
(`GET workspace/members/invites/services`); every other mutation returns 409
`workspace_archived` (rename, invite create/revoke, role change/removal, crew copy, archive).

### `POST /api/workspaces/:id/restore`

No typed slug. Clears `archived_at` and writes `workspace.restore` audit row with
`{slug, archived_at}`. Revoked invites stay revoked. Restoring an active workspace is
idempotent: 200 with `changed: false` and no audit row.

Response 200: `{"workspace": {…, "archived_at": null}, "changed": true|false}`.

### Workspace list visibility

`GET /api/workspaces` and the `/` page hide archived workspaces by default. Pass
`?include_archived=1` (or `true`/`yes`) to include them; the list item still carries
`archived_at` so the UI can show the archived badge.

## Service-usage registry

`GET /api/workspaces/:id/services` — any valid member (owner/admin/member, legacy
manager/viewer normalized to member); stranger 404; unauthenticated 401. Read-only; works on
archived workspaces. Counts only: no names, emails, titles, pointers or rows.

Response:

```json
{
  "workspace_id": "ws_…",
  "workspace_slug": "…",
  "generated_at": "2026-12-28T00:00:00.000Z",
  "services": [
    {
      "service": "tasks",
      "name": "Tasks",
      "status": "used | not_used",
      "used": true,
      "counts": { "tasks": 0, "goals": 0, "open_action_items": 0, "queue": 0 },
      "last_activity_at": "2026-12-27T10:30:00.000Z",
      "link_url": "https://tenon.page/w/<slug>/",
      "note": null
    },
    {
      "service": "workforce",
      "name": "Workforce",
      "status": "used | not_used",
      "used": true,
      "counts": { "employees": 14, "teams": 6, "positions": 14, "reporting_edges": 20 },
      "last_activity_at": "2026-12-27T11:00:00.000Z",
      "link_url": "https://crew.tenon.page/w/<slug>/",
      "note": null
    },
    {
      "service": "context4",
      "name": "Context4",
      "status": "referenced_only",
      "used": true,
      "counts": { "goals": 1, "employees": 2, "total": 3 },
      "last_activity_at": "2026-12-27T11:45:00.000Z",
      "link_url": "https://context4.tenon.page",
      "note": "referenced only"
    },
    {
      "service": "workflows",
      "name": "Workflows",
      "status": "not_used",
      "used": false,
      "counts": null,
      "last_activity_at": null,
      "link_url": null,
      "note": "not used"
    },
    {
      "service": "boxwith",
      "name": "BoxWith",
      "status": "not_used",
      "used": false,
      "counts": null,
      "last_activity_at": null,
      "link_url": null,
      "note": "not used"
    }
  ]
}
```

### Where the counts come from

| Service | Source | Last activity |
| --- | --- | --- |
| tasks | `workspaces/{wid}/state/summary` → numeric `counts` (`tasks`, `goals`, `open_action_items`, `queue`, `by_state`, `goals_by_state`) | summary `updated_at` or `heartbeat.ran_at` |
| workforce | `workspaces/{wid}/state/workforce_summary` → numeric `counts` | summary `updated_at` or `last_sync_at` |
| context4 | count of non-empty `context_ref` on `workspaces/{wid}/goals` and `workspaces/{wid}/employees` (pointers only) | latest `updated_at`/`created_at` among those docs |
| workflows | not built; static `not_used` | — |
| boxwith | node-scoped; static `not_used` | — |

Missing summary docs yield zero counts and `status: "not_used"`. A present summary doc marks
the service `used` even when counts are zero (e.g. a workspace whose tasks were deleted).
Context4 is always `status: "referenced_only"` with `note: "referenced only"`; its pointers
are counted, never exported.

SQLite dev/test parity: the same `state/*` singletons live in a `workspace_state`
(`workspace_id`, `key`, `data`) table; Context4 pointers are read from the `goals` table and
the `employees`/`employee` table when those tables exist in the same SQLite database.
Hosted uses Firestore.

`POST /api/workspaces/:id/services/:service/register` is out of M0 and returns 404; there is
no unauthenticated write path.

## Not in this milestone

- No purge/hard delete (M0.6).
- No service-side key rejection for archived workspaces and no public-org unpublish (M1).
- No service registration/heartbeat API, no role unification (M1).
- No UI edits here (`spaces/ui.mjs` untouched); Kit wires `/w/:slug`, `/w/:slug/services` and
  archive/restore controls against these shapes.

## Ops prerequisites

- No new env vars required; optional `SPACES_CONTEXT4_URL` (default
  `https://context4.tenon.page`) controls the Context4 link.
- No Firestore index: the service-usage read is `get` on two state docs plus full scans of the
  workspace's `goals` and `employees` collections (M0 workspace sizes; counts only).
- SQLite creates `workspace_state` with `CREATE TABLE IF NOT EXISTS`; no migration.
- No deploy in this task; no live writes.

## Tests

- `tests/spaces-archive.test.mjs` — archive/restore role matrix, CSRF/Origin, typed slug,
  pending-invite revocation + lock removal, accepted invite untouched, hidden/visible list
  (API + HTML), 409 mutations while archived, restore clears and is idempotent, audit rows,
  service cards on the copied fixture (tasks 0 / workforce 14), context4 pointer counts,
  workflows/boxwith not used, counts-only/no cross-workspace leak, authz, register absent.
- `tests/spaces-archive-firestore.test.mjs` — Firestore parity for archive/restore
  transactions, invite revocation, archived list filtering, audit rows and service-usage
  reads from `state/summary`, `state/workforce_summary` and `goals`/`employees`.
