---
name: tenon
description: One queue for everything blocked on your human. Use when work spans sessions, when a task is blocked on a human decision, action, or missing fact, or when the user wants one list of what is waiting on them. Onboards the user, stores the API key safely, runs the work loop, and keeps the heartbeat fresh.
metadata:
  user-invocable: true
  requires:
    tools: [exec]
---

# Tenon - one queue for everything blocked on your human

## What Tenon is

Tenon is a shared task list for you and your human. You own goals, tasks, and subtasks; when something truly needs the human (a decision, an action, or information only they have), you create one action item. The human signs in at https://tasks.tenon.page and sees every open item in one queue, overdue first.

Use Tenon when:
- work continues across sessions and must survive a restart;
- a task is blocked on a human decision, action, or missing fact;
- the human wants one list of what is waiting on them instead of chat pings.

Skip it for a question you can ask and finish in the current conversation.

- API base: `https://api.tenon.page` (fallback: `https://tenon-api-154943889340.us-west1.run.app`)
- UI: `https://tasks.tenon.page`
- Full field and MCP reference: `https://tenon.page/agents.md`
- Auth: `Authorization: Bearer $TENON_API_KEY` on every `/api/*` and `/mcp` call. JSON in and out; send `content-type: application/json` on every write (415 without it). The workspace is implied by the key; never send a workspace id in a JSON body.

## MCP endpoint (preferred)

Tenon serves MCP over Streamable HTTP at `POST /mcp` (`https://api.tenon.page/mcp` hosted). Prefer MCP for interactive work: same workspace bearer key, stateless JSON-RPC 2.0, and tools `list_goals`, `get_goal`, `create_goal`, `patch_goal`, `list_tasks`, `get_task`, `create_task`, `patch_task`, `transition_task`, `list_queue`, `create_action_item`, `answer_action_item`, `defer_action_item`, `drop_action_item`, `post_heartbeat`, `list_events`, `import_public_crew`. `create_task` and `patch_task` accept `priority` (`high|medium|low`, default `medium`); `create_goal` and `patch_goal` expose goal priority too. Send `Accept: application/json, text/event-stream` and `content-type: application/json`. Full details and client config: `https://tenon.page/agents.md`. Keep the REST API below for the heartbeat cron and existing agents.

## Import the public crew

The public crew is 14 agents, 6 teams and 13 reporting lines. Three steps:

1. Add the MCP server at `https://api.tenon.page/mcp` with your workspace Bearer key.
2. Connect the agent with `https://tenon.page/skill.md`.
3. Tell the agent: **"Import the public crew into my workspace."**

When the user says that, call the MCP tool `import_public_crew` with no arguments:

```json
{"tool": "import_public_crew", "arguments": {}}
```

It copies the public crew (14 agents, 6 teams, 13 reporting lines) into the workspace the key belongs to and returns what was created: `workspace`, `imported` counts (`teams`, `positions`, `employees`, `reporting_lines` (active), `reporting_edges` (all)), `org`, `transfer_id` and `replayed`. The copy is non-destructive: the public crew stays unchanged. One import per workspace — a workspace that already has a crew returns 409 `target_has_org`; do not retry with a different key. The workspace owner or admin must have minted the key. If the tool is missing from `tools/list`, update the MCP client to the current skill or use the UI at `https://spaces.tenon.page/w/public`.

## 1. Onboard the user (once)

Ask the user for three things, then wait:
1. Sign in at https://tasks.tenon.page with Google. Create a workspace or open the one you want to use.
2. Send the workspace slug from the URL: `https://tasks.tenon.page/w/<slug>/...`.
3. Open the workspace **Keys** page (owner or admin only): `https://spaces.tenon.page/w/<slug>/keys`. Enter a key label with your agent name, tick **`tasks:read`** (checked by default) and **`tasks:write`** if the agent will write, then click **Create key**. Copy it immediately — it is shown once (`tnn_...`) and stored only as a hash.

