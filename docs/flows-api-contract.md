# Flows M1 — API contract

Status: written 2026-12-30 by Bob (developer) for Kit (frontend), Vera (QA) and Cipher (security).
Source: Flows PRD v1 (`plans/flows/prd-v1.txt`, approved 2026-12-30 17:45 UTC), §5.2, §5.3, §5.4,
§5.6; runner contract `plans/flows/runner-contract.md`.
Branch: `feat/flows-m1-api` (base `origin/main` @ `4ff73b0`).

This file is the implementation reference. It does not change PRD §5.3; where the PRD is silent it
picks one shape and says so. Anything marked **Open** is listed at the bottom for Quinn/Suds.

## 0. Common rules

- Auth is the existing workspace-key auth: `Authorization: Bearer tnn_<8>_<32>`, workspace from the
  key, no `workspace_id` argument. Hosted session endpoints for the UI use the existing workspace
  session and are not part of this file (Kit wires UI routes; the API below is the reference).
- **Scopes.** `api_keys.scopes` is nullable. A key with `scopes` null/absent has full access
  (back-compat: every existing key keeps working). A key with a scope list may call a Flows route
  only if it has the required scope:
  - `flows:read` — `GET /api/flows*` (flows, runs, schedules).
  - `flows:write` — `POST`/`PATCH`/`DELETE`/`PUT` under `/api/flows*` (create/edit/archive flows,
    register/update/revoke schedules, report executions).
  Missing scope → `403` `{ "error": "Insufficient scope", "code": "insufficient_scope" }`.
  No/invalid/revoked key → `401` (existing behavior, `WWW-Authenticate: Bearer`).
  The Keys page (`/w/{slug}/settings/keys`) lets a user tick `flows:read` and/or `flows:write`;
  ticking neither stores `scopes: null` (full access) to preserve back-compat.
  Scopes are enforced on Flows routes in M1; existing task/goal routes are unchanged.
- Cross-workspace flow/schedule/execution id → `404` `{ "error": "Flow not found" }` (or schedule /
  execution not found). Lookups are workspace-scoped; never leak existence across workspaces.
- Mutations require `Content-Type: application/json` (`415` otherwise) and same-origin for the
  browser session, as today.
- Errors are JSON: `{ "error": "<message>", "code": "<code>", "details": <optional> }`.
- Timestamps are ISO 8601 UTC strings. Ids are opaque strings:
  `flw_…` flow, `stp_…` step, `fls_…` schedule row, `flx_…` execution, `flv_…`/numeric version.
- Rate limit: 120 requests/min per key on `/api/flows*` (existing 600/min key limit still applies).
  Over limit → `429` with `Retry-After` and `code: "rate_limited"`.
- Archived flows: `DELETE /api/flows/:id` soft-deletes (`archived_at` set), revokes active schedule
  registrations (`revoked_reason: "flow_deleted"`), keeps versions and execution history.
  Archived flows are excluded from `GET /api/flows`; `GET /api/flows/:id` still returns the flow
  with `archived_at` set (so the runner can see it is archived and stop); `PATCH` on an archived
  flow is `404`; `DELETE` is idempotent. Reports for an archived flow are accepted and stored, hidden
  from active lists, and retained 30 days (PRD §5.6).

## 1. Objects

### 1.1 Flow

```json
{
  "id": "flw_...",
  "workspace_id": "ws_...",
  "name": "Weekly news analysis",
  "goal_id": "goal_...",
  "goal_title": "Keep Slava informed",
  "description": null,
  "runner_agent": "jess",
  "version": 3,
  "step_count": 2,
  "definition": {
    "steps": [
      {
        "id": "stp_research",
        "name": "Researcher",
        "agent_handle": "researcher",
        "prompt": "Last 24h of AI/tech news, top 5 with links",
        "timeout_hours": 24
      }
    ],
    "edges": [{ "from_step_id": "stp_research", "to_step_id": "stp_brief" }]
  },
  "desired_schedule": {
    "enabled": true,
    "cadence": "daily",
    "time": "09:00",
    "day_of_week": null,
    "day_of_month": null,
    "timezone": "America/Los_Angeles"
  },
  "created_by": "key:tnn_xxxxxxxx",
  "created_at": "2026-12-30T19:00:00.000Z",
  "updated_at": "2026-12-30T19:00:00.000Z",
  "archived_at": null
}
```

