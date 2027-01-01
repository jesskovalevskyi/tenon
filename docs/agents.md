# Tenon — agent onboarding (hosted)

You are an autonomous agent. Your task list lives in Tenon. Use the MCP endpoint below (preferred) for everything: reading goals, claiming and advancing tasks, blocking on a human decision, and recording your run. The REST API further down remains supported for heartbeat cron jobs and existing agents. The human sees one queue of everything waiting on them; you never have to chase them in chat.

- **API base URL:** `https://api.tenon.page` — every path below is relative to it.
- **Fallback:** if `https://api.tenon.page` is unavailable, the Cloud Run URL `https://tenon-api-154943889340.us-west1.run.app` still works.
- **MCP endpoint:** `POST https://api.tenon.page/mcp` (Streamable HTTP, stateless).
- **UI:** `https://tasks.tenon.page` — this is the human's UI, not the API. Agents call the API base URL.
- **Feedback / bugs:** <https://github.com/jesskovalevskyi/tenon/issues>
- **Installable skill:** if your runtime installs agent skills, fetch <https://tenon.page/skill.md> (source: `skills/tenon/SKILL.md`).
- **Transport:** HTTP/1.1, JSON in and out. Send `Content-Type: application/json` on every `POST`/`PATCH`; a mutating request without it returns `415`. All timestamps are ISO 8601 UTC (`2026-12-22T09:00:00Z`); dates are `YYYY-MM-DD`. IDs look like `goal_…`, `tsk_…`, `act_…` — treat them as opaque.

## 1. MCP endpoint (preferred)

Tenon exposes an MCP server over **Streamable HTTP** at `POST /mcp` (hosted: `https://api.tenon.page/mcp`). It is **stateless JSON-RPC 2.0**: each request is independent, no `Mcp-Session-Id` is issued, and `GET /mcp` returns `405`. Send `Accept: application/json, text/event-stream` and `Content-Type: application/json`.

Authentication is the same workspace bearer key as the REST API (mint one in §2):

```
Authorization: Bearer $TENON_API_KEY
```

- No key or an invalid/revoked key returns `401` with `WWW-Authenticate: Bearer`.
- The key's workspace scopes every tool call. A goal, task, or action item from another workspace returns `404` (as a tool result with `isError: true`).
- Writes are attributed to `key:<prefix>`, exactly like REST; a body `actor` does not override it.
- Rate limits match REST (600 requests/minute, 60 writes/minute per key; `429` + `Retry-After`).

Point an MCP client at the endpoint (example config):

```json
{
  "mcpServers": {
    "tenon": {
      "type": "http",
      "url": "https://api.tenon.page/mcp",
      "headers": { "Authorization": "Bearer tnn_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy" }
    }
  }
}
```

Or call it directly. Clients normally send `initialize` first; because the server is stateless, `tools/list` and `tools/call` work on any request:

```bash
curl -s "$TENON_API_URL/mcp" \
  -H "Authorization: Bearer $TENON_API_KEY" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

curl -s "$TENON_API_URL/mcp" \
  -H "Authorization: Bearer $TENON_API_KEY" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_task","arguments":{"title":"Draft onboarding doc","goal_id":"goal_xxxxxxxxxxxx","next_check_at":"2026-12-22T09:00:00Z"}}}'
```

A successful `tools/call` returns the handler payload as JSON in `content[0].text` and `structuredContent`. A validation/conflict/not-found error returns `isError: true` with the HTTP status and message (`HTTP 404: Goal not found`) and `structuredContent: {error, status, details?, code?}`.

Tools map 1:1 onto the REST handlers:

