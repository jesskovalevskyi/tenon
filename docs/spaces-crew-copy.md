# Spaces M0.2 — Workforce crew copy

Date: 2026-12-27. Owner: Bob. Source: `pm/initiatives/spaces/2026-12-27-spaces-outline.md` §3/§5,
`people/plans/spaces-m0-delivery-plan.md` M0.2, `security/reviews/spaces-m0-threat-model.md` F3/F5/F8.

## Endpoints

- Workforce primitive: `POST /api/org/transfer` with
  `{from_workspace_id, to_workspace_id, mode: "copy", dry_run?, name?, idempotency_key?}`.
- Spaces flow: `POST /api/workspaces/:id/crews/copy` with
  `{from_workspace_id, name?, dry_run?}`. `:id` is the target workspace B; `from_workspace_id` is
  source A. `to_workspace_id` / `workspace_id` / `target_workspace_id` in the body are rejected
  with 400 `workspace_mismatch` if they differ from the path.

## Service authentication (Spaces -> Workforce)

Spaces signs a short-lived `svc1` HMAC token for every transfer call:

```
svc1.<base64url(payload)>.<base64url(HMAC-SHA256("svc1.<payload>", key))>
payload = {
  iss: "spaces", aud: "workforce",
  actor_user_id, actor_email,
  from_workspace_id, to_workspace_id, mode: "copy",
  iat, exp   // exp - iat <= 120s
}
```

- Key: `SPACES_WORKFORCE_SERVICE_KEY` on Spaces, `WORKFORCE_SPACES_SERVICE_KEY` on Workforce.
  It is separate from `WORKFORCE_SERVICE_TOKEN_KEY` (tenon.page -> Workforce `wf1`) and from
  `SPACES_SSO_KEY` (tenon.page -> Spaces `sp1`).
- Header: `Authorization: Bearer <svc1 token>`.
- Workforce verifies signature, issuer, audience, expiry and that the token's from/to/mode match
  the request body. A service token proves the caller is Spaces, **not** that the actor is an
  admin: Workforce re-reads the actor's membership from the shared `members` collection and
  requires `owner` or `admin` in **both** workspaces. Legacy `manager` / `viewer` / `member` roles
  are not admins (F8 fail-closed).
- Spaces authorizes the same two memberships from the session before calling Workforce (F3
  defense in depth). A non-member of either workspace gets 404; a member who is not owner/admin
  gets 403; body/path mismatch gets 400; archived source or target gets 409
  `workspace_archived`; a target that already has an org gets 409 `target_has_org`.

## Copy semantics

- New ids for teams, positions, employees and reporting edges. Provenance:
  - org: `copied_from_workspace_id`, `copied_from_org_name`
  - team: `copied_from_workspace_id`, `copied_from_team_id`
  - position: `copied_from_workspace_id`, `copied_from_position_id`
  - employee: `copied_from_workspace_id`, `copied_from_employee_id`, `source_agent_handle`
  - edge: `copied_from_workspace_id`, `copied_from_edge_id`
- Employees land `draft`: `agent_handle: null`, `desired_state: "draft"`, `reported_state: null`,
  `sync_state: "pending"`, `last_synced_at: null`, `runtime: {}`, `budget_used_usd: null`,
  `hired_at` / `activated_at` / `paused_at` / `terminated_at` / `termination_reason` null,
  `offboard_checklist: {}`. Prompts (`instructions`) and spec fields are copied byte-for-byte.
- Teams, positions, employees and reporting edges (all kinds and dates, active + ended) are copied.
  Reviews, contracts, employee events, sync changes, audit, tasks, context packs, keys, members,
  invites and the public slug are not copied.
- Positions are recomputed for the copied crew: `closed` stays closed; otherwise `filled` when a
  copied employee keeps the seat, else `open`. A terminated source employee that still points at
  a position does not keep `position_id` in the copy (otherwise the draft copy would re-occupy
  the seat and collide with its replacement); its team, manager and prompt are still copied.
- Reference remapping (team parent/lead, position team/reports_to, employee team/position/manager,
  edge endpoints) happens in the same transaction as the writes, summary rebuild, both audit rows
  and the idempotency record.

## Transaction, audit and idempotency

- SQLite: one `BEGIN IMMEDIATE` transaction. Firestore: one `runTransaction` with all reads before
  writes. Any failure rolls back the whole target copy.
- Audit: one `crew.copy` row in A and one in B (`workspaces/{wid}/audit`), with actor email,
  transfer id, counts and idempotency-key hash. The source-unchanged hash excludes `audit/`.
- Idempotency: `Idempotency-Key` header (or `idempotency_key` body). The record lives in the target
  at `workspaces/{B}/workforce_transfers/{sha256(key)}`. Same key + same request returns the
  stored result with `replayed: true` (HTTP 200); same key + different request returns 409
  `idempotency_conflict`. `dry_run` does not write an idempotency record, audit row or any org data.

## Response counts

`dry_run` returns `{dry_run: true, counts: {org, teams, positions, employees, reporting_edges,
edges_active, edges_ended}, source: {employees_by_state, ...}, target: {has_org}}`. A real copy
returns the same counts plus `transfer_id`, `summary` and the two audit ids.