- Storage column `definition_json` holds the `definition` object; the API always exposes the parsed
  `definition` object (runner contract: `flow.definition.steps/edges`).
- `desired_schedule` is `null` for manual only. Shape: `{enabled, cadence, time, day_of_week,
  day_of_month, timezone}`. `cadence` ∈ `daily|weekly|monthly`; `time` `HH:MM` 24h; `timezone`
  IANA; `day_of_week` 0-6 (0 = Sunday) required for weekly, else null; `day_of_month` 1-31 required
  for monthly, else null. `enabled` boolean.
- `step_count` is derived from `definition.steps.length`.
- `goal_title` is the workspace goal title, or null if the goal row is gone.
- Steps: `id` optional on create (server generates `stp_…`), `name` optional (defaults to
  `agent_handle`), `agent_handle` required non-empty, `prompt` required non-empty,
  `timeout_hours` optional positive number, default 24.
- Edges: `from_step_id`, `to_step_id` must reference steps in the same definition; no self-edge,
  no duplicate edge, no cycles, and **one input per step** (each `to_step_id` appears at most once).

### 1.2 Version

```json
{ "version": 3, "created_at": "2026-12-30T19:00:00.000Z" }
```

`GET /api/flows/:id` returns `versions` as a summary array, newest first. The definition snapshot
for a version is returned with an execution detail (`execution.flow_version` pins it).

### 1.3 Schedule registration

```json
{
  "id": "fls_...",
  "flow_id": "flw_...",
  "workspace_id": "ws_...",
  "agent_handle": "chief-of-staff",
  "agent_schedule_id": "cron_abc123",
  "cadence_text": "Daily 09:00 America/Los_Angeles",
  "timezone": "America/Los_Angeles",
  "next_run_at": "2027-01-01T17:00:00Z",
  "status": "active",
  "registered_at": "2026-12-30T19:05:00.000Z",
  "last_seen_at": "2026-12-30T19:05:00.000Z",
  "revoked_at": null,
  "revoked_reason": null
}
```

`status` ∈ `active|paused|revoked`. `revoked_reason` ∈ `superseded|agent_revoked|flow_deleted`.
Unique on `(flow_id, agent_handle, agent_schedule_id)`; at most one `active` row per flow.

### 1.4 Execution (run)

```json
{
  "id": "flx_...",
  "flow_id": "flw_...",
  "flow_version": 3,
  "agent_execution_id": "flw_flw_..._1767200400000",
  "schedule_id": null,
  "trigger": "manual",
  "state": "done",
  "started_at": "2027-01-01T17:00:04Z",
  "finished_at": "2027-01-01T17:02:10Z",
  "last_reported_at": "2027-01-01T17:02:10Z",
  "received_at": "2027-01-01T17:02:11.000Z",
  "error": null,
  "reported_by": "chief-of-staff",
  "request_task_id": null,
  "cancel_requested_at": null,
  "created_at": "2027-01-01T17:00:05.000Z",
  "updated_at": "2027-01-01T17:02:11.000Z",
  "inconsistent": false
}
```

`state` ∈ `running|done|failed|cancelled|skipped`. `trigger` ∈ `schedule|manual|agent`.
`inconsistent` is derived on read: execution is terminal and at least one stored step is `running`
(PRD §5.3: accepted, flagged, not corrected).
`reported_by` is the reporting `agent_handle`.

### 1.5 Execution step

```json
{
  "step_id": "stp_research",
  "state": "done",
  "started_at": "2027-01-01T17:00:05Z",
  "finished_at": "2027-01-01T17:01:40Z",
  "output": "Five stories on AI chips...",
  "output_chars": 1204,
  "output_truncated": false,
  "error": null,
  "task_id": null,
  "updated_at": "2027-01-01T17:02:11.000Z"
}
```