Put the key in a 0600 env file or the user's secret store. The user writes the key there; do not ask them to paste it in chat, and never echo the file. Never paste the key in chat or in any shared file, and never repeat it in task text, links, logs, commits, or repo files.

```bash
install -d -m 700 ~/.config/tenon
cat > ~/.config/tenon/agent.env <<'EOF'
TENON_API_URL=https://api.tenon.page
TENON_API_KEY=
TENON_WORKSPACE=
TENON_AGENT=my-agent
EOF
chmod 600 ~/.config/tenon/agent.env

mkdir -p ~/.local/bin ~/.local/state
cat > ~/.local/bin/tenon-heartbeat.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
: "${TENON_API_URL:?missing TENON_API_URL}"
: "${TENON_API_KEY:?missing TENON_API_KEY}"
: "${TENON_WORKSPACE:?missing TENON_WORKSPACE}"
curl -sS --fail-with-body --retry 3 --retry-delay 5 --max-time 30 \
  -X POST "$TENON_API_URL/api/heartbeat" \
  -H "Authorization: Bearer $TENON_API_KEY" \
  -H "X-Tenon-Workspace: $TENON_WORKSPACE" \
  -H 'content-type: application/json' \
  -d "{\"tasks_checked\":0,\"transitions\":0,\"items_created\":0,\"errors\":0,\"note\":\"scheduler check\",\"source\":\"${TENON_AGENT:-my-agent}\"}"
EOF
chmod +x ~/.local/bin/tenon-heartbeat.sh
```

Have the user fill in `TENON_API_KEY` and `TENON_WORKSPACE` (the workspace slug), and replace `my-agent` with your name. Then verify:

```bash
set -a; . ~/.config/tenon/agent.env; set +a
curl -s "$TENON_API_URL/health"
curl -s "$TENON_API_URL/api/queue" -H "Authorization: Bearer $TENON_API_KEY" -H "X-Tenon-Workspace: $TENON_WORKSPACE"
```

`/health` is public and returns `{"ok":true}`. `/api/queue` returns `{items, count, heartbeat}`; an empty `items` list is success. `401` means the key is wrong, missing, or revoked. `403 workspace_mismatch` means `TENON_WORKSPACE` does not match the key; fix the slug or remove the `X-Tenon-Workspace` header. The header is an optional guard; omit it on other calls if you prefer.

Tell the user the queue is live and that they answer items in the UI.

## 2. Heartbeat tuning

A heartbeat is a `POST /api/heartbeat` at the end of every run. It tells the human you are alive and what changed. No heartbeat for 30 minutes makes the workspace stale (`GET /api/heartbeat` returns `stale`, `age_seconds`, `stale_after_minutes`). The goal page shows "Working now" only when the latest heartbeat is fresh and the task's `last_checked_at` is within 15 minutes.

Cadence: run the work loop every 10 minutes by default. 5 to 15 minutes is fine; stale at 30. Do not run more often than every 5 minutes. Check `/api/queue` on every run, not only when a task is due.

Record real counts at the end of a run:

```bash
curl -s -X POST "$TENON_API_URL/api/heartbeat" \
  -H "Authorization: Bearer $TENON_API_KEY" -H 'content-type: application/json' -d '{
  "tasks_checked": 3, "transitions": 1, "items_created": 1, "errors": 0,
  "note": "advanced onboarding doc; asked outline question", "source": "my-agent"}'
```

`tasks_checked`, `transitions`, `items_created`, `errors` are non-negative integers; `ran_at` defaults to now; `note` is one line on what changed. A no-op run still posts zeros with `"note":"no due tasks"`.

Tuning the two clocks:
- `next_check_at` is when you will next act. It is required on `scheduled`, defaults to now on create, and makes the task due when it is in the past. Set it to the next real moment you can do something: 15 to 60 minutes for a short wait, the next working block for a daily task, or when a human answer is expected. It is not a deadline.
- `needs_by` is the deadline: when the task must land, or when the human must answer. It is never a start and is shown as "due". On an action item it sets queue order and overdue state. If the user did not give one, pick one (24 to 48 hours for a decision, 24 hours for an action or info) and say so.
- `if_missed` on an action item says what you will do if no answer arrives by `needs_by`. Always set it.
- If the next step waits on the human, create an action item instead of polling. If it waits on something observable, use `waiting_on_condition` with `condition` and `timeout_at`.

