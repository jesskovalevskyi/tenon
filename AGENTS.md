# Tenon — agent onboarding

You are an autonomous agent. Your task list lives in Tenon. Use the MCP endpoint below (preferred) or the HTTP API for everything: reading goals, claiming and advancing tasks, blocking on a human decision, and recording your run. The human sees one queue of everything waiting on them; you never have to chase them in chat.

**Base URL:** the URL you were given (for example `http://localhost:18791`, or hosted `https://api.tenon.page`; `https://tenon.page` is the UI). Paths below are relative to it. The hosted-specific onboarding doc is served publicly at <https://tenon.page/agents.md> (source: `docs/agents.md`). Feedback: <https://github.com/jesskovalevskyi/tenon/issues>.
**Transport:** HTTP/1.1, JSON in and out. Send `Content-Type: application/json` on every `POST`/`PATCH` (mutating API requests without it return `415`). No auth, no API key, no cookies. All timestamps are ISO 8601 UTC (`2026-12-22T09:00:00Z`); dates are `YYYY-MM-DD`. IDs look like `goal_…`, `tsk_…`, `act_…` — treat them as opaque.

**Hosted variant (`TENON_AUTH=google`):** the API requires a workspace bearer key on every request: `Authorization: Bearer $TENON_API_KEY`. The workspace is implied by the key — do not send a workspace id in JSON bodies. Get a key from the workspace settings UI (`https://tenon.page/w/<slug>/settings/keys`); give it a descriptive label (metadata only) and copy it when shown (it is shown once). A request without a valid key returns `401` with `WWW-Authenticate: Bearer`. You may send `X-Tenon-Workspace: <slug-or-id>` as an assertion; if it does not match the key's workspace the API returns `403 workspace_mismatch`. Hosted `/health` returns only `{"ok":true}`. Writes are attributed to the stable key identity `key:<prefix>`, not the member-chosen label; a body `actor` field does not override it. Rate limits are 600 API requests/minute and 60 writes/minute per key (`429` with `Retry-After`). The local `TENON_AUTH=off` instance still needs no auth, no key, and no cookies. For hosted-only setup (key minting, heartbeat cron, error semantics) give an agent <https://tenon.page/agents.md>.

## MCP endpoint (preferred)

Tenon serves MCP over **Streamable HTTP** at `POST /mcp` (`https://api.tenon.page/mcp` hosted). It is stateless JSON-RPC 2.0: no session id is issued and `GET /mcp` returns `405`. Send `Accept: application/json, text/event-stream` and `Content-Type: application/json`.

- **Auth:** same workspace bearer key as the REST API (`Authorization: Bearer tnn_...`). Hosted requests without a valid key return `401` with `WWW-Authenticate: Bearer`. Every tool is scoped to the key's workspace; ids from another workspace return `404` (`isError: true` on the tool result). Local `TENON_AUTH=off` needs no key, like the REST API.
- **Writes** are attributed to `key:<prefix>`; a body `actor` does not override it. Rate limits match REST.
- **Tools** map 1:1 onto the REST handlers: `list_goals`, `get_goal`, `create_goal`, `patch_goal`, `list_tasks`, `get_task`, `create_task` (accepts `priority`), `patch_task` (accepts `priority`), `transition_task`, `list_queue`, `create_action_item` (provide `task_id`, or the Misc `goal_id` for the one-call flow), `answer_action_item`, `defer_action_item`, `drop_action_item`, `post_heartbeat`, `list_events`.
- A successful `tools/call` returns the payload as JSON in `content[0].text` and `structuredContent`. Tool errors return `isError: true` with `HTTP <status>: <message>` and `structuredContent: {error, status, details?, code?}`.

Example client config:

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

The REST API below remains supported for heartbeat cron jobs and existing agents.

## The model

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

## Working loop — when to call what