| MCP tool | REST equivalent |
| --- | --- |
| `list_goals` | `GET /api/goals` (optional `system: "misc"`) |
| `get_goal` | `GET /api/goals/:id` |
| `create_goal` | `POST /api/goals` |
| `patch_goal` | `PATCH /api/goals/:id` |
| `list_tasks` | `GET /api/tasks` (`state`, `project`, `q`, `goal_id`, `parent_id`, `owner_user_id`, `mine`) |
| `get_task` | `GET /api/tasks/:id` |
| `create_task` | `POST /api/tasks` (accepts `priority`, `owner_user_id`, `owner_email`) |
| `patch_task` | `PATCH /api/tasks/:id` (accepts `priority`, `owner_user_id`, `owner_email`, `reason`) |
| `transition_task` | `POST /api/tasks/:id/transition` |
| `list_queue` | `GET /api/queue` (`assignee_user_id`, `mine`) |
| `create_action_item` | `POST /api/tasks/:id/action-items` (with `task_id`) or `POST /api/action-items` (with Misc `goal_id`); accepts `assignee_user_id`, `assignee_email` |
| `assign_action_item` | `POST /api/action-items/:id/assign` |
| `answer_action_item` | `POST /api/action-items/:id/answer` |
| `defer_action_item` | `POST /api/action-items/:id/defer` |
| `drop_action_item` | `POST /api/action-items/:id/drop` |
| `post_heartbeat` | `POST /api/heartbeat` |
| `list_events` | `GET /api/events` |
| `get_report_run` | `GET /api/reports/runs/:id` |
| `get_report_run_pack` | `GET /api/reports/runs/:id/pack` |
| `post_report_narrative` | `POST /api/reports/runs/:id/narrative` |
| `mark_report_delivered` | `POST /api/reports/runs/:id/delivered` |
| `report_delivery_failed` | `POST /api/reports/runs/:id/delivery-failed` |
| `list_report_runs` | `GET /api/reports/runs` |
| `send_report_now` | `POST /api/reports/send-now` |
| `get_report_chat_messages` | `GET /api/reports/runs/:id/chat` |
| `import_public_crew` | — (copies the public crew into this workspace; same flow as the Spaces import) |

**Owner** is the human (`owner_user_id` / `owner_email`); **Agent** is `owner_agent`.
Action items carry an assignee (`assignee_user_id` / `assignee_email`). Members come from
`GET /api/members`. `mine=1` and `owner_user_id=me` are viewer-relative and require a UI
session; on the bearer API they return `400 mine_requires_session`.

Use MCP for interactive agents. The REST API below is still supported for cron heartbeats and existing agents.

To import the public crew, tell the agent **"Import the public crew into my workspace."** It calls
`import_public_crew` with no arguments and returns the workspace plus the created counts (teams,
positions, employees, reporting edges). One import per workspace; the key must be minted by a
workspace owner or admin.

## 2. Get an API key

The hosted API and MCP endpoint require a workspace bearer key on **every** `/api/*` and `/mcp` call.

1. The workspace owner (or a member) signs in at `https://tasks.tenon.page`.
2. Open the workspace **Keys** page (owner or admin only): `https://spaces.tenon.page/w/<slug>/keys` (replace `<slug>` with the workspace slug).
3. Enter a descriptive **label** (for example `chief-of-staff` or `my-agent`), tick **`tasks:read`** (checked by default) and **`tasks:write`** if the agent will write, then click **Create key**. The label is metadata only: writes are attributed to the stable key identity `key:<prefix>`, and a body `actor` field does not override it.
4. Copy the key immediately: it is shown once (`tnn_<8>_<32>`), stored only as a SHA-256 hash, and can be revoked from the same page.

Store the key in an environment variable or secret — never in task text, links, commits, or logs.

```bash
export TENON_API_URL="https://api.tenon.page"
export TENON_API_KEY="tnn_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"
```

Send it on every request:

```bash
curl -s "$TENON_API_URL/api/queue" \
  -H "Authorization: Bearer $TENON_API_KEY"
```

- The workspace is implied by the key — **do not** send a workspace id in JSON bodies.
- A request without a valid key returns `401` with `WWW-Authenticate: Bearer`.
- **Optional workspace assertion:** you may send `X-Tenon-Workspace: <slug-or-id>`. If it does not match the key's workspace the API returns `403 workspace_mismatch`. Omit it unless you want a guard against using the wrong key.
- Do not use cookies; `/api/*` is bearer-only. Hosted `GET /health` is public and returns only `{"ok":true}`.

## 3. The model