`state` ∈ `pending|running|done|failed|skipped|waiting_on_human`. `output` is capped at 20,000
characters; `output_chars` is the full length; `output_truncated` is true when the stored output was
cut (either the server cut a longer `output` or the client sent `output_chars > 20000`).

## 2. Flow routes

### `GET /api/flows` — scope `flows:read`

Returns `{ "flows": [<Flow list item>] }`, newest `updated_at` first, archived excluded.
List item = Flow minus `definition` (it includes `step_count`), plus:

- `schedules`: all schedule rows for the flow, newest `registered_at` first.
- `last_execution`: summary or null:
  `{id, state, trigger, started_at, finished_at, received_at, last_reported_at, error, reported_by}`.

### `POST /api/flows` — scope `flows:write`

Body:

```json
{
  "name": "Weekly news analysis",
  "goal_id": "goal_...",
  "description": null,
  "runner_agent": "jess",
  "steps": [
    { "id": "stp_research", "name": "Researcher", "agent_handle": "researcher",
      "prompt": "...", "timeout_hours": 24 }
  ],
  "edges": [{ "from_step_id": "stp_research", "to_step_id": "stp_brief" }],
  "desired_schedule": null
}
```

- `name` required non-empty; `goal_id` required and must exist in the workspace;
  `runner_agent` optional, defaults to the first step's `agent_handle`; `steps` non-empty with valid
  DAG/one-input validation; `desired_schedule` optional/null and validated.
  **Empty create (decision 2026-12-30 20:50 UTC, §8):** `steps: []` with `edges: []` (or omitted)
  is accepted when `name`, `goal_id` and `runner_agent` are present; it stores version 1 with an
  empty definition. `PATCH` still requires a full valid definition and rejects an empty one (422).
- Creates version `1` and a `flow_versions` row.
- Response `201`: `{ "flow": <Flow detail> }` (Flow + `versions` + `schedules` +
  `last_execution`).

### `GET /api/flows/:id` — scope `flows:read`

Response `200`: `{ "flow": <Flow detail> }` where Flow detail adds `versions` (summary, newest
first), `schedules`, `last_execution`. Archived flow still returns 200 with `archived_at`.
Unknown/other workspace → `404`.

### `PATCH /api/flows/:id` — scope `flows:write`

Body: any subset of `name`, `goal_id`, `description`, `runner_agent`, `steps`, `edges`,
`desired_schedule`. Omitted fields keep their current value. `steps`/`edges` replace the definition
as a pair; if only one is sent the other keeps its current value. Validation is the same as POST
against the merged result. Bumps `version` by 1 and writes a new `flow_versions` row; `updated_at`
is now. Archived flow → `404`.
Response `200`: `{ "flow": <Flow detail> }`.

### `DELETE /api/flows/:id` — scope `flows:write`

Soft-delete: sets `archived_at` and `updated_at`, revokes every `active` schedule row with
`revoked_at: now`, `revoked_reason: "flow_deleted"`. Idempotent: deleting an already archived flow
returns 200 with the flow unchanged. Unknown/other workspace → `404`.
Response `200`: `{ "flow": <Flow>, "revoked_schedules": <number> }`.

## 3. Schedule routes

### `POST /api/flows/:id/schedules` — scope `flows:write`

Body (PRD §5.3):

```json
{
  "agent_handle": "chief-of-staff",
  "agent_schedule_id": "cron_abc123",
  "cadence_text": "Daily 09:00 America/Los_Angeles",
  "timezone": "America/Los_Angeles",
  "next_run_at": "2027-01-01T17:00:00Z"
}
```

- `agent_handle` must equal `flow.runner_agent` → `422` `{code: "not_runner", details: {agent_handle,
  runner_agent}}`.
- `agent_schedule_id` required non-empty. `cadence_text`, `timezone`, `next_run_at` optional/null;
  `timezone` must be a valid IANA zone if present; `next_run_at` ISO if present.