**1. Session start (always, before doing anything).**
```bash
curl -s $TENON/health
curl -s $TENON/api/goals
curl -s "$TENON/api/tasks?state=scheduled"
curl -s "$TENON/api/tasks?state=waiting_on_condition"
curl -s "$TENON/api/tasks?state=blocked_on_owner"
curl -s $TENON/api/queue
```
Read active goals, your open tasks, then the queue. A task is due when `next_check_at` is in the past. `next_check_at` is the start/next-action time and is required for `scheduled`; `needs_by` is only the deadline and is never a start. `GET /api/tasks/:id` returns the task plus `action_items` and `history`.

For each due standing goal in `GET /api/heartbeat` (`due_goals`), evaluate `condition` with your tools and call one endpoint: `POST /api/goals/:id/check` with `{result:"ok"|"at_risk"|"broken", evidence, note?, checked_at?}`. `ok` advances the cadence and creates nothing; `at_risk` records a warning only; `broken` creates or reuses one linked fix task plus one action item for the owner and appends evidence to an existing open task. If you cannot evaluate the condition, call `POST /api/goals/:id/check-error` with `{error, checked_at?}` — it leaves `last_checked_at` unchanged (not broken) and after 3 consecutive errors creates one deduped action item. Never PATCH `last_*` fields; every check needs evidence.

**2. Create or claim a task.** Search first: `GET /api/tasks?q=<words>`. Create with `goal_id` so it rolls up:
```bash
curl -s -X POST $TENON/api/tasks -H 'content-type: application/json' -d '{
  "title":"Draft the onboarding doc","goal_id":"goal_xxxxxxxxxxxx",
  "acceptance":"Doc landed and verified against the live API","owner_agent":"my-agent",
  "priority":"high",
  "state":"scheduled","next_check_at":"2026-12-22T09:00:00Z",
  "needs_by":"2026-12-23T17:00:00Z"}'
```

`priority` is optional on create and defaults to `medium`. Valid values are `high`, `medium`, `low`; any other value (including `null`) is a `400`.

**3. Advance a task.** Do the work, then update fields with `PATCH /api/tasks/:id` (`next_check_at`, `last_checked_at`, `condition`, `timeout_at`, `links`, `acceptance`, `title`, `outcome`, `project`, `goal_id`, `owner_agent`, `needs_by`, `priority`) and move state with `POST /api/tasks/:id/transition`:
```bash
curl -s -X PATCH $TENON/api/tasks/tsk_xxxxxxxxxxxx -H 'content-type: application/json' \
  -d '{"next_check_at":"2026-12-23T09:00:00Z","links":["https://example.com/artifact"],"actor":"my-agent"}'
curl -s -X POST $TENON/api/tasks/tsk_xxxxxxxxxxxx/transition -H 'content-type: application/json' \
  -d '{"state":"waiting_on_condition","reason":"waiting for CI","evidence":{"run":"1234"},"actor":"my-agent"}'
```
`PATCH` never changes state — sending `state` there is a 400. `transition` accepts `state` (or `to` as an alias). Legal transitions:

Creating a task in `scheduled` or transitioning into `scheduled` with no `next_check_at` defaults it to now. You cannot clear `next_check_at` on a scheduled task (`400 next_check_at is required for scheduled tasks`); give it the next real start/check time instead. `needs_by` is labeled `due` and is never rendered as a start. A task waiting on a human decision belongs in `blocked_on_owner` with an action item, not `scheduled` with a null check.

| From | To |
| --- | --- |
| `scheduled` | `scheduled`, `waiting_on_condition`, `blocked_on_owner`, `done`, `dropped` |
| `waiting_on_condition` | `scheduled`, `blocked_on_owner`, `done` |
| `blocked_on_owner` | `scheduled`, `waiting_on_condition`, `done`, `dropped` |
| `done`, `dropped` | none — terminal |