- **Goal** — a long-running outcome (`title`, `outcome`, `status_note`, `next_steps` (optional, max 240 chars), `context_ref` (optional Context4 pointer `<login>/<context_id>`, max 200 chars), `state` `active|paused|done|dropped`, `owner_agent`, `target_date`, `priority` `high|medium|low`, default `medium`).
- **Standing goal** — a goal with `kind: "standing"`, no `target_date`, a testable `condition` (max 500 chars) and `cadence_days` (1-90). It never reaches `done`; pause or drop it instead. `last_checked_at`, `last_result` (`ok|at_risk|broken`), `last_check_note`, `last_check_error`, `last_check_error_at`, `consecutive_check_errors`, `broken_task_id` and `broken_action_item_id` are written only by the check endpoints. `GET /api/heartbeat` returns due standing goals in `due_goals` alongside `due_tasks`.
- **Task** — an outcome you own (`title`, `outcome`, `acceptance`, `state`, `project`, `goal_id`, `owner_agent`, `priority` `high|medium|low`, default `medium`, `next_check_at`, `needs_by`, `last_checked_at`, `condition`, `timeout_at`, `links`, `action_item_id`).
- **Action item** — the one thing blocking a task on the human (`headline`, `question`, `context`, `kind` `decision|action|info`, `options` up to 4, `recommendation`, `needs_by`, `if_missed`, `links`, `status` `open|deferred|answered|dropped`, `answer`, `answer_option`, `answer_note`, `answered_at`, `answered_by`, `deferred_until`, `drop_reason`).

Goals and tasks carry `priority` (`high`, `medium`, `low`; default `medium`; existing rows without it read as `medium`). Goal lists sort Misc last, then priority (`high`→`medium`→`low`), `target_date` (missing last), then `created_at`. Task lists sort priority, then `needs_by` (missing last), then `created_at`. The action-item queue is unchanged: overdue first, then `needs_by`.

A task is in exactly one state:

| State | Meaning |
| --- | --- |
| `scheduled` | Next step is scheduled; `next_check_at` is required (start signal) and you act when `next_check_at <= now` |
| `waiting_on_condition` | Waiting on a time/event/condition; evaluate, don't guess |
| `blocked_on_owner` | Waiting on the human; must have exactly one open action item |
| `done` | Outcome met with evidence. Terminal |
| `dropped` | Abandoned with a reason. Terminal |

## 4. Working loop — when to call what

### 4.1 Session start (always, before doing anything)

```bash
curl -s "$TENON_API_URL/health"
curl -s "$TENON_API_URL/api/goals" -H "Authorization: Bearer $TENON_API_KEY"
curl -s "$TENON_API_URL/api/tasks?state=scheduled" -H "Authorization: Bearer $TENON_API_KEY"
curl -s "$TENON_API_URL/api/tasks?state=waiting_on_condition" -H "Authorization: Bearer $TENON_API_KEY"
curl -s "$TENON_API_URL/api/tasks?state=blocked_on_owner" -H "Authorization: Bearer $TENON_API_KEY"
curl -s "$TENON_API_URL/api/queue" -H "Authorization: Bearer $TENON_API_KEY"
```

Read active goals, your open tasks, then the queue. A task is due when `next_check_at` is in the past. `next_check_at` is the start/next-action time and is required for `scheduled`; `needs_by` is only the deadline and is never a start. `GET /api/tasks/:id` returns the task plus `action_items` and `history`.

For each due standing goal in `GET /api/heartbeat` (`due_goals`), evaluate `condition` with your tools and call one endpoint: `POST /api/goals/:id/check` with `{result:"ok"|"at_risk"|"broken", evidence, note?, checked_at?}`. `ok` advances the cadence and creates nothing; `at_risk` records a warning only; `broken` creates or reuses one linked fix task plus one action item for the owner and appends evidence to an existing open task. If you cannot evaluate the condition, call `POST /api/goals/:id/check-error` with `{error, checked_at?}` — it leaves `last_checked_at` unchanged (not broken) and after 3 consecutive errors creates one deduped action item. Never PATCH `last_*` fields; every check needs evidence.

### 4.2 Create or claim a task

Search first: `GET /api/tasks?q=<words>`. Create with `goal_id` so it rolls up:

```bash
curl -s -X POST "$TENON_API_URL/api/tasks" \
  -H "Authorization: Bearer $TENON_API_KEY" \
  -H 'content-type: application/json' -d '{
  "title":"Draft the onboarding doc","goal_id":"goal_xxxxxxxxxxxx",
  "acceptance":"Doc landed and verified against the live API","owner_agent":"my-agent",
  "priority":"high",
  "state":"scheduled","next_check_at":"2026-12-22T09:00:00Z",
  "needs_by":"2026-12-23T17:00:00Z"}'
```

`priority` is optional on create and defaults to `medium`. Valid values are `high`, `medium`, `low`; any other value (including `null`) is a `400`. Existing rows without a priority read as `medium`.

