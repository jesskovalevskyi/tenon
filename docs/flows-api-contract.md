# Flows M1/M2 — API contract

Status: M1 written 2026-12-30; M2 frozen 2026-12-30 by Bob (developer) for Kit (frontend), Vera (QA)
and Cipher (security). M3 backend audited 2026-12-31 against PRD §6 run views; no API shape
changes (see §11).
Source: Flows PRD v1 (`plans/flows/prd-v1.txt`, approved 2026-12-30 17:45 UTC), §5.2, §5.3, §5.4,
§5.6; runner contract `plans/flows/runner-contract.md`.
Branches: M1 `feat/flows-m1-api` (base `origin/main` @ `4ff73b0`); M2 `feat/flows-m2-api`
(base `feat/flows-m1-integration` @ `1cfb676`).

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
  "metadata": {},
  "step_count": 2,
  "definition": {
    "steps": [
      {
        "id": "stp_research",
        "name": "Researcher",
        "agent_handle": "researcher",
        "prompt": "Last 24h of AI/tech news, top 5 with links",
        "timeout_hours": 24,
        "metadata": {}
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
- Flow **list items and detail** (M2) also carry `derived` and `open_request` (see §7). These are
  derived on read, never stored.
- Steps: `id` optional on create (server generates `stp_…`), `name` optional (defaults to
  `agent_handle`), `agent_handle` required non-empty, `prompt` required non-empty,
  `timeout_hours` optional positive number, default 24.
- Edges: `from_step_id`, `to_step_id` must reference steps in the same definition; no self-edge,
  no duplicate `(from_step_id, to_step_id)` edge, no cycles (DAG). **Fan-in (many-to-one) is
  allowed with AND-join semantics:** a `to_step_id` may appear more than once; a step starts only
  when all its inputs are done. **Any number of root steps (0 incoming) is allowed** and all roots
  start at flow start; a non-root step has at least one input (structural). A step with no outgoing
  edges is terminal. If any input failed or was skipped, the step is skipped with error
  `input_failed`; a run with any failed step ends `failed`. Inputs are ordered by
  `definition.steps` order and labelled `Input from <source name> (<source id>)`.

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
  "inconsistent": false,
  "stale": false,
  "stale_reason": null
}
```

`state` ∈ `running|done|failed|cancelled|skipped`. `trigger` ∈ `schedule|manual|agent`.
`inconsistent` is derived on read: execution is terminal and at least one stored step is `running`
(PRD §5.3: accepted, flagged, not corrected).
`reported_by` is the reporting `agent_handle`.
`stale` / `stale_reason` are derived on read (M2, §7). `stale_reason` ∈
`no_report|step_timeout|null`.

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

### Metadata (flow and step)

- `metadata` is an opaque JSON object on the flow and on each `definition.steps[]` item. Flows
  never interprets keys. Default `{}`.
- Limits: flow `metadata` <= 16 KB; each step `metadata` <= 4 KB; total flow + all step metadata
  <= 64 KB (serialized UTF-8). Over a limit -> `413 { "code": "metadata_too_large" }`; a non-object
  value -> `400 { "code": "metadata_must_be_object" }`.
- `POST /api/flows` accepts top-level `metadata` and `steps[].metadata`; omitted defaults to `{}`;
  `null` on create is `400 metadata_must_be_object`.
- `PATCH /api/flows/:id`: `metadata` present replaces the whole object; omitted keeps it; `null`
  clears it to `{}`. Step metadata follows the same rules in `steps[].metadata` (present replaces,
  omitted keeps the stored row, `null` clears to `{}`). No merge/JSON Merge Patch.
- Flow metadata is stored outside `definition_json`; a definition replace never touches it. Step
  metadata is stored by `(flow_id, step_id)` outside `definition_json`; a definition replace that
  omits step metadata keeps the stored metadata; a new step id defaults to `{}`; a removed step id
  keeps its row for the flow's lifetime (pruned from responses while absent, restored if re-added,
  retained on archive).
- Version: a flow metadata-only PATCH does **not** bump `version` but bumps `updated_at`. Any PATCH
  with `steps`/`edges` bumps `version` as today, even if only step metadata changed.
- Returned on `GET /api/flows` (list, flow metadata only, no definition), `GET /api/flows/:id`
  (flow metadata and `definition.steps[].metadata`), the sync payload, and MCP `get_flow`.
- No secrets in metadata: it is returned to every workspace reader with `flows:read`. Do not put
  tokens, passwords, or private keys there.

### `GET /api/flows` — scope `flows:read`

Returns `{ "flows": [<Flow list item>] }`, newest `updated_at` first, archived excluded.
List item = Flow minus `definition` (it includes `step_count`), plus:

- `schedules`: all schedule rows for the flow, newest `registered_at` first.
- `last_execution`: summary or null:
  `{id, state, trigger, started_at, finished_at, received_at, last_reported_at, error, reported_by}`.

### Layout (editor canvas positions)

`layout` is a top-level per-flow field for the Flows editor canvas, stored **outside**
`definition_json` (`flows.layout_json` in SQLite, `layout` on the flow doc in Firestore).

- Shape: `{ "<step_id>": { "x": int, "y": int } }` in canvas px. Default `{}`.
- Returned on `GET /api/flows/:id` (detail) only. Never in the list, never in the sync payload,
  never in flow/step `metadata`.
- `PATCH /api/flows/:id` accepts top-level `layout`: present replaces the whole object, omitted
  keeps it, `null` clears to `{}`. A layout-only PATCH bumps neither `version` nor `updated_at`
  (it is not a flow change and does not appear in `updated_since`); a PATCH that also sends
  steps/edges/other fields follows the normal version and `updated_at` rules. A definition
  replace keeps the stored layout.
- Validation: a non-object `layout` (array, string, number, bool) is
  `400 { "code": "layout_invalid" }`; `null` clears. Entries that are not objects, or whose
  `x`/`y` are not finite numbers, are **dropped** (the PATCH still succeeds); `x`/`y` are rounded
  to integers (no grid rule, no clamp). Step ids that do not exist in the definition are dropped
  on write; stored entries for steps removed later are pruned from responses (and reappear if the
  step is re-added).
- Size: the whole serialized layout object `<= 16384` bytes UTF-8, else
  `413 { "code": "layout_too_large" }`. Errors use the usual `{ error, code }` body.
- Success returns the normal flow detail with the saved (pruned) `layout`.

**Sync (`updated_since` / alias `updated_after`):** `GET /api/flows?updated_since=<cursor>`
(scope `flows:read`) returns changed flows since the cursor, including archived flows:

```json
{ "flows": [<sync detail>], "next_cursor": "..." }
```

- First call may pass an ISO 8601 timestamp; later calls pass the opaque `next_cursor` returned by
  the previous page. The cursor is base64url JSON over `(updated_at, id)`. Rows are filtered by
  `(updated_at, id) > (t, id)` and ordered `updated_at ASC, id ASC`, page size 100;
  `next_cursor` is `null` when done. This pages same-millisecond changes without gaps or dupes.
- Sync detail shape is exactly: `id`, `name`, `goal_id`, `runner_agent`, `version`, `metadata`,
  `definition` (steps with `metadata`, edges), `desired_schedule`, `schedules`, `archived_at`,
  `updated_at`. Run history, `last_execution`, `versions` and `derived` are not included.
- Archived flows are included (`archived_at` set); the syncer treats `archived_at != null` as a
  tombstone (stop the local schedule, keep local data until deletion). Normal list excludes them.
- `updated_at` bumps on flow fields, flow metadata, definition/version, `desired_schedule`,
  archive, and any schedule registration/update/revoke (`createFlowSchedule`, `patchFlowSchedule`,
  `revokeFlowSchedule`/`DELETE /schedules/:id`) so sync sees schedule changes.
- Without a cursor, `GET /api/flows` keeps the existing active list behaviour plus flow `metadata`.

### `POST /api/flows` — scope `flows:write`

Body:

```json
{
  "name": "Weekly news analysis",
  "goal_id": "goal_...",
  "description": null,
  "runner_agent": "jess",
  "metadata": {},
  "steps": [
    { "id": "stp_research", "name": "Researcher", "agent_handle": "researcher",
      "prompt": "...", "timeout_hours": 24, "metadata": {} }
  ],
  "edges": [{ "from_step_id": "stp_research", "to_step_id": "stp_brief" }],
  "desired_schedule": null
}
```

- `name` required non-empty; `goal_id` required and must exist in the workspace;
  `runner_agent` optional, defaults to the first step's `agent_handle`; `steps` non-empty with valid
  DAG/multi-input validation (fan-in allowed, multiple roots allowed); `desired_schedule`
  optional/null and validated; `metadata` and `steps[].metadata` optional objects (see Metadata).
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
`desired_schedule`, `metadata`. Omitted fields keep their current value. `steps`/`edges` replace
the definition as a pair; if only one is sent the other keeps its current value. Validation is the
same as POST against the merged result. `metadata` replaces the whole object, omitted keeps it,
`null` clears to `{}`; `steps[].metadata` follows the same replace/omit/null rules. Bumps `version`
by 1 and writes a new `flow_versions` row for every PATCH except a flow metadata-only PATCH (which
keeps `version` and bumps `updated_at`); `updated_at` is now. Archived flow → `404`.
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
- Registering, updating or revoking a schedule bumps the flow's `updated_at` so sync sees it.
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
- `paused` is the agent's report that it paused; it clears `derived.pause_requested` and does not
  rewrite the user's `desired_schedule`.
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
- `request_task_id` and `schedule_id` are trusted references stored as supplied (PRD §5.7); they
  are not validated and may dangle if the task/schedule was deleted. The UI tolerates a missing
  target.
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

## 5. Request routes (M2)

### `POST /api/flows/:id/requests` — scope `flows:write`

Ask the runner agent to run the flow, or to stop a running run. Tenon never creates a run here; a
run exists only when the agent reports one (PRD §5.1/§5.4).

Body:

```json
{ "kind": "run", "execution_id": null }
```

`kind` required, `run|stop`. `execution_id` is only valid for `stop`; for `stop` it is optional and
defaults to the newest `running` execution for the flow.

**A request task is a normal task with `created_by: "flow:<flow_id>"`.** An *open request task* is
one whose `state` is not `done` or `dropped` (`scheduled`, `waiting_on_condition`,
`blocked_on_owner`). The check is server-side, not a UI-only guard. Creation is serialized per flow
inside one process; two concurrent HTTP requests cannot both pass the check on the same instance.

Checks, in order:

1. Flow exists in the workspace and is not archived → else `404` `not_found`.
2. An open request task exists for the flow → `409` `{code: "request_open", details: {task_id,
   task_title}}`.
3. `kind=run`: the flow has at least one step → else `422` `invalid_request`.
4. `kind=run`: any execution in state `running` → `409` `{code: "run_active", details:
   {execution_id}}`. A run that was reported `cancelled`/`done`/`failed`/`skipped` does not block.
5. `kind=stop`: resolve the execution (`execution_id` or newest running) → `404` `not_found` for an
   unknown/cross-workspace execution; if its state is not `running` → `409` `{code:
   "run_not_active", details: {execution_id, state}}`; if no execution is running → `409` `{code:
   "run_not_active", details: {}}`.

`kind=run` creates exactly one task (PRD §5.4):

| Field | Value |
|---|---|
| `title` | `Run flow "{name}" now` |
| `owner_agent` | `flow.runner_agent` |
| `goal_id` | `flow.goal_id` |
| `project` | `flow:{slug}` where `slug` is the flow name slugified (`a-z0-9-`, max 63, fallback `flow`); display-only, duplicates share a project |
| `outcome` | `Run flow {name} (version {N}) now. Steps: {step names joined by " -> "}. Report the execution to Tenon at PUT /api/flows/{id}/executions/{agent_execution_id} with trigger=manual and request_task_id={task id}.` |
| `acceptance` | `The execution is reported; every step has an output or an error.` |
| `next_check_at` | server now |
| `links` | `[{ "label": "Open flow", "url": "<public base>/w/{workspace slug}/flows/{flow id}" }]` |
| `created_by` | `flow:{flow_id}` |
| `priority` | `medium` (flows have no priority field in PRD §5.2) |
| `state` | `scheduled` |

`kind=stop`:

- Sets `flow_executions.cancel_requested_at = now` (and `updated_at`) on the target execution. The
  run stays `running` until the agent reports a terminal state; `cancel_requested_at` is preserved
  on later reports.
- Creates one task: title `Stop flow "{name}" run {execution id}` (`flx_…`), `owner_agent`,
  `goal_id`, `project`, `links`, `created_by`, `priority`, `next_check_at` as above; outcome
  `Stop flow {name} run {execution id} (agent execution id {agent_execution_id}). Report the run as
  cancelled to Tenon at PUT /api/flows/{id}/executions/{agent_execution_id}.`; acceptance `The run
  is reported cancelled, done, or failed; the run record reflects the agent's report.`

Response `201`:

```json
{
  "request": {
    "kind": "run",
    "flow_id": "flw_...",
    "task_id": "tsk_...",
    "task": { "<taskOut>": "..." },
    "execution_id": null,
    "cancel_requested_at": null,
    "created_at": "2026-12-30T22:30:00.000Z"
  }
}
```

For `stop`, `execution_id` and `cancel_requested_at` are set. No execution row is created by either
kind. `422` `invalid_request` for a bad body (`kind` not run/stop, `execution_id` on a run, an empty
flow on a run).

## 6. Derived states (M2/M3 shape, frozen)

Derived values are computed on read. The clock is server time at request handling; the pure
functions in `lib/flows-core.mjs` take `nowMs` so boundaries are testable without waiting.

### 6.1 Flow list item and detail

```json
"derived": {
  "stale": false,
  "overdue": false,
  "overdue_since": null,
  "agent_missing": false,
  "agent_missing_reason": null,
  "agent_missing_source": "task_roster",
  "pause_requested": false
},
"open_request": {
  "task_id": "tsk_...",
  "title": "Run flow \"...\" now",
  "state": "scheduled",
  "created_at": "...",
  "next_check_at": "...",
  "overdue": true
}
```

`open_request` is `null` when no request task is open (the newest open one otherwise).

### 6.2 Execution

`stale` and `stale_reason` are on every execution object (report response, list item, detail).

### 6.3 Rules and boundaries

All comparisons are strict `>`; exactly at a boundary is **not** stale/overdue.

- **Execution stale** (only while `state = running`):
  - `no_report`: `now - last_reported_at > 2h`. Uses the agent-supplied `last_reported_at`
    (the report's own timestamp; the same field the PRD calls out for "goes quiet").
  - `step_timeout`: a step in `running` with `started_at` and
    `now - started_at > timeout_hours + 1h`, where `timeout_hours` comes from the execution's
    pinned `flow_version` definition (default 24 if absent). Steps with no `started_at` are skipped.
  - If both apply, `no_report` wins. Terminal executions are never stale.
- **Flow `derived.stale`**: true when any execution in `running` is stale.
- **Overdue**: an `active` schedule with `next_run_at` more than 1h in the past
  (`now - next_run_at > 1h`) and no execution with `received_at >= registered_at`. `registered_at`
  is the reference for "since it was set" (not `next_run_at`, not `last_seen_at`; a report counts
  by server `received_at`). `overdue_since` is the oldest such `next_run_at`. Paused/revoked
  schedules are ignored. A report of any trigger received after registration clears it.
- **Overdue 24h action item**: when the same condition holds with
  `now - next_run_at > 24h`, Tenon creates one task + action item for the workspace owner (task
  `blocked_on_owner`, `owner_agent: null`, `created_by: "system:flows"`, `project: flow:{slug}`,
  action item `dedupe_key: "flow:{id}:overdue"`, `kind: "info"`, `source: "flows"`). It is created
  lazily on a flow read (list/detail), a report, or a schedule change; there is no separate cron.
  Only one exists per overdue episode: a closed (answered/dropped) item still blocks a new one until
  the condition clears. It is cleared (open item dropped, its task dropped, dedupe key moved to
  `flow:{id}:overdue#closed#{item id}`) when an applied report arrives, the flow is archived, or no
  active schedule is overdue any more.
- **`agent_missing`** (informational; never auto-revokes): true when the runner handle is absent
  from the roster. `agent_missing_source` is `crew` when `ws.listCrewAgents()` is available (it
  returns an array, including an empty one), else
  `task_roster` (distinct `tasks.owner_agent` handles, the same fallback the M1 UI uses), else
  `unavailable` (`agent_missing` is false). `agent_missing_reason` is `not_in_roster` or null.
  Per-agent "key revoked" is not derivable in v1 (API keys have no agent binding).
- **`pause_requested`**: `desired_schedule.enabled === false` and an `active` schedule row still
  exists. Clears when the agent PATCHes the schedule to `paused`. `PATCH /schedules/:id` sets
  `last_seen_at = now` on every call; agent status never rewrites `desired_schedule`.

## 7. Archived retention

`DELETE /api/flows/:id` soft-deletes; schedules are revoked and the flow disappears from the active
list. Reports for an archived flow are still accepted and stored; `GET /api/flows/:id` and
`GET /api/flows/:id/executions` still return the flow/history for audit. **v1 has no purge**: there
is no purge job, route, or TTL; archived flows, versions, schedules and executions are retained
indefinitely. The PRD's "30 days" is a product expectation, not implemented behaviour; a purge job
is a later decision.

## 8. Storage parity (SQLite and Firestore)

Tables (SQLite) and subcollections under `workspaces/{wid}/` (Firestore) are equivalent:

| SQLite table | Firestore collection | Key / uniqueness |
|---|---|---|
| `flows` | `flows` | id `flw_…`; `workspace_id` scoping; `metadata_json` / `metadata` and `layout_json` / `layout` outside `definition_json` |
| `flow_step_metadata` | `flows/{flowId}/step_metadata` | `(flow_id, step_id)`; `metadata_json` / `metadata` + `updated_at`; purged with the flow/workspace |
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
row shapes to `lib/flows.mjs`; `tests/flows-m1-parity.test.mjs` and
`tests/flows-m2-parity.test.mjs` check the shared behavior (M2 adds
`listTasksByCreatedBy`, `getActionItemByDedupeKey`, `releaseActionItemDedupeKey` and
`requestFlowExecutionCancel`).

## 9. Open questions for PM / Quinn

1. **`409 stale_report` vs `200 {applied:false}`.** PRD §5.3 lists `409 stale_report` but its rule
   says an older report returns `200 {applied:false}`. M1 follows the rule; if QA wants a 409 for
   older reports, that is a one-line change but it contradicts the rule the runner is built on.
2. **Deleting an archived flow's visibility.** M1 keeps `GET /api/flows/:id` at 200 with
   `archived_at` so the runner can see the archive and stop; the list hides it. If the UI expects
   404 on the detail route, Kit can treat `archived_at != null` as deleted.
3. **Scopes on existing task routes.** M1 enforces `flows:read/write` only on `/api/flows*`; a key
   with only `flows:read` still has the pre-existing task API access. If the scope model should
   gate tasks too, that is a separate Keys M0 decision.

## 10. Answers to QA (tsk_403c21573d2d test plan §9, Bob)

1. **FLOWS-01** — fixed in M1 (`f0f4890`): duplicate `step_id` in one report → `422
   invalid_report` with `details.duplicate_step_ids`, nothing stored; covered by SQLite test and
   Firestore parity.
2. **FLOWS-02 / last execution** — the frozen API shape is `GET /api/flows/:id/executions` →
   `{executions, next_cursor}`; the flow list item and detail carry `last_execution` as a summary
   or null. `{rows, hasMore}` is the internal store shape, not a contract. Kit's adapter should read
   the API route (or map `rows`→`executions`, `hasMore`→`next_cursor !== null`).
3. **Ask-to-run / stop** — frozen in §5: `POST /api/flows/:id/requests`, task fields, server-side
   `409 request_open` / `409 run_active`, `run_not_active`, no run row, `open_request` on the flow.
4. **M3 derived-state shape** — frozen in §6: field names (`derived.stale|overdue|overdue_since|
   agent_missing|agent_missing_reason|agent_missing_source|pause_requested`, `execution.stale|
   stale_reason`), strict `>` boundaries, server clock, `last_reported_at` for the 2h rule, pinned
   version `timeout_hours`, `registered_at` + `received_at` for overdue, task-owner roster for
   `agent_missing`, pure functions in `lib/flows-core.mjs`.
5. **`request_task_id` / `schedule_id` on reports** — trusted, stored as supplied, **not
   validated** (PRD §5.7 trust boundary). They may dangle if the task/schedule is deleted; the UI
   must tolerate a missing target. Validating them would reject legitimate late reports.
6. **Archived retention** — no purge in v1; retained indefinitely. Written down in §7. A purge
   job is a later decision, not part of M1/M2.

## 11. M3 backend audit — PRD §6 run views (no shape changes)

Audited 2026-12-31 against PRD §6. Every run-view field is already present in the frozen M2
shapes; no new response fields were added.

| PRD §6 surface | API data |
|---|---|
| Run history | `GET /api/flows/:id/executions?limit=&cursor=`: newest first by `received_at` then `id` desc; `started_at` (agent time), `received_at` (Tenon time), `trigger`, `state`, `error` (failure reason), `reported_by`, `steps_done`, `steps_total`, `stale`/`stale_reason`, `inconsistent`. `duration` is `finished_at - started_at` (null while running), computed by the UI. List items omit step rows/outputs. |
| Run detail | `GET /api/flows/:id/executions/:executionId`: `definition` is the pinned `flow_version` snapshot; `steps` ordered by that definition; each step carries `task_id`, `output`, `output_chars`, `output_truncated`, `started_at`/`finished_at`, `error`, `updated_at`; execution carries `reported_by`, `inconsistent`, `stale`/`stale_reason`. Step agent/prompt and edge/input data come from the pinned `definition`. |
| Flow list/detail | `last_execution` summary, `schedules[].next_run_at` (agent-reported next run; use the active row), `derived` flags, `open_request`. |
| Live run view | Poll `GET /api/flows/:id/executions/:executionId` (responses are `Cache-Control: no-store`). Step states come from the latest report; the running step's agent comes from the pinned `definition`. No event stream. |

Behavior clarifications (no response shape change):

- Run-history `cursor` is a keyset on `(received_at DESC, id DESC)`. It stays valid when the row
  it pointed at receives a newer report between page requests; pagination does not restart or
  duplicate the first page.
- `agent_missing_source` is `crew` whenever `ws.listCrewAgents()` returns an array, even an empty
  one (aligned with §6.3).
- Archived flows: late reports are accepted/stored, the flow is hidden from `GET /api/flows`,
  `GET /api/flows/:id` and `GET /api/flows/:id/executions` still return the flow/versions/history,
  and v1 has no purge. Covered end to end by `tests/flows-m3.test.mjs`.