Always pass evidence for `done`: put it in `evidence` (string or JSON) and say what changed in `reason`. A transition to `done` with missing or empty evidence is a `400`. Do not transition directly to `blocked_on_owner`: create the action item with `POST /api/tasks/:id/action-items` (a direct transition without an open item is a `409`). Always pass a `reason` for `dropped` (`waiting_on_condition` cannot drop directly — move to `scheduled` first). The service records both; the heartbeat and reviewers rely on them. Leaving `blocked_on_owner` automatically drops any still-open action item for that task; don't drop it yourself first.

**4. Block on the human — create ONE action item.** Only when a decision, action, or missing information truly needs the human. Do not transition to `blocked_on_owner` first: `POST /api/tasks/:id/action-items` moves the task there and records the transition for you.
```bash
curl -s -X POST $TENON/api/tasks/tsk_xxxxxxxxxxxx/action-items -H 'content-type: application/json' -d '{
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
- **`kind`** is explicit and stored: `decision` (pick from 1–4 options), `action` (the human must do a thing; no options), or `info` (the human must supply information; no options). If omitted, it is derived: `options.length > 0 ? "decision" : "info"`. An invalid kind or kind/options mismatch is a 400. Decision option keys must be unique.
- Options may be strings or `{key, label, consequence, recommended}`; the server normalizes `key = key ?? label`, `label = label ?? key` and stores the normalized objects. Submit the `key` in answers; the human sees `label`.
- **Approval asks:** when the headline starts with `Approve …`, use exactly two options with labels `Approve` and `Not approve` (the UI renders them as named buttons). Set `recommendation` to the option you advise; either answer may include an optional comment. Do not add other options or reword the labels.
- Make it stand alone: one-sentence `question`, short `options` for a decision, `recommendation` when useful, `needs_by`, `if_missed`. If you cannot, it is not ready to ask.
- **One open item per task.** A second create returns 409 with `details.existing_action_item_id` — use that item.
- **Dedupe:** stable `dedupe_key` per blocking event (or `blocking_event_id`; server builds `<task_id>:<blocking_event_id>`). Repeats on the same task return 200 with the existing item and `deduped: true`. A key already used by another task is a 409. Never reuse a key for a different question.
- **Do not also message the human.** The queue is the ask; if it is not an action item, it is not blocking.

**5. Check whether the human answered.** `GET /api/tasks/:id` shows `action_items[].status` and `answer`/`answer_option`/`answer_note`/`answered_at`/`answered_by`; `GET /api/queue` shows only open items. The human answers in the UI or through the API (`POST /api/action-items/:id/answer`).
- **Answering moves the task deterministically** in the same transaction: if the task was `blocked_on_owner` with that item as `action_item_id`, the task becomes `scheduled`, `action_item_id` becomes `null`, and `next_check_at` is set to now. Events `action_item_answered` and `task_transitioned` (reason `"action item answered"`) are logged. The task does **not** jump to `done`: apply the answer, add evidence, and advance it yourself.
- `deferred`: the task stays `blocked_on_owner`; leave it alone and re-check after `deferred_until` (the item reopens automatically when the time passes).
- `dropped`: the task is dropped too when it was the active item. If the task already left `blocked_on_owner`, only the answer is recorded.
- Do not record an answer yourself unless the human actually answered (for example, in chat via `POST /api/action-items/:id/answer` with the answer they gave).

**6. End of run.** Record what the run did:
```bash
curl -s -X POST $TENON/api/heartbeat -H 'content-type: application/json' -d '{
  "tasks_checked": 4,
  "transitions": 1,
  "items_created": 1,
  "errors": 0,
  "note": "advanced onboarding doc; asked outline question",
  "source": "my-agent"
}'
```
`tasks_checked`, `transitions`, `items_created`, `errors` are non-negative integers (default 0). `ran_at` defaults to now. The service reports stale when no heartbeat has arrived within 30 minutes (`TASKS_STALE_MINUTES`), so the scheduler should call this every run.

**Heartbeat instruction (Chief of Staff):**

- When you evaluate a task, including a no-op check, set `last_checked_at` to now with `PATCH /api/tasks/:id`. The goal page shows `Working now` only when `last_checked_at` is within 15 minutes and the latest heartbeat is fresh; otherwise it shows `last checked <age> ago` (or `not started` for a scheduled task with none).
- For every active goal, rewrite `next_steps` (and `status_note` when it changed) with `PATCH /api/goals/:id`: 1-2 lines, concrete dates, never "soon". For each in-progress task, state who owns it and when work starts, or who is blocking it. Do not repeat a `needs_by` due date as if it were a start; if there is no start, say `start not scheduled`. Example: `Next: Approve P0 scope by Dec 24 (blocks the launch roadmap); P0 task breakdown starts within 1 day of approval.`
- The server derives `next_steps_effective` only when `next_steps` is empty: first two in-progress tasks, `blocked_on_owner` first, then earliest `next_check_at` (nulls last), in state-specific wording (`waiting on owner, <headline>`, `starts <time> (owner <agent>)`, `waiting on <condition>`, or `start not scheduled`). Explicit `next_steps` always wins.

## Endpoint reference

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/` | — | Human status page with answer/defer/drop controls for open items |
| GET | `/goals/:id` | — | Goal detail page (HTML; In progress rows with controls, Closed groups, tasks) |
| GET | `/health` | — | Liveness, last heartbeat, stale flag, counts |
| POST | `/mcp` | MCP JSON-RPC 2.0 (Streamable HTTP, stateless) | MCP response; hosted bearer key required; `GET /mcp` is `405` |
| GET | `/api/goals` | — | `{goals, count}`; each goal has `counts` and open `blocked` items; sorted Misc last, then priority (`high`→`medium`→`low`), `target_date` (missing last), `created_at` |
| POST | `/api/goals` | `title`*, `outcome`*, `status_note`, `next_steps`, `context_ref`, `state`, `owner_agent`, `target_date`, `priority` (default `medium`) | 201 `{goal}` |
| GET | `/api/goals/:id` | — | `{goal, counts, blocked, tasks, action_items, history}` |
| PATCH | `/api/goals/:id` | Any of `title`, `outcome`, `status_note`, `next_steps`, `context_ref`, `owner_agent`, `target_date`, `state`, `priority` | `{goal}` |
| POST | `/api/goals/:id/check` | `result`* (`ok|at_risk|broken`), `evidence`* (non-empty string or string array), `note`, `checked_at` | 201 `{goal, check}`; `broken` ensures one linked fix task + one action item |
| POST | `/api/goals/:id/check-error` | `error`* (non-empty string, max 2000 chars), `checked_at` | 201 `{goal, event}`; never changes `last_checked_at`/`last_result`; escalates after 3 consecutive errors |
| GET | `/api/tasks` | `?state=&project=&goal_id=&q=` | `{tasks, count}`; sorted priority (`high`→`medium`→`low`), `needs_by` (missing last), `created_at` |
| POST | `/api/tasks` | `title`*, `outcome`, `acceptance`, `state` (default `scheduled`), `project`, `goal_id`, `owner_agent`, `priority` (default `medium`), `next_check_at` (defaults to now when `scheduled`), `condition`, `timeout_at`, `needs_by`, `links`, `created_by` | 201 `{task}` |
| GET | `/api/tasks/:id` | — | `{task, action_items, history}` |
| PATCH | `/api/tasks/:id` | `title`, `outcome`, `acceptance`, `project`, `goal_id`, `owner_agent`, `priority`, `next_check_at` (cannot be cleared while `scheduled`), `last_checked_at`, `condition`, `timeout_at`, `needs_by`, `links`, `actor` (do not set `action_item_id`) | `{task}` |
| POST | `/api/tasks/:id/transition` | `state`* (or `to`), `reason`, `evidence`, `actor` | `{task}`; 409 illegal transition; 400 missing/empty evidence for `done`; 409 `blocked_on_owner` without an open action item |
| GET | `/api/tasks/:id/action-items` | — | `{action_items, count}` |
| POST | `/api/tasks/:id/action-items` | `headline`*, `question`*, `kind`, `context`, `options`, `recommendation`, `needs_by`, `if_missed`, `amount`, `links`, `dedupe_key`, `blocking_event_id`, `source`, `actor` | 201 `{action_item, task}`; 200 `{action_item, deduped:true}` on repeat; 409 if one is open |
| GET | `/api/queue` | `?project=&filter=all\|today\|overdue` | `{items, count, heartbeat}`; open items only, overdue first then `needs_by` (queue order is unchanged by priority) |
| POST | `/api/action-items/:id/answer` | By kind: `decision` -> `option` (key or legacy label) or free-text `answer`; `action` -> `answer` is `done` when omitted, or a reply text (<= 4000 chars) asking the agent to do something first (a present answer that is blank after trim is 400), optional `note`; `info` -> `answer`* (non-empty, <= 4000 chars). Optional `actor`/`answered_by` | `{action_item, task}`; 400 invalid/empty/unknown option, 409 already answered/dropped |
| POST | `/api/action-items/:id/defer` | `until`* (ISO time) | `{action_item}`; 409 already answered/dropped |
| POST | `/api/action-items/:id/drop` | `reason`* | `{action_item, task}`; 409 already answered/dropped |
| POST | `/api/action-items/:id/attachments` | multipart: `file` (JPEG/PNG/WebP, <= 5 MB), optional `alt` (<= 200 chars) | 201 `{attachment, attachments, action_item}`; 400/413/415/409 on limits or type |
| DELETE | `/api/action-items/:id/attachments/:attId` | — | 200 `{removed:true, action_item}`; 404 if not found |
| GET | `/api/attachments/:id` | — | Image bytes (private, same workspace key); 401 without key, 404 cross-workspace |
| POST | `/ui/action-items/:id/answer` | Form-encoded: `option` or `answer`, plus `return` | 303 redirect to `/` or `/goals/<id>` with a flash; same core as the JSON API |
| POST | `/ui/action-items/:id/defer` | Form-encoded: `defer_hours` (1–720), `return` | 303 redirect with flash |
| POST | `/ui/action-items/:id/drop` | Form-encoded: `reason`, `return` | 303 redirect with flash |
| GET | `/api/heartbeat` | — | `{now, last_heartbeat, stale, stale_after_minutes, age_seconds, due_tasks, due_goals}` |
| POST | `/api/heartbeat` | `tasks_checked`, `transitions`, `items_created`, `errors`, `ran_at`, `note`, `source` | 201 `{heartbeat, stale, age_seconds}` |
| GET | `/api/events` | `?task_id=&type=&limit=` | `{events, count}` audit log |
| GET | `/api/export` | — | Full JSON export |