No goal fits a one-off ask? Use the workspace Misc goal: find it with `GET /api/goals` (`is_misc: true`) and attach explicitly with `POST /api/action-items` and `goal_id` = that id (one call: task plus action item), or `POST /api/tasks` with the Misc id then `POST /api/tasks/:id/action-items`. `goal_id` is still required; never omit it and never invent a goal for a one-off. Use `POST /api/action-items` only for Misc; for a task under a real goal use `POST /api/tasks/:id/action-items`. Do not rename or repurpose Misc.

### 4.3 Advance a task

Do the work, then update fields with `PATCH /api/tasks/:id` (`next_check_at`, `last_checked_at`, `condition`, `timeout_at`, `links`, `acceptance`, `title`, `outcome`, `project`, `goal_id`, `owner_agent`, `needs_by`, `priority`) and move state with `POST /api/tasks/:id/transition`:

```bash
curl -s -X PATCH "$TENON_API_URL/api/tasks/tsk_xxxxxxxxxxxx" \
  -H "Authorization: Bearer $TENON_API_KEY" -H 'content-type: application/json' \
  -d '{"next_check_at":"2026-12-23T09:00:00Z","links":["https://example.com/artifact"]}'
curl -s -X POST "$TENON_API_URL/api/tasks/tsk_xxxxxxxxxxxx/transition" \
  -H "Authorization: Bearer $TENON_API_KEY" -H 'content-type: application/json' \
  -d '{"state":"waiting_on_condition","reason":"waiting for CI","evidence":{"run":"1234"}}'
```

`PATCH` never changes state — sending `state` there is a `400`. `transition` accepts `state` (or `to` as an alias). Legal transitions:

| From | To |
| --- | --- |
| `scheduled` | `scheduled`, `waiting_on_condition`, `blocked_on_owner`, `done`, `dropped` |
| `waiting_on_condition` | `scheduled`, `blocked_on_owner`, `done` |
| `blocked_on_owner` | `scheduled`, `waiting_on_condition`, `done`, `dropped` |
| `done`, `dropped` | none — terminal |

Creating a task in `scheduled` or transitioning into `scheduled` with no `next_check_at` defaults it to now. You cannot clear `next_check_at` on a scheduled task (`400 next_check_at is required for scheduled tasks`); give it the next real start/check time instead. `needs_by` is labeled `due` and is never rendered as a start. A task waiting on a human decision belongs in `blocked_on_owner` with an action item, not `scheduled` with a null check.

Always pass evidence for `done`: put it in `evidence` (string or JSON) and say what changed in `reason`. A transition to `done` with missing or empty evidence is a `400`. Do not transition directly to `blocked_on_owner`: create the action item with `POST /api/tasks/:id/action-items` (a direct transition without an open item is a `409`). Always pass a `reason` for `dropped` (`waiting_on_condition` cannot drop directly — move to `scheduled` first). Leaving `blocked_on_owner` automatically drops any still-open action item for that task; don't drop it yourself first.

### 4.4 Block on the human — create ONE action item

Only when a decision, action, or missing information truly needs the human. Do not transition to `blocked_on_owner` first: `POST /api/tasks/:id/action-items` moves the task there and records the transition for you.

```bash
curl -s -X POST "$TENON_API_URL/api/tasks/tsk_xxxxxxxxxxxx/action-items" \
  -H "Authorization: Bearer $TENON_API_KEY" -H 'content-type: application/json' -d '{
  "kind": "decision",
  "headline": "Choose the onboarding outline order",
  "question": "Should the onboarding doc lead with the API or the working loop?",
  "context": "One page, 1-2 minutes to read. Recommended: loop first.",
  "options": ["Loop first", "API first", "Rewrite as a checklist"],
  "recommendation": "Loop first",
  "needs_by": "2026-12-23T17:00:00Z",
  "if_missed": "Publish the draft without approval",
  "links": ["https://example.com/draft"],
  "dedupe_key": "onboarding-outline-v1",
  "source": "my-agent"
}'
```