- A new registration revokes the previous `active` row(s) for the flow with `revoked_at: now`,
  `revoked_reason: "superseded"`; the old row stays for history.
- If `(flow_id, agent_handle, agent_schedule_id)` already exists: that row is reused (updated to
  `active`, fields refreshed, `revoked_at: null`, `revoked_reason: null`) instead of inserting a
  duplicate. Response `200` in that case, `201` for a new row.
- Response: `{ "schedule": <Schedule registration>, "superseded": [<old schedule ids>] }`.

### `PATCH /api/flows/:id/schedules/:scheduleId` — scope `flows:write`

Body: any subset of `cadence_text`, `timezone`, `next_run_at`, `status`.
- `status` ∈ `active|paused|revoked`. Setting `revoked` sets `revoked_at: now`,
  `revoked_reason: "agent_revoked"`; setting `active` clears revoked fields and, if another row is
  active, revokes the other row(s) with `revoked_reason: "superseded"`.
- `last_seen_at` is set to now on every PATCH (the agent reported it is still alive).
- Unknown schedule/other workspace → `404`. Response `200`: `{ "schedule": <Schedule> }`.

### `DELETE /api/flows/:id/schedules/:scheduleId` — scope `flows:write`

Revokes the registration: `status: "revoked"`, `revoked_at: now`, `revoked_reason:
"agent_revoked"`; never deletes the row. Idempotent (already revoked → 200 unchanged).
Unknown schedule/other workspace → `404`. Response `200`: `{ "schedule": <Schedule> }`.

## 4. Execution routes

### `PUT /api/flows/:id/executions/:agentExecutionId` — scope `flows:write`

Full-snapshot, idempotent upsert. Body (PRD §5.3):

```json
{
  "agent_handle": "chief-of-staff",
  "schedule_id": null,
  "trigger": "schedule",
  "flow_version": 3,
  "state": "running",
  "started_at": "2027-01-01T17:00:04Z",
  "finished_at": null,
  "reported_at": "2027-01-01T17:02:10Z",
  "error": null,
  "steps": [
    {
      "step_id": "stp_research",
      "state": "done",
      "started_at": "2027-01-01T17:00:05Z",
      "finished_at": "2027-01-01T17:01:40Z",
      "output": "Five stories on AI chips...",
      "output_chars": 1204,
      "error": null,
      "task_id": null
    }
  ],
  "request_task_id": "tsk_..."
}
```

Validation, in order; failures store nothing:

1. `agent_handle` required; must equal `flow.runner_agent` → `422` `not_runner`.
2. `flow_version` required integer; must exist in `flow_versions` for this flow → `422`
   `unknown_flow_version`, `details: { flow_version, known_versions: [1, 2, …] }`.
3. `state` ∈ `running|done|failed|cancelled|skipped`; `trigger` ∈ `schedule|manual|agent`;
   `started_at`, `reported_at` parseable ISO; `steps` array.
4. Every `steps[].step_id` must exist in that version's definition → `422` `unknown_step`,
   `details: { unknown_step_ids: [...] }`. Every step `state` valid.
5. Terminal state (`done`, `failed`, `cancelled`, `skipped`) requires `finished_at` → `422`
   `terminal_requires_finished_at`. `failed` requires non-empty `error` → `422`
   `failed_requires_error`.
6. Any other shape error → `422` `invalid_report`, `details: { errors: [...] }`.

Idempotency and ordering:

- Unique `(flow_id, agent_execution_id)`; same id = same run, never a duplicate row.
- Store only if `reported_at` is strictly newer than the stored `last_reported_at`. If
  `reported_at <= last_reported_at`, return `200` `{ "applied": false, "execution": <current
  execution with steps> }` and change nothing. **Open:** PRD §5.3's error list also names
  `409 stale_report`; §5.3's rule says an older report returns `200 {applied:false}`. M1 follows the
  rule; `409 stale_report` is not emitted (flagged to Quinn/Suds).