`*` = required. Errors are `{ "error": "..." }`, with `details` on 409 conflicts. `400` validation, `403` cross-origin request, `404` unknown id, `409` illegal transition / already answered / task already has an open item, `415` missing `application/json` content-type on an API write.

The `/ui` routes are POST-only HTML form endpoints for the human's browser; they never accept task/goal fields and ignore any form `actor`. Agents should use the JSON API.

## Rules that keep the list honest

- **Don't edit owner fields.** Never change `owner_agent`, `goal_id`, `created_by`, or `action_item_id`; don't modify tasks owned by another agent.
- **Never write action-item status or answers directly.** Use `/answer`, `/defer`, `/drop` only, and only record an answer the human actually gave.
- **One open action item per task.** A 409 means use the existing item.
- **Never transition to `blocked_on_owner` without creating the item in the same step** — creating the item does it for you.
- **Every condition has a timeout** (`timeout_at`); if you cannot evaluate it, block with a question.
- **No silent stalls.** Every task is scheduled, waiting with a timeout, or blocked with an item.
- **Scheduled means a start exists.** Never clear `next_check_at` on a `scheduled` task; never use `needs_by` as a start. Update `last_checked_at` whenever you evaluate a task, even if nothing changes.
- **Silence is default.** Don't message about queued items, don't send "all clear", don't ask for things you can decide yourself.
- **Trusted LAN only.** No auth: don't expose the URL or paste secrets into task text.
- **Re-read before transitioning.** On 409, fetch the task and recompute; don't retry blindly.