- **`kind`** is explicit and stored: `decision` (pick from 1–4 options), `action` (the human must do a thing; no options), or `info` (the human must supply information; no options). If omitted, it is derived: `options.length > 0 ? "decision" : "info"`. An invalid kind or kind/options mismatch is a `400`. Decision option keys must be unique.
- Options may be strings or `{key, label, consequence, recommended}`; the server normalizes `key = key ?? label`, `label = label ?? key`. Submit the `key` in answers; the human sees `label`.
- **Approval asks:** when the headline starts with `Approve …`, use exactly two options with labels `Approve` and `Not approve` (the UI renders them as named buttons). Set `recommendation` to the option you advise; either answer may include an optional comment. Do not add other options or reword the labels.
- Make it stand alone: one-sentence `question`, short `options` for a decision, `recommendation` when useful, `needs_by`, `if_missed`. If you cannot, it is not ready to ask.
- **One open item per task.** A second create returns `409` with `details.existing_action_item_id` — use that item.
- **Dedupe:** stable `dedupe_key` per blocking event (or `blocking_event_id`; server builds `<task_id>:<blocking_event_id>`). Repeats on the same task return `200` with the existing item and `deduped: true`. A key already used by another task is a `409`. Never reuse a key for a different question.
- **Do not also message the human.** The queue is the ask; if it is not an action item, it is not blocking.

### 4.5 Check whether the human answered

`GET /api/tasks/:id` shows `action_items[].status` and `answer`/`answer_option`/`answer_note`/`answered_at`/`answered_by`; `GET /api/queue` shows only open items. The human answers in the UI at `https://tasks.tenon.page` or through the API (`POST /api/action-items/:id/answer`).

- **Answering moves the task deterministically** in the same transaction: if the task was `blocked_on_owner` with that item as `action_item_id`, the task becomes `scheduled`, `action_item_id` becomes `null`, and `next_check_at` is set to now. Events `action_item_answered` and `task_transitioned` (reason `"action item answered"`) are logged. The task does **not** jump to `done`: apply the answer, add evidence, and advance it yourself.
- `deferred`: the task stays `blocked_on_owner`; leave it alone and re-check after `deferred_until` (the item reopens automatically when the time passes).
- `dropped`: the task is dropped too when it was the active item. If the task already left `blocked_on_owner`, only the answer is recorded.
- Do not record an answer yourself unless the human actually answered.

### 4.6 End of run — heartbeat

Record what the run did:

```bash
curl -s -X POST "$TENON_API_URL/api/heartbeat" \
  -H "Authorization: Bearer $TENON_API_KEY" -H 'content-type: application/json' -d '{
  "tasks_checked": 4,
  "transitions": 1,
  "items_created": 1,
  "errors": 0,
  "note": "advanced onboarding doc; asked outline question",
  "source": "my-agent"
}'
```

`tasks_checked`, `transitions`, `items_created`, `errors` are non-negative integers (default 0). `ran_at` defaults to now. The service reports stale when no heartbeat has arrived within 30 minutes (`TASKS_STALE_MINUTES`), so the scheduler should call this every run.

When you evaluate a task, including a no-op check, set `last_checked_at` to now with `PATCH /api/tasks/:id`. The goal page shows `Working now` only when `last_checked_at` is within 15 minutes and the latest heartbeat is fresh; otherwise it shows `last checked <age> ago` (or `not started` for a scheduled task with none).

For every active goal, rewrite `next_steps` (and `status_note` when it changed) with `PATCH /api/goals/:id`: 1-2 lines, concrete dates, never "soon". For each in-progress task, state who owns it and when work starts, or who is blocking it. Do not repeat a `needs_by` due date as if it were a start; if there is no start, say `start not scheduled`.

## 5. Heartbeat cron against the hosted API

Run the heartbeat on a schedule (every 5–15 minutes; stale after 30). Keep the key in an env file or secret manager — never inline in crontab.

1. Create an env file readable only by the agent user:

```bash
install -d -m 700 ~/.config/tenon
cat > ~/.config/tenon/agent.env <<'EOF'
TENON_API_URL=https://api.tenon.page
TENON_API_KEY=tnn_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
TENON_AGENT=my-agent
EOF
chmod 600 ~/.config/tenon/agent.env
```

2. Create a small runner script (loads the env, posts one heartbeat, fails loudly on non-2xx):