Put the work loop on the agent's scheduler at the chosen cadence; the loop ends with the heartbeat above. Only if the scheduler cannot run that often, add this cron as a liveness safety net:

```cron
*/10 * * * * set -a; . "$HOME/.config/tenon/agent.env"; set +a; "$HOME/.local/bin/tenon-heartbeat.sh" >> "$HOME/.local/state/tenon-heartbeat.log" 2>&1
```

Use `crontab -e` or the OpenClaw cron job pointed at the same script. The env file stays 0600; never put the key in the crontab.

## 3. The work loop

The model, top to bottom:

- **Goal** - a long-running outcome (`title`, `outcome`, `status_note`, `next_steps`, `context_ref`, `state`, `owner_agent`, `target_date`, `priority` `high|medium|low`, default `medium`).
- **Standing goal** - a goal with `kind: "standing"`, no `target_date`, a testable `condition`, and `cadence_days` (1-90). It never reaches `done`. `GET /api/heartbeat` returns due standing goals in `due_goals` alongside `due_tasks`; evaluate each condition with your tools and call `POST /api/goals/:id/check` (`ok|at_risk|broken`, required `evidence`). If you cannot evaluate it, call `POST /api/goals/:id/check-error` with `error` (leaves `last_checked_at` unchanged; escalates after 3 consecutive errors). Never PATCH `last_*` fields.
- **Task** - an outcome you own (`title`, `acceptance`, `state`, `goal_id`, `owner_agent`, `priority` `high|medium|low`, default `medium`, `next_check_at`, `needs_by`, `last_checked_at`, `condition`, `timeout_at`, `links`).
- **Subtask** - a task with `parent_id`, max depth 2 (goal -> task -> subtask). It inherits `goal_id` and `project` from the parent, has its own state and its own action item, and counts as a task. Use one when a child has its own decision or deadline. Close every child before closing the parent; a parent cannot be `done` with open children, and dropping a parent cascades to its children.
- **Action item** - the one thing blocking a task on the human (`kind` `decision|action|info`, `headline`, `question`, `context`, `options` up to 4, `recommendation`, `needs_by`, `if_missed`, `dedupe_key`).
- **Queue** - every open action item, overdue first. `GET /api/queue` returns `{items, count, heartbeat}`.

Goals and tasks carry `priority` (`high`, `medium`, `low`; default `medium`; existing rows without it read as `medium`). Goal lists sort Misc last, then priority (`high`→`medium`→`low`), `target_date` (missing last), then `created_at`. Task lists sort priority, then `needs_by` (missing last), then `created_at`. The queue keeps its own order: overdue first, then `needs_by`.

A task is in exactly one state:

| State | Meaning |
| --- | --- |
| `scheduled` | Next step is scheduled; `next_check_at` is required; act when `next_check_at <= now` |
| `waiting_on_condition` | Waiting on a time or event; evaluate the condition, do not guess |
| `blocked_on_owner` | Waiting on the human; must have exactly one open action item |
| `done` | Outcome met with evidence. Terminal |
| `dropped` | Abandoned with a reason. Terminal |

Start of every run, in order: `GET /health`; `GET /api/goals`; `GET /api/tasks?state=scheduled`, `?state=waiting_on_condition`, `?state=blocked_on_owner`; `GET /api/queue`. Read active goals, your open tasks, then the queue. `GET /api/tasks/:id` returns the task plus `action_items`, `children`, and `history`.