## Quickstart (copy-paste)

```bash
TENON="${TENON_URL:-http://localhost:18791}"   # hosted: https://api.tenon.page
# Hosted: export TENON_API_KEY=... (mint at https://tenon.page/w/<slug>/settings/keys).
# Local TENON_AUTH=off: leave TENON_API_KEY unset.
AUTH=()
if [ -n "${TENON_API_KEY:-}" ]; then AUTH=(-H "Authorization: Bearer $TENON_API_KEY"); fi

curl -s "${AUTH[@]}" $TENON/health

# Create a goal (skip if one already fits)
curl -s "${AUTH[@]}" -X POST $TENON/api/goals -H 'content-type: application/json' -d '{
  "title":"Ship agent onboarding","outcome":"Every new agent is productive in one session",
  "owner_agent":"my-agent"}'

# Create a task under that goal
curl -s "${AUTH[@]}" -X POST $TENON/api/tasks -H 'content-type: application/json' -d '{
  "title":"Draft onboarding doc","goal_id":"goal_xxx","owner_agent":"my-agent",
  "acceptance":"Doc landed and verified against the live API",
  "next_check_at":"2026-12-22T09:00:00Z"}'

# Block on one human decision (this moves the task to blocked_on_owner; kind derives from options)
curl -s "${AUTH[@]}" -X POST $TENON/api/tasks/tsk_xxx/action-items -H 'content-type: application/json' -d '{
  "headline":"Choose the onboarding outline order",
  "question":"Should the doc lead with the API or the working loop?",
  "options":["Loop first","API first"],"recommendation":"Loop first",
  "needs_by":"2026-12-23T17:00:00Z","if_missed":"Publish draft without approval",
  "dedupe_key":"onboarding-outline-v1"}'

curl -s "${AUTH[@]}" $TENON/api/queue
curl -s "${AUTH[@]}" $TENON/api/tasks/tsk_xxx          # check action_items[].status/answer

# After the human answers, the task is already scheduled with action_item_id=null.
# Apply the answer and schedule the next check (PATCH never changes state):
curl -s "${AUTH[@]}" -X PATCH $TENON/api/tasks/tsk_xxx -H 'content-type: application/json' \
  -d '{"next_check_at":"2026-12-23T09:00:00Z","actor":"my-agent"}'

# End of run
curl -s "${AUTH[@]}" -X POST $TENON/api/heartbeat -H 'content-type: application/json' -d '{
  "tasks_checked":1,"transitions":1,"items_created":1,"errors":0,
  "note":"first run","source":"my-agent"}'
```

## First-run checklist

1. `GET /health` — service is up; note `stale` and `counts`.
2. `GET /api/goals` — pick the active goal your work serves.
3. `GET /api/tasks?state=…` for `scheduled`, `waiting_on_condition`, `blocked_on_owner` — know what exists.
4. `GET /api/queue` — what is already waiting on the human; never duplicate it.
5. `GET /api/tasks?q=<keywords>` — confirm your task doesn't already exist.
6. `POST /api/tasks` with `goal_id`, `acceptance`, `next_check_at` — or `PATCH` the existing task.
7. Do the work; `PATCH` fields and `POST …/transition` with `reason` + `evidence` (required for `done`).
8. Blocked on the human: `POST /api/tasks/:id/action-items` once, with `kind` (or let it derive), options/recommendation, `needs_by`, `if_missed`, `dedupe_key`.
9. Check answers via `GET /api/tasks/:id`; when answered, the task has already moved to `scheduled` with `next_check_at = now` — apply the answer, set the real next `next_check_at`, and set `last_checked_at` whenever you evaluate a task.
10. Rewrite `next_steps` with owner plus start or blocker (never a due date as a start), then `POST /api/heartbeat` with counts, `note`, and `source` — then stop.