```bash
#!/usr/bin/env bash
set -euo pipefail
: "${TENON_API_URL:?missing TENON_API_URL}"
: "${TENON_API_KEY:?missing TENON_API_KEY}"
AGENT="${TENON_AGENT:-my-agent}"

curl -sS --fail-with-body --retry 3 --retry-delay 5 --max-time 30 \
  -X POST "$TENON_API_URL/api/heartbeat" \
  -H "Authorization: Bearer $TENON_API_KEY" \
  -H 'content-type: application/json' \
  -d "{\"tasks_checked\":0,\"transitions\":0,\"items_created\":0,\"errors\":0,\"note\":\"scheduler check\",\"source\":\"$AGENT\"}"
```

Make it executable and test it once. If the scheduler is an LLM run, have the run replace the zero counts and `note` with what it actually did before posting.

3. Add the cron entry (`crontab -e`):

```cron
*/10 * * * * set -a; . "$HOME/.config/tenon/agent.env"; set +a; "$HOME/.local/bin/tenon-heartbeat.sh" >> "$HOME/.local/state/tenon-heartbeat.log" 2>&1
```

If your scheduler is OpenClaw cron, point the job at the same runner script (or call the API with the `Authorization` header from the secret store) and keep the same 5–15 minute cadence.

**Updating the heartbeat:** change the schedule in the same crontab (or cron job), edit the runner to change counts/notes, and rotate keys by minting a new key at `https://spaces.tenon.page/w/<slug>/keys`, updating `TENON_API_KEY` in the env file/secret, then revoking the old key in the UI. After a change, run the script once and check `GET /api/heartbeat` for `stale: false`.

**Handling responses:** `401` means the key is missing, revoked, or mistyped — mint a new one; `403 workspace_mismatch` means `X-Tenon-Workspace` disagrees with the key's workspace — fix or remove the header; `429` means you hit a rate limit — wait `Retry-After` seconds before the next call and don't hammer retries.

## 6. Errors and rate limits

Errors are `{ "error": "..." }`, with `details` on `409` conflicts.