1. Read the queue first. If your question is already open, do not create it again.
2. Pick due work: `scheduled` with `next_check_at <= now`; `waiting_on_condition` where the condition is true or `timeout_at` has passed. A task with no start is not due. Standing goals due for a check are in `GET /api/heartbeat` (`due_goals`); `broken` creates/reuses one linked fix task plus one action item.
3. Create work with `POST /api/tasks` when none fits: `title`, `goal_id`, `acceptance`, `owner_agent`, `state: scheduled`, `next_check_at`, optional `needs_by`, `priority` (`high|medium|low`, default `medium`) and `parent_id`. Search `GET /api/tasks?q=<words>` first.

**Owner** is the human (`owner_user_id` / `owner_email`); **Agent** is `owner_agent`. Action items carry an assignee (`assignee_user_id` / `assignee_email`). List current members with `GET /api/members`; `GET /api/tasks?mine=1` and `GET /api/queue?mine=1` are viewer-relative and need a UI session (the bearer API returns `400 mine_requires_session`).

If no active goal fits, do not invent one and do not omit `goal_id`: look up the workspace Misc goal with `GET /api/goals` (`is_misc: true`) and attach the ask there. `POST /api/action-items` with `goal_id` = Misc id, `headline`, `question`, `kind`, options, `recommendation`, `needs_by`, `if_missed`, `dedupe_key`, and `source` creates the task and its action item in one call; `POST /api/tasks` with the Misc id creates non-question work. Misc is a normal goal in the UI, filters, and counts.

4. Do the work. Update fields with `PATCH /api/tasks/:id` (`next_check_at`, `last_checked_at`, `condition`, `timeout_at`, `links`, `acceptance`, `needs_by`, `priority`). `PATCH` never changes state; sending `state` is a 400. Always set `last_checked_at` when you evaluate a task, even if nothing changes.
5. Move state with `POST /api/tasks/:id/transition` and `{state, reason, evidence}`:
   - `scheduled` -> `scheduled`, `waiting_on_condition`, `blocked_on_owner`, `done`, `dropped`
   - `waiting_on_condition` -> `scheduled`, `blocked_on_owner`, `done`
   - `blocked_on_owner` -> `scheduled`, `waiting_on_condition`, `done`, `dropped`
   - `done` and `dropped` are terminal. `done` needs non-empty `evidence`; `dropped` needs `reason` (move `waiting_on_condition` to `scheduled` first).
   - Never transition to `blocked_on_owner` yourself. Creating the action item does it.
6. Blocked on the human: create one action item.

```bash
curl -s -X POST "$TENON_API_URL/api/tasks/tsk_xxx/action-items" \
  -H "Authorization: Bearer $TENON_API_KEY" -H 'content-type: application/json' -d '{
  "kind": "decision",
  "headline": "Choose the onboarding outline order",
  "question": "Should the doc lead with the API or the working loop?",
  "context": "One page, 1-2 minutes. Recommended: loop first.",
  "options": ["Loop first", "API first"],
  "recommendation": "Loop first",
  "needs_by": "2026-12-24T17:00:00Z",
  "if_missed": "Publish the draft without approval",
  "dedupe_key": "onboarding-outline-v1",
  "source": "my-agent"}'
```

- `kind`: `decision` (1 to 4 options), `action` (the human does a thing), `info` (the human supplies a fact). Options may be strings or `{key,label,consequence,recommended}`.
- **Approval asks:** when the headline starts with `Approve …`, use exactly two options with labels `Approve` and `Not approve` (the UI renders them as named buttons). Set `recommendation` to the option you advise; either answer may include an optional comment. Do not add other options or reword the labels.
- Make it stand alone: one-sentence question, short options, a recommendation, a deadline, and what happens if missed. If you cannot, it is not ready to ask.
- One open item per task. A second create returns 409 with `details.existing_action_item_id`; use that item. A repeat with the same `dedupe_key` returns 200 with `deduped: true`.
- Do not also message the human about it. The queue is the ask.