- Applied report: upsert execution, replace all stored step rows with the report's `steps` (full
  snapshot), set `received_at`/`updated_at` to server now, `last_reported_at` to `reported_at`,
  `reported_by` to `agent_handle`.
- Output: `output` string capped at 20,000 chars; full length = `max(output.length, output_chars if
  provided)`; `output_chars` = full length; `output_truncated` = full length > 20,000. Server sets
  both; a client `output_truncated` is ignored.
- Response `200`: `{ "applied": true, "execution": <Execution with steps> }` (or `applied: false`
  above). A terminal report with a `running` step is accepted; `execution.inconsistent` is true.

### `GET /api/flows/:id/executions?limit=30&cursor=` — scope `flows:read`

Newest first by `received_at` (then `id` descending). `limit` default 30, max 100; invalid → 422
`invalid_limit`. `cursor` is the opaque `next_cursor` from the previous page.
Response `200`:

```json
{
  "executions": [
    { "...Execution fields...", "steps_done": 1, "steps_total": 2 }
  ],
  "next_cursor": null
}
```

List items omit step outputs; they include `steps_done` (steps with state `done`) and `steps_total`
(stored step rows). Archived flow's runs are still returned by this route (audit).

### `GET /api/flows/:id/executions/:executionId` — scope `flows:read`

`:executionId` is the execution `id` (`flx_…`). Response `200`:

```json
{
  "execution": { "...Execution fields...", "inconsistent": false },
  "steps": [<Execution step>],
  "definition": { "steps": [...], "edges": [...] }
}
```

`steps` are ordered by the pinned version's definition step order (steps not in the definition last,
by `step_id`). `definition` is the pinned `flow_version` snapshot. Unknown execution/other
workspace → `404`.

## 5. Storage parity (SQLite and Firestore)

Tables (SQLite) and subcollections under `workspaces/{wid}/` (Firestore) are equivalent:

| SQLite table | Firestore collection | Key / uniqueness |
|---|---|---|
| `flows` | `flows` | id `flw_…`; `workspace_id` scoping |
| `flow_versions` | `flow_versions` | `(flow_id, version)` |
| `flow_schedules` | `flow_schedules` | `(flow_id, agent_handle, agent_schedule_id)`; ≤1 active per flow |
| `flow_executions` | `flow_executions` | `(flow_id, agent_execution_id)`; id `flx_…` |
| `flow_execution_steps` | `flow_execution_steps` | `(execution_id, step_id)` |

Columns/fields: exactly PRD §5.2 (`flows`, `flow_versions`, `flow_schedules`, `flow_executions`,
`flow_execution_steps`), plus `output_truncated` (boolean) on `flow_execution_steps` (PRD §5.3 rule;
SQLite stores 0/1, Firestore boolean). `desired_schedule` and `definition_json` are JSON (SQLite
TEXT, Firestore map). `api_keys.scopes` is JSON array/null in SQLite, array/null in Firestore.
Uniqueness in Firestore is enforced with lock documents inside transactions (execution id and
schedule triple); SQLite uses unique indexes/constraints. Both adapters return the same normalized
row shapes to `lib/flows.mjs`; `tests/flows-m1-parity.test.mjs` checks the shared behavior.

## 6. Open questions for PM / Quinn

1. **`409 stale_report` vs `200 {applied:false}`.** PRD §5.3 lists `409 stale_report` but its rule
   says an older report returns `200 {applied:false}`. M1 follows the rule; if QA wants a 409 for
   older reports, that is a one-line change but it contradicts the rule the runner is built on.
2. **Deleting an archived flow's visibility.** M1 keeps `GET /api/flows/:id` at 200 with
   `archived_at` so the runner can see the archive and stop; the list hides it. If the UI expects
   404 on the detail route, Kit can treat `archived_at != null` as deleted.
3. **Scopes on existing task routes.** M1 enforces `flows:read/write` only on `/api/flows*`; a key
   with only `flows:read` still has the pre-existing task API access. If the scope model should
   gate tasks too, that is a separate Keys M0 decision.