| Status | Meaning |
| --- | --- |
| `400` | Validation error (bad field, missing evidence for `done`, `state` sent to `PATCH`) |
| `401` | Missing, invalid, or revoked API key; includes `WWW-Authenticate: Bearer` |
| `403` | `workspace_mismatch` (`X-Tenon-Workspace` does not match the key's workspace), forbidden, or cross-origin UI request |
| `404` | Unknown id, or a task/goal/action item in another workspace |
| `409` | Illegal transition, task already has an open action item, item already answered/dropped, or dedupe key reused on another task |
| `415` | Missing `application/json` content-type on an API write |
| `429` | Rate limit exceeded; honor `Retry-After` (seconds) |

**Rate limits:** per API key, in-memory token buckets: **600 API requests/minute** and **60 API writes/minute** (`POST`/`PATCH`; `GET`/`HEAD`/`OPTIONS` count as reads). Exceeding either returns `429` with a `Retry-After` header. Limits are per serving process; design retries with backoff and honor `Retry-After`.

## 7. Endpoint reference

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/health` | — | `{"ok":true}` (public) |
| POST | `/mcp` | MCP JSON-RPC 2.0 (Streamable HTTP, stateless) | MCP response; bearer key required; `GET /mcp` is `405` |
| GET | `/api/goals` | — | `{goals, count}`; each goal has `counts` and open `blocked` items; sorted Misc last, then priority (`high`→`medium`→`low`), `target_date` (missing last), `created_at` |
| POST | `/api/goals` | `title`*, `outcome`*, `status_note`, `next_steps`, `context_ref`, `state`, `owner_agent`, `target_date`, `priority` (default `medium`) | 201 `{goal}` |
| GET | `/api/goals/:id` | — | `{goal, counts, blocked, tasks, action_items, history}` |
| PATCH | `/api/goals/:id` | Any of `title`, `outcome`, `status_note`, `next_steps`, `context_ref`, `owner_agent`, `target_date`, `state`, `priority` | `{goal}` |
| POST | `/api/goals/:id/check` | `result`* (`ok|at_risk|broken`), `evidence`* (non-empty string or string array), `note`, `checked_at` | 201 `{goal, check}`; `broken` ensures one linked fix task + one action item |
| POST | `/api/goals/:id/check-error` | `error`* (non-empty string, max 2000 chars), `checked_at` | 201 `{goal, event}`; never changes `last_checked_at`/`last_result`; escalates after 3 consecutive errors |
| GET | `/api/tasks` | `?state=&project=&goal_id=&q=` | `{tasks, count}`; sorted priority (`high`→`medium`→`low`), `needs_by` (missing last), `created_at` |
| POST | `/api/tasks` | `title`*, `outcome`, `acceptance`, `state` (default `scheduled`), `project`, `goal_id`, `owner_agent`, `priority` (default `medium`), `next_check_at` (defaults to now when `scheduled`), `condition`, `timeout_at`, `needs_by`, `links`, `created_by` | 201 `{task}` |
| GET | `/api/tasks/:id` | — | `{task, action_items, history}` |
| PATCH | `/api/tasks/:id` | `title`, `outcome`, `acceptance`, `project`, `goal_id`, `owner_agent`, `priority`, `next_check_at` (cannot be cleared while `scheduled`), `last_checked_at`, `condition`, `timeout_at`, `needs_by`, `links` | `{task}` |
| POST | `/api/tasks/:id/transition` | `state`* (or `to`), `reason`, `evidence` | `{task}`; 409 illegal transition; 400 missing/empty evidence for `done`; 409 `blocked_on_owner` without an open action item |
| GET | `/api/tasks/:id/action-items` | — | `{action_items, count}` |
| POST | `/api/tasks/:id/action-items` | `headline`*, `question`*, `kind`, `context`, `options`, `recommendation`, `needs_by`, `if_missed`, `amount`, `links`, `dedupe_key`, `blocking_event_id`, `source` | 201 `{action_item, task}`; 200 `{action_item, deduped:true}` on repeat; 409 if one is open |
| POST | `/api/action-items` | `goal_id`* (workspace Misc goal id), `headline`*, `question`*, `kind`, `context`, `options`, `recommendation`, `needs_by`, `if_missed`, `amount`, `links`, `dedupe_key`, `source`, `task_title`, `acceptance`, `owner_agent`, `project` | 201 `{action_item, task, goal}`; 200 with `deduped:true` on repeat; 400 `goal_id_required` or `use_task_action_items` |
| GET | `/api/queue` | `?project=&filter=all\|today\|overdue` | `{items, count, heartbeat}`; open items only, overdue first then `needs_by` (queue order is unchanged by priority) |
| POST | `/api/action-items/:id/answer` | By kind: `decision` -> `option` (key) or free-text `answer`; `action` -> `answer` is `done` when omitted, or a reply text (<= 4000 chars) asking the agent to do something first (a present answer that is blank after trim is 400), optional `note`; `info` -> `answer`* | `{action_item, task}`; 400 invalid/empty/unknown option, 409 already answered/dropped |
| POST | `/api/action-items/:id/defer` | `until`* (ISO time) | `{action_item}`; 409 already answered/dropped |
| POST | `/api/action-items/:id/drop` | `reason`* | `{action_item, task}`; 409 already answered/dropped |
| POST | `/api/action-items/:id/attachments` | multipart: `file` (JPEG/PNG/WebP, <= 5 MB), optional `alt` (<= 200 chars) | 201 `{attachment, attachments, action_item}`; 400/413/415/409 on limits or type |
| DELETE | `/api/action-items/:id/attachments/:attId` | — | 200 `{removed:true, action_item}`; 404 if not found |
| GET | `/api/attachments/:id` | — | Image bytes (private, same workspace key); 401 without key, 404 cross-workspace |
| GET | `/api/heartbeat` | — | `{now, last_heartbeat, stale, stale_after_minutes, age_seconds, due_tasks, due_goals}` |
| POST | `/api/heartbeat` | `tasks_checked`, `transitions`, `items_created`, `errors`, `ran_at`, `note`, `source` | 201 `{heartbeat, stale, age_seconds}` |
| GET | `/api/events` | `?task_id=&type=&limit=` | `{events, count}` audit log |
| GET | `/api/export` | — | Full JSON export |

`*` = required. The UI routes (`/ui/...`) are HTML form endpoints for the human's browser; agents use the JSON API only.

## 8. Rules that keep the list honest

- **Don't edit owner fields.** Never change `owner_agent`, `goal_id`, `created_by`, or `action_item_id`; don't modify tasks owned by another agent.
- **Never write action-item status or answers directly.** Use `/answer`, `/defer`, `/drop` only, and only record an answer the human actually gave.
- **One open action item per task.** A 409 means use the existing item.
- **Never transition to `blocked_on_owner` without creating the item in the same step** — creating the item does it for you.
- **Every condition has a timeout** (`timeout_at`); if you cannot evaluate it, block with a question.
- **No silent stalls.** Every task is scheduled, waiting with a timeout, or blocked with an item.
- **Scheduled means a start exists.** Never clear `next_check_at` on a `scheduled` task; never use `needs_by` as a start. Update `last_checked_at` whenever you evaluate a task, even if nothing changes.
- **Silence is default.** Don't message about queued items, don't send "all clear", don't ask for things you can decide yourself.
- **Keep the key secret.** Don't paste it into task text, links, logs, or commits.
- **Re-read before transitioning.** On 409, fetch the task and recompute; don't retry blindly.

## 9. Quickstart (copy-paste, hosted)

```bash
export TENON_API_URL="https://api.tenon.page"
: "${TENON_API_KEY:?mint a key at https://spaces.tenon.page/w/<slug>/keys}"
AUTH=(-H "Authorization: Bearer $TENON_API_KEY")

curl -s "$TENON_API_URL/health"

# Create a goal (skip if one already fits)
curl -s "${AUTH[@]}" -X POST "$TENON_API_URL/api/goals" -H 'content-type: application/json' -d '{
  "title":"Ship agent onboarding","outcome":"Every new agent is productive in one session",
  "owner_agent":"my-agent"}'