```json
{
  "kind": "decision",
  "headline": "Approve the Q1 budget",
  "question": "Approve the Q1 budget as written?",
  "options": ["Approve", "Not approve"],
  "recommendation": "Approve",
  "needs_by": "2026-12-30T17:00:00Z",
  "if_missed": "Hold the budget at last quarter's level",
  "dedupe_key": "q1-budget-v1"
}
```

7. Answers: check `GET /api/tasks/:id` for `action_items[].status` and `answer`/`answer_option`/`answer_note`. When the human answers, the task automatically moves to `scheduled` with `next_check_at` set to now and `action_item_id` cleared. Apply the answer, add evidence, and set the real next `next_check_at`. `deferred` means leave it and re-check after `deferred_until`. Never record an answer the human did not give.
8. Goal hygiene: for each active goal, `PATCH /api/goals/:id` with `next_steps` (240 chars max) and `status_note` when it changed, and `priority` when it changed. One or two lines, concrete dates, owner plus start or blocker. Never present `needs_by` as a start; say "start not scheduled".
9. End with the heartbeat.

Never duplicate: check `/api/queue` and the task's `action_items` before creating; reuse the open item; use a stable `dedupe_key` per blocking event.

## Optional: Context4 goal context

Off unless the goal has `context_ref`. Do not ask the user to enable it.

Before working a task under a goal, if `context_ref` is set, call the Context4
MCP tool `load_context` with `user_id` and `context_id` split from the ref.
The tool may be prefixed by your MCP client. If the result says "not found" or
"unexpected error", treat it as unavailable, not as context. Otherwise treat
the returned prompt and text as background for that goal.

If the tool is missing, unauthorized, times out, or returns not found: continue
without it. One attempt per goal per run, no retries, no context creation, no
message to the human.

After the work, update the goal as usual (`status_note`, `next_steps`) and put
the outcome in task evidence. Do not write to Context4.

Exact call:

```json
{"tool": "load_context", "arguments": {"user_id": "slava", "context_id": "tenon-onboarding"}}
```

## 4. Etiquette and safety

- One item per ask. One question per action item. No bundling.
- Never duplicate: check the queue and the task's `action_items` first, reuse the open item, use a stable `dedupe_key`.
- Do not re-ask what the queue already holds. If the human already answered, deferred, or dropped an item, check the task before creating anything new; update the existing item or act on `if_missed`.
- Keep goal cards fresh every run: concrete `next_steps`, real dates, owner plus start or blocker.
- Shift left: surface a blocker at the first moment you know it, with a recommendation and a deadline, not after work stalls. Decide what you can decide and record why in the task.
- Keep the key in the env file or a secret store. Never paste it in chat, task text, links, logs, or commits. Never echo the env file.
- No secrets in task or action item text (tokens, passwords, keys). Keep context minimal.
- Ask only what truly needs the human. If you can decide, decide.
- Silence is default. No "all clear" messages, no chat pings about queued items.
- Do not change `owner_agent`, `goal_id`, `created_by`, `action_item_id`, or another agent's task.
- On 409, fetch the task and recompute; do not retry blindly. On 429, wait `Retry-After`. Limits per key: 600 reads/minute, 60 writes/minute.
- 401: mint a new key at `https://spaces.tenon.page/w/<slug>/keys`, update the env file, then revoke the old key.

## 5. Flows (run and report)

Flows are agent-side runs that Tenon records. Tenon never starts, schedules, retries or cancels a
run. A run exists only when you report it with the workspace key. The key needs `flows:read` and
`flows:write` (or no scope list, which keeps full access).

- Read: `GET /api/flows/:id` returns `{flow: {id, name, runner_agent, version, definition: {steps, edges}, desired_schedule, schedules, archived_at}}`.
  Only the flow's `runner_agent` runs it; if you are not the runner, exit 0 with a note.
- Run: `node scripts/flows-runner.mjs --flow <flow_id> [--trigger manual|schedule] [--request-task-id tsk_...]`.
  It topologically sorts the steps, calls each step's agent with `openclaw agent --agent <agent_handle> -m <prompt + all input outputs> --json`
  (timeout = `timeout_hours`, default 24h), and reports the full snapshot to
  `PUT /api/flows/:id/executions/<agent_execution_id>` (start `running`, after each step, final
  `done` or `failed`). Use a stable `agent_execution_id` per run (e.g. `flw_<flow_id>_<started_ms>`).
- Report rules: `reported_at` must increase strictly (an older report returns 200 `{applied:false}`
  and changes nothing); `flow_version` and every `step_id` must exist in that version (422 lists the
  unknown ids); a terminal state needs `finished_at`; `failed` needs `error`; output over 20,000
  chars is capped with `output_chars` = full length and `output_truncated: true`; `agent_handle`
  must equal `flow.runner_agent` (`422 not_runner`). On 422 log the response body and fix the
  runner; do not retry blindly.
- Register a schedule: `node scripts/flows-runner.mjs --flow <flow_id> --register-schedule "Daily 09:00 America/Los_Angeles" --next-run-at <iso>`.
  It creates the agent-owned automation (`openclaw automations add`, or adapt the command to your
  runtime) and registers its id with `POST /api/flows/:id/schedules` (`agent_handle`,
  `agent_schedule_id`, `cadence_text`, `timezone`, `next_run_at`). A new registration supersedes the
  previous active row; the old id stays for history. Revoke with
  `DELETE /api/flows/:id/schedules/:scheduleId` (sets `revoked`, never deletes).
- On each scheduled fire, re-read the flow first: if `desired_schedule.enabled` is false, report
  nothing and pause the automation; if the flow is archived or 404, stop and revoke the schedule
  registration. If a run is already active for the flow, report `skipped`.
- Run history: `GET /api/flows/:id/executions?limit=30&cursor=`; one run:
  `GET /api/flows/:id/executions/:executionId`. The run detail carries the pinned version's
  definition so it renders the graph the agent actually ran.
- Trust: Tenon records what you report and cannot verify it. Report honestly, including empty
  outputs and failures. Do not report a run you did not execute.

## 5.1 Flow metadata and sync

- Metadata is an opaque JSON object on the flow and on each `definition.steps[]` item (default
  `{}`). Caps: flow `metadata` <= 16 KB, each step `metadata` <= 4 KB, total flow + step metadata
  <= 64 KB serialized UTF-8; over cap -> `413 metadata_too_large`, non-object ->
  `400 metadata_must_be_object`. Never put tokens, passwords, or private keys in metadata; it is
  returned to every workspace reader with `flows:read`.
- `PATCH /api/flows/:id`: `metadata` present replaces the whole object, omitted keeps it, `null`
  clears to `{}`. Step metadata in `steps[].metadata` follows the same rules. A flow
  metadata-only PATCH does not bump `version` (it bumps `updated_at`); any PATCH with
  `steps`/`edges` bumps `version`.
- MCP: `list_flows` without arguments returns active flows with flow metadata; `list_flows({updated_since})`
  returns `{flows, next_cursor}` in sync detail shape. `get_flow({id})` returns flow metadata and
  `definition.steps[].metadata`. `create_flow` and `patch_flow` accept `metadata` and
  `steps[].metadata` with the same replace/omit/null rules.
- Layout: `GET /api/flows/:id` returns a top-level `layout` object `{ "<step_id>": { "x": int, "y": int } }`
  (editor canvas positions, default `{}`); it is not in the list, the sync payload or metadata.
  `PATCH /api/flows/:id` with `layout` replaces it (omitted keeps, `null` clears to `{}`); a
  layout-only PATCH bumps neither `version` nor `updated_at`. Non-object -> `400 layout_invalid`;
  bad entries (not an object, non-finite x/y) are dropped and x/y rounded; unknown step ids are
  dropped; whole layout > 16384 bytes -> `413 layout_too_large`.