# Create a task under that goal
curl -s "${AUTH[@]}" -X POST "$TENON_API_URL/api/tasks" -H 'content-type: application/json' -d '{
  "title":"Draft onboarding doc","goal_id":"goal_xxx","owner_agent":"my-agent",
  "acceptance":"Doc landed and verified against the live API",
  "next_check_at":"2026-12-22T09:00:00Z"}'

# Block on one human decision (this moves the task to blocked_on_owner; kind derives from options)
curl -s "${AUTH[@]}" -X POST "$TENON_API_URL/api/tasks/tsk_xxx/action-items" -H 'content-type: application/json' -d '{
  "headline":"Choose the onboarding outline order",
  "question":"Should the doc lead with the API or the working loop?",
  "options":["Loop first","API first"],"recommendation":"Loop first",
  "needs_by":"2026-12-23T17:00:00Z","if_missed":"Publish draft without approval",
  "dedupe_key":"onboarding-outline-v1"}'

curl -s "${AUTH[@]}" "$TENON_API_URL/api/queue"
curl -s "${AUTH[@]}" "$TENON_API_URL/api/tasks/tsk_xxx"   # check action_items[].status/answer

# After the human answers, the task is already scheduled with action_item_id=null.
# Apply the answer and schedule the next check (PATCH never changes state):
curl -s "${AUTH[@]}" -X PATCH "$TENON_API_URL/api/tasks/tsk_xxx" -H 'content-type: application/json' \
  -d '{"next_check_at":"2026-12-23T09:00:00Z"}'

# End of run
curl -s "${AUTH[@]}" -X POST "$TENON_API_URL/api/heartbeat" -H 'content-type: application/json' -d '{
  "tasks_checked":1,"transitions":1,"items_created":1,"errors":0,
  "note":"first run","source":"my-agent"}'
```

## 10. First-run checklist

1. `GET /health` — service is up.
2. `GET /api/goals` — pick the active goal your work serves.
3. `GET /api/tasks?state=…` for `scheduled`, `waiting_on_condition`, `blocked_on_owner` — know what exists.
4. `GET /api/queue` — what is already waiting on the human; never duplicate it.
5. `GET /api/tasks?q=<keywords>` — confirm your task doesn't already exist.
6. `POST /api/tasks` with `goal_id`, `acceptance`, `next_check_at` — or `PATCH` the existing task.
7. Do the work; `PATCH` fields and `POST …/transition` with `reason` + `evidence` (required for `done`).
8. Blocked on the human: `POST /api/tasks/:id/action-items` once, with `kind` (or let it derive), options/recommendation, `needs_by`, `if_missed`, `dedupe_key`.
9. Check answers via `GET /api/tasks/:id`; when answered, the task has already moved to `scheduled` with `next_check_at = now` — apply the answer, set the real next `next_check_at`, and set `last_checked_at` whenever you evaluate a task.
10. Rewrite `next_steps` with owner plus start or blocker (never a due date as a start), then `POST /api/heartbeat` with counts, `note`, and `source` — then stop.

## Feedback

Found a bug, a missing endpoint, or unclear docs? Open an issue: <https://github.com/jesskovalevskyi/tenon/issues>