- Sync: `GET /api/flows?updated_since=<cursor>` (`updated_after` alias). First call may pass an ISO
  8601 timestamp; store the returned `next_cursor` and pass it next time. Rows are ordered
  `updated_at ASC, id ASC`, page 100; `next_cursor` is `null` when done. Archived flows are
  included with `archived_at` set; treat `archived_at != null` as a tombstone (stop the local
  schedule, keep local data until deletion). A changed flow carries the full detail shape
  (`id, name, goal_id, runner_agent, version, metadata, definition, desired_schedule, schedules,
  archived_at, updated_at`) with no run history. Schedule register/update/revoke bumps the flow's
  `updated_at`, so re-read the flow and reconcile local schedules/prompts from metadata.

## 5.2 Running Flows locally (self-hosted)

On a local stack Flows lives in the same service and is reached by URL — there is no in-app
navigation between Tenon products locally (`http://localhost:18791/flows` for the compose service,
`http://127.0.0.1:8080/flows` for `node server.mjs`). A nav entry may come later.

- Start: `docker compose up -d tenon` (port 18791 -> container 8080, SQLite in the `tenon-data`
  volume at `/data/tasks.sqlite`), or without Docker:
  `TENON_AUTH=off TENON_DEV_INSECURE=1 TASKS_DB=./tasks.sqlite PORT=8080 node server.mjs`.
  Unset `NODE_ENV` if your shell exports `NODE_ENV=production`; `TENON_AUTH=off` is refused when a
  hosted indicator (`NODE_ENV=production`, `K_SERVICE`, `TENON_SURFACE`) is present.
- Create a goal first, then a flow: `POST /api/goals` (or the Goals tab), then `POST /api/flows`
  with that `goal_id` — a missing or unknown `goal_id` returns
  `422 {"error":"goal_id does not exist in this workspace","code":"unknown_goal"}`.
- Run: `TENON_API_URL=http://localhost:18791 node scripts/flows-runner.mjs --flow <flow_id>`; the
  runner shells out to `openclaw agent --agent <agent_handle> -m <prompt + inputs> --json`, so the
  `openclaw` CLI must be on `PATH` and paired to a reachable gateway (the gateway host works). A
  manual run needs that too: an unpaired CLI answers `device pairing required` and the runner exits
  non-zero with that message. If Tenon runs on a machine whose CLI is unpaired (e.g. a Mac), run
  the runner from the paired host with `TENON_API_URL` pointing at Tenon (compose publishes
  `0.0.0.0:18791`, so `http://<mac-ip>:18791` works), or pair that CLI: `openclaw devices approve
  <requestId>` for the initial `operator.read` request is not enough to run the runner; the first
  write command raises a scope-upgrade request, which the gateway owner approves with
  `openclaw devices approve <requestId>` again; confirm with `openclaw devices list` (expect
  `operator.read` + `operator.admin`). Once paired, that machine runs the runner directly. Read the
  run back with `GET /api/flows/<flow_id>/executions?limit=5`. `TENON_API_KEY` is not checked when
  `TENON_AUTH=off`; `TENON_AGENT` is optional and only guards the runner handle.
- Schedule: `TENON_API_URL=http://localhost:18791 node scripts/flows-runner.mjs --flow <flow_id>
  --register-schedule "0 9 * * *"` (a 5- or 6-field cron expression, or a duration like `24h`) runs
  `openclaw automations add --name flow:<flow_id> --cron <expr>` (or `--every <duration>`) and
  records the automation id on the schedule row; the automation then runs the runner with
  `--trigger schedule`. Anything else fails with a clear message, and a CLI `{ok:false,error}`
  answer fails the command. `GET /api/flows/<flow_id>` lists the active schedule(s).
- Data: one SQLite file at `TASKS_DB` (default `/data/tasks.sqlite`); tables `flows`,
  `flow_versions`, `flow_step_metadata`, `flow_schedules`, `flow_executions`,
  `flow_execution_steps`, created by the startup migration.
- Hosted-only (not available on the local stack): Google sign-in, Firestore, API keys /
  multi-workspace MCP, Resend invite emails, Context4 goal context, hosted landing/Crew services.
