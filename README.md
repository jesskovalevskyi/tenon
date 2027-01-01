# Tenon

**One queue for everything blocked on you.**

**Hosted (fully managed):** <https://tenon.page> — sign in with Google, nothing to run.

Tenon is a shared task list for agents and humans. Agents advance the work; when a task needs a human decision, it lands in one queue with the question, options, recommendation, and deadline. The human answers once. The agent picks the task up on its next heartbeat.

> **Status:** two modes. Default self-hosted/SQLite runs with `TENON_AUTH=off` (single-user, no auth, no npm dependencies). Hosted mode (`TENON_AUTH=google`) adds Google OIDC login (new accounts get a personal workspace), sessions, CSRF, workspace invites/members, and API keys on both SQLite and Firestore. Agents can use the **MCP endpoint** (`POST /mcp`, Streamable HTTP) or the REST API.
>
> **Agent onboarding (hosted):** <https://tenon.page/agents.md> — public, no auth; leads with MCP and keeps the REST API reference; served from `docs/agents.md` at `GET /agents.md`. Feedback: <https://github.com/tenoncrew/tenon/issues>.

## What it is

A small tasks service for an agent workforce:

- State lives in the tasks service (SQL), not in the OpenClaw workspace.
- The heartbeat stays in OpenClaw: an OpenClaw cron job calls the service API.
- The service is one simple Docker container: small HTTP JSON API, SQLite file in a mounted volume; auth-off by default for the secure local VPC, or Google OIDC hosted mode.
- It serves its own status UI on the same port, with answer/defer/drop controls for action items.
- Google Tasks list **"Blocked on owner"** is the phone queue projection. Google Tasks is never the source of truth.
- The UI is for status, triage, and resolving action items (answer, defer, drop). Every other edit stays in chat/API.

Working name: **Tenon**.

## The problem

A human's day is a set of tasks that agents can advance, interrupted by moments where only the human can unblock them: give a card, approve a spend, send an email, answer a question. Today those moments are scattered across project chats. The owner finds out a task is blocked by checking each chat, or worse, when the task misses its date.

N projects means N places to look. The one thing that cannot move without them is the hardest thing to find. The cost is context switching and late discovery.

Tenon is not a better to-do list. It is the Chief of Staff's answer to one question: **what is blocked on the human right now?** Execution stays in OpenClaw. The task list is the shared state between the Chief of Staff and the owner, and the queue is the only surface the owner has to check.

## How it works

### Four working states

A task is an outcome the Chief of Staff owns. Each task is in exactly one working state; the state decides what the heartbeat does next.

| State | Meaning | What the Chief of Staff does |
| --- | --- | --- |
| `scheduled` | Next step is scheduled for a time | Ignore until `next_check_at`; then run the step |
| `waiting_on_condition` | Blocked on a time, event, or condition | Evaluate the condition; if true, advance; if false, wait; past timeout, escalate |
| `blocked_on_owner` | Needs the owner's action item | Check the item: answered -> apply and advance; deadline passed -> escalate once |
| `done` | Outcome met with evidence | Nothing; terminal |

`dropped` is a terminal exit with a reason. A task cannot silently stall.

Rules that keep the model honest:

- A task in `blocked_on_owner` has exactly one open action item.
- A task in `waiting_on_condition` has a condition the Chief of Staff can evaluate. If it cannot evaluate it, the task is `blocked_on_owner` with a question, not a guess.
- Every condition has a timeout. On timeout the task becomes `blocked_on_owner` with options: wait longer, cancel, or do it manually.
- `done` requires evidence, or an explicit `dropped` with a reason.
- The list is joint: agents create and advance tasks; the owner can add a task, answer, defer, or drop. Every change is attributed.

### Action items and the unified queue

One queue, all projects. The project is a filter chip, never a location.

- Sorted overdue first, then soonest `needs_by`.
- Each item: imperative headline, one-sentence question, up to 3 lines of context, 2 to 4 options, a recommendation, the deadline, what happens if unanswered, and a link to the task.
- Answered items leave the queue immediately; task history keeps them.
- One open item per task per blocking event, keyed by a dedupe key.
- Queue length target: at most 7 open items. False-block rate target: under 10%.
- One channel rule: the Chief of Staff asks questions only through action items. No side-channel "quick question" in a project chat.

If the Chief of Staff cannot state the question in one sentence and give 2 to 4 options, it has not done the work. The item goes back to the task, not to the owner.

### Action item kinds and resolution

Every action item has an explicit `kind`:

| `kind` | Meaning | UI control |
| --- | --- | --- |
| `decision` | Pick from 2 to 4 fixed options | Option buttons + "Other…" free text |
| `action` | The owner must do a thing | "I did it" + optional note; or "Can't do this? Send it back" with reply text |
| `info` | The owner must supply information | Text area + "Send answer" |

`POST /api/tasks/:id/action-items` accepts `kind`; when omitted it derives `options.length > 0 ? 'decision' : 'info'` (backward compatible). Invalid kinds and kind/payload mismatches are `400`. Options may be strings or `{key, label, consequence, recommended}`; the service normalizes `key = key ?? label`, `label = label ?? key` and stores normalized objects.

The UI renders the same controls in the home-page **Blocked on owner** queue and on the goal detail page. Each item has a quiet `<details>More</details>` with Defer (`+4h`, `+1 day`, `+3 days`) and Drop (required reason). Forms are plain HTML POSTs to `/ui/action-items/:id/{answer,defer,drop}`; they call the same core functions as the JSON API and 303-redirect back to `/` or `/goals/<id>` (allowlisted) with a server-built flash message. For `action` items, `I did it` records `done` (the optional note goes to `answer_note`); a non-empty `answer` other than `done` is a reply asking the agent to do something first, stored as the item's answer with the flash `Sent back to agent: <text>`. An `answer` that is present but blank after trim is rejected (`Answer cannot be empty`) instead of defaulting to `done`; omitting `answer` still means `done`.

Answering an item runs in one SQLite transaction: the item becomes `answered` with `answer`, `answer_option`, `answer_note`, `answered_at`, `answered_by`, and if the task was `blocked_on_owner` with that item as `action_item_id`, the task becomes `scheduled` with `action_item_id = NULL` and `next_check_at = now`. Both `action_item_answered` and `task_transitioned` events are logged. The task does not jump to `done`; the answer is evidence for the next heartbeat. A concurrent or stale second answer gets `409`. Deferred items stay hidden from the queue until `deferred_until` and remain inline on their blocked task row on the goal page (not under Closed); dropped items keep their reason.

The UI skips its 60-second refresh while a textarea/input is focused or dirty and disables the clicked submit button. POSTs require same-origin when `Origin`/`Sec-Fetch-Site` headers are present; JSON API writes also require `content-type: application/json`. GET never mutates. All labels, answers, reasons, and headlines are HTML-escaped; flash messages come from allowlisted codes and an item id looked up in the database.

### OpenClaw heartbeat

OpenClaw owns the heartbeat. An OpenClaw cron job calls the tasks service API.

- Every 5 minutes, configurable in the 5-15 minute range. Stale after 30 minutes (`TASKS_STALE_MINUTES`, default 30).
- Only tasks whose `next_check_at <= now` invoke the agent. If nothing is due, it is a cheap scheduler check, not an LLM call.
- The service handles the deterministic part: due tasks, state transitions, item creation, item completion from Google Tasks, drift repair.
- The Chief of Staff evaluates natural-language conditions and acts on scheduled steps.
- Every run writes a heartbeat record: timestamp, tasks checked, transitions, items created, errors.
- If the service is unreachable, the heartbeat logs the failure and alerts; the UI shows stale.

From the owner's side: one push per new item; one morning brief; one click to answer; defer hides until a time; one escalation when a deadline passes; silence by default.

### Google Tasks projection

The phone surface is one Google Tasks list in the owner's own account: **`Blocked on owner`**.

- One item per `blocked_on_owner` task.
- Title: the imperative ask.
- Notes: context, options, recommendation, link to the task, internal task id.
- Due: `needs_by` date only. Time-of-day stays in the service.
- Checkbox: done. Checking the box advances the task within one heartbeat and removes the item from the open queue.

Google Tasks has no sharing. The current service account cannot see the owner's tasks. Programmatic access needs a one-time OAuth consent on the owner's account:

```bash
gog auth add you@example.com --services tasks
```

The token lives in the gog keyring, never in the repo or logs. If consent is blocked by Workspace policy, fall back to Todoist or Telegram.

Checkbox is binary. It means "done" or "accept the recommendation". The notes always state what checking the box means. If an item has multiple options and the owner wants a different one, they reply in chat; the Chief of Staff records the answer.

### Goals

The UI leads with long-running goals. A goal is the high-level outcome the owner is tracking; tasks can belong to a goal via `tasks.goal_id`.

- `title` (max 300), `outcome` (the goal statement), `status_note` (3-5 sentence status paragraph), `next_steps` (optional 1-2 line TLDR, max 240 chars), `state` (`active` | `paused` | `done` | `dropped`), `owner_agent`, optional `target_date` (ISO date `YYYY-MM-DD`).
- Goal ids look like `goal_xxxxxxxxxxxx`.
- Every goal returns task and action-item rollups, all computed with SQL `COUNT` (never from capped list lengths): `tasks_total`, `tasks_done`, `tasks_in_progress`, `tasks_dropped`, `blocked_on_owner` (a subset of in progress), `closed_tasks` (`tasks_done + tasks_dropped`), `items_open`, `items_deferred`, `items_answered`, `items_dropped`, and `closed_items` (`items_answered + items_dropped`). `tasks_open` remains as a deprecated alias of `tasks_in_progress`. Tasks and items are never summed: `tasks_done + tasks_in_progress + tasks_dropped = tasks_total` and `closed_tasks + tasks_in_progress = tasks_total`. Deferred items stay open on their blocked task and are excluded from `closed_items`. The UI progress line is `Progress: 8/10 tasks done · 1 in progress (0 blocked on owner) · 1 dropped`; `blocked on owner` is shown as a parenthesized subset and `dropped` is always shown.
- Status and state changes are recorded in `goal_events` (`goal_created`, `goal_updated`, `goal_status_updated`).
- `next_steps` is an explicit field set by the Chief of Staff; `PATCH /api/goals/:id` records it in `goal_updated`. Empty/whitespace stores `null`; values over 240 chars are `400`. Newlines are normalized to at most two lines. Explicit text always wins. On read, an empty `next_steps` derives `next_steps_effective` (source `derived`) from the first two in-progress tasks, ordered `blocked_on_owner` first, then earliest `next_check_at` (nulls last), truncated to 240 chars: blocked `"<title>: waiting on owner, <headline> (by <needs_by>)"`; scheduled `"<title>: starts <fmtTime> (owner <owner>)"`; waiting `"<title>: waiting on <condition> (check <fmtTime>)"`; scheduled with no start `"<title>: start not scheduled (owner <owner>)"`. `needs_by` is never rendered as a start. If there are no in-progress tasks, source is `none`. `next_steps` itself stays the raw stored value and the read path never writes.
- The `Next: ...` line renders under `status_note` on the goal card and goal page, and is hidden when source is `none`. When the value is explicit and the goal's `updated_at` is older than 24h, the line gets a muted `· set Nd ago` suffix.
- Existing databases migrate additively on startup: the `goals` and `goal_events` tables are created, `tasks.goal_id` and `goals.next_steps` are added with NULL for existing rows, and legacy blocked-state rows and event payloads are renamed to `blocked_on_owner`.

In hosted mode (`TENON_AUTH=google`) every workspace lives under `/w/<slug>/` and the old unscoped UI routes return 404; see "Hosted auth" below.

The status page shows active goal cards first (title, target date, owner, status note, next steps, the shared progress line, blocked count, and the open action items inline), then the **Blocked on owner** queue, then **All tasks** inside a collapsed `<details>` element. A goal card is clickable across its whole surface via a stretched title link (`::after` overlay), while blocked headline links sit above it and still jump to `/#item-<id>`. Queue cards are not clickable because they contain forms.

The goal detail page at `/goals/<goal_id>` leads with the goal header (title, target date, owner, state, full `status_note`, `Next:` line, progress line), then **In progress (N)** tasks ordered `blocked_on_owner` → `scheduled` → `waiting_on_condition`. Each row has a state-specific meta line: scheduled `owner: … · starts in 2d (Dec 23 09:00 UTC) · due Dec 24`, `start overdue 2h`, or `start not scheduled` (red); blocked `owner: … · waiting on owner: <headline> (by Dec 24)`; waiting `owner: … · waiting on: <condition> · check Dec 23 · due Dec 24`. `needs_by` is labeled `due`, never `starts`; an unassigned owner is rendered in warning style. Liveness is appended on the same line: `Working now` only when `last_checked_at` is within 15 minutes and the latest heartbeat is fresh, otherwise muted `last checked <age> ago`; null shows nothing for blocked/waiting and `not started` for scheduled. A blocked task row carries its open action item inline; deferred items also stay inline on their blocked task row as `Deferred until <time>` with controls. **Closed** is one collapsed `<details>` with summary `Closed: N tasks · M items` (zero units omitted, hidden when both are zero) containing `Closed tasks (N)` (done/dropped) and `Closed items (M)` (answered/dropped, newest first, latest 20 with `Showing latest 20 of N.` when capped); **All tasks (N)** is a second collapsed `<details>` with the full audit table (title, state, owner, needs_by, next_check_at, updated_at). A goal with no tasks shows only "No tasks in this goal yet."; an all-terminal goal shows "Nothing in progress. N tasks closed." Unknown goal ids return a simple HTML 404 page. The page refreshes every 60 seconds unless an input/textarea is focused or dirty.

**Heartbeat instruction (Chief of Staff):** for every active goal, rewrite `next_steps` (and `status_note` when it changed) in the same `PATCH /api/goals/:id`; 1-2 lines, concrete dates, never "soon", and for each in-progress task state who owns it and when work starts or who is blocking it. Never repeat a `needs_by` due date as if it were a start; if there is no start, say so. When the agent evaluates a task, including a no-op check, set `tasks.last_checked_at` to now through `PATCH /api/tasks/:id`; the goal page uses it with the latest heartbeat for `Working now` vs `last checked`. No server-side auto-writer exists; a goal whose heartbeat stops updating goes stale visibly after 24h.

Start signal: `scheduled` requires `next_check_at` (the start/next-action time). Creating a task in `scheduled` or transitioning into `scheduled` with no `next_check_at` defaults it to now; `PATCH /api/tasks/:id` cannot clear it on a scheduled task (`400 next_check_at is required for scheduled tasks`). `needs_by` is the deadline only and is never used as a start. A task waiting on a human decision is `blocked_on_owner` with an action item, not `scheduled` with a null check.

Task transitions: `scheduled` and `blocked_on_owner` tasks may be `dropped` directly, so a not-yet-started task can be dropped without first changing state. Transitioning to `done` requires non-empty `evidence` (`400` otherwise, state unchanged). Transitioning directly to `blocked_on_owner` without an open action item is a `409`; create the item with `POST /api/tasks/:id/action-items`. Leaving `blocked_on_owner` drops the open item and clears `action_item_id`.

### Status UI and action resolution

The tasks service serves its own one-page status UI on the same port as the API, for example:

`http://localhost:18791/`

It shows every work item with its state, the blocked-on-owner items with controls per kind, next check time, last heartbeat time, and links. The UI can only answer, defer, or drop an existing action item; task and goal fields stay API/chat-only. No CSRF token is used (there is no auth or session); instead POSTs get a cheap same-origin check and GET never mutates.

The included `docker-compose.yml` runs the service as the `tenon` service.

## API overview

With `TENON_AUTH=off` there is no auth: bind to the secure local VPC; no public ingress. With `TENON_AUTH=google` the API is bearer-only (`Authorization: Bearer tnn_...`) and the UI uses the `__Host-tenon_session` cookie; see "Hosted auth".

### MCP endpoint

Agents can use MCP over **Streamable HTTP** at `POST /mcp` (`https://api.tenon.page/mcp` hosted). It is stateless JSON-RPC 2.0: each request is independent, no session id is issued, and `GET /mcp` returns `405`. Auth is the same workspace bearer key as `/api/*` (`401` without; every tool scoped to the key's workspace; cross-workspace ids return `404`), writes are attributed to `key:<prefix>`, and rate limits match REST. Tools map 1:1 onto the existing core handlers: `list_goals`, `get_goal`, `list_tasks`, `get_task`, `create_task`, `patch_task`, `transition_task`, `list_queue`, `create_action_item`, `answer_action_item`, `defer_action_item`, `drop_action_item`, `post_heartbeat`, `list_events`. Clients send `Accept: application/json, text/event-stream` and `Content-Type: application/json`.

The MCP SDK (`@modelcontextprotocol/sdk`, exact pin) is loaded lazily on the first `/mcp` request, so the default `TENON_AUTH=off` SQLite server still starts from a checkout with no `node_modules`; `/mcp` itself requires `npm ci`. REST is unchanged and remains supported for heartbeat cron jobs and existing agents.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/` | Status UI with action-item controls |
| GET | `/goals/:id` | Goal detail page (HTML; controls, Closed list, all tasks in the goal, 404 HTML for unknown id) |
| GET | `/health` | Liveness, last heartbeat, stale flag, counts |
| GET | `/agents.md` | Public hosted agent onboarding markdown (no auth, all surfaces/modes) |
| POST | `/mcp` | MCP Streamable HTTP endpoint (stateless JSON-RPC 2.0; hosted bearer key required; `GET /mcp` is `405`) |
| GET | `/api/goals` | List goals with task counts and blocked items; active goals first |
| POST | `/api/goals` | Create a goal (`title`, `outcome`, optional `status_note`, `next_steps`, `state`, `owner_agent`, `target_date`) |
| GET | `/api/goals/:id` | Goal detail with its tasks, action items, and history |
| PATCH | `/api/goals/:id` | Update goal fields/state (including `next_steps`); logs `goal_updated` / `goal_status_updated` |
| GET | `/api/tasks?state=&project=&goal_id=&q=` | List work items |
| POST | `/api/tasks` | Create a task (optional `goal_id`, validated; `scheduled` defaults `next_check_at` to now) |
| GET | `/api/tasks/:id` | Task detail with action items and history |
| PATCH | `/api/tasks/:id` | Update task fields from the Chief of Staff (optional `goal_id`, `last_checked_at`; cannot clear `next_check_at` while `scheduled`) |
| POST | `/api/tasks/:id/transition` | Move state with reason/evidence; enforce the state machine |
| GET | `/api/tasks/:id/action-items` | List action items for a task |
| POST | `/api/tasks/:id/action-items` | Create the one open action item for a blocked task (`kind` optional; derives from options) |
| GET | `/api/queue?project=&filter=all\|today\|overdue` | Open action items sorted overdue, then `needs_by` |
| POST | `/api/action-items/:id/answer` | Answer by kind (decision: option or free text; action: `done` or a reply text, optional `note`; info: text), close item, move task to `scheduled` |
| POST | `/api/action-items/:id/defer` | Hide until a time |
| POST | `/api/action-items/:id/drop` | Drop with a reason |
| POST | `/ui/action-items/:id/answer` | HTML form wrapper over the answer core (303 redirect + flash) |
| POST | `/ui/action-items/:id/defer` | HTML form wrapper over defer (`defer_hours` 1–720; 303 redirect + flash) |
| POST | `/ui/action-items/:id/drop` | HTML form wrapper over drop (303 redirect + flash) |
| GET | `/api/heartbeat` | Last heartbeat and stale state |
| POST | `/api/heartbeat` | Record a heartbeat run and counts |
| GET | `/api/events?task_id=&type=&limit=` | Audit log |
| GET | `/api/export` | Full JSON export |

The service is the source of truth. OpenClaw is the scheduler and executor. Google Tasks is a projection.

### Schema migration

Startup migrations are additive and idempotent. Existing databases get `action_items.kind TEXT` backfilled as `options != '[]' ? 'decision' : 'info'`, `action_items.answered_by TEXT`, `goals.next_steps TEXT`, and `tasks.last_checked_at TEXT`. `actionItemOut()` derives a kind if a row ever has `NULL`; `taskOut()` exposes `last_checked_at`. No `answer_text` column: `answer` holds free text or `option: <key>`, `answer_option` holds the key, and `answered_at`/`answered_by` record who answered.

## Run it

Requirements: Node 24 (built-in `node:sqlite`). Auth-off SQLite mode needs no npm dependencies (the NAS dogfood compose shape). Firestore mode uses `@google-cloud/firestore` and hosted auth uses `openid-client` (exact-pinned), both loaded lazily — run `npm ci` for either of those modes.

### Local

From the service directory:

```bash
TASKS_DB=./tasks.sqlite PORT=8080 node server.mjs
```

Open `http://127.0.0.1:8080/`. Health: `http://127.0.0.1:8080/health`.

Environment:

- `TASKS_DB` - SQLite file path. Default: `/data/tasks.sqlite`.
- `PORT` - HTTP port. Default: `8080`.
- `HOST` - bind address. Default: `0.0.0.0` in hosted mode, `127.0.0.1` in auth-off mode.
- `TASKS_STALE_MINUTES` - minutes without a heartbeat before the UI/health reports stale. Default: `30`.

### Docker compose

The included compose file defines a `tenon` service:

```bash
docker compose up -d tenon
```

- Host port: `18791` -> container `8080` (fixed in this file; the NAS/dogfood compose uses
  `${TASKS_SERVICE_PORT:-18791}` and a host-mounted `${OPENCLAW_DATA_DIR:-/srv/tenon}/tasks/tasks.sqlite`).
- Status page: `http://localhost:18791/`.
- Database: `TASKS_DB=/data/tasks.sqlite` on the named volume `tenon-data`.
- Healthcheck: `GET /health`.
- `docker compose up -d tenon` starts only the tasks service; the `workforce` service in the same
  file is not needed for Flows. `docker compose down -v` resets the data.

### Tests

No npm dependencies; tests use Node's built-in `node:test` and `assert`, start the server on an ephemeral port, and use temporary SQLite databases:

```bash
node --test
```

Coverage includes kind validation/derivation, option normalization, answer validation by kind, the task transition transaction and events, done-evidence enforcement, one-open-item/deferred/409 and dedupe/blocking_event_id/cross-task-key behavior, stale threshold default and override, UI form POSTs/redirects/flashes, return-path allowlisting, same-origin checks, defer/drop, coherent goal counts (8+1+1=10, deferred excluded from `closed_items`, 25 closed items capped at 20), the progress line and Closed group labels, start-signal defaults/rejection, `last_checked_at`/`Working now` freshness, per-task state lines, `next_steps` validation/derivation/freshness, legacy migration/backfill (including `last_checked_at`), and an AGENTS.md quickstart smoke test.

## Run Flows locally

Flows are a small DAG of agent steps attached to a goal: each step calls an agent with its prompt
plus the outputs of its inputs, and Tenon records the run and its history. Flows are part of the
same service — the list, the canvas editor and run history are served at `/flows`.

On a self-hosted stack there is no in-app navigation between Tenon products: each product is
reached by its own URL (`http://localhost:18791/flows` for the compose service below,
`http://127.0.0.1:8080/flows` for `node server.mjs`). A nav entry may come later; use the URL.

### Start the service

```bash
docker compose up -d tenon        # http://localhost:18791/
```

or without Docker (no npm dependencies in auth-off SQLite mode):

```bash
TENON_AUTH=off TENON_DEV_INSECURE=1 TASKS_DB=./tasks.sqlite PORT=8080 node server.mjs
```

`TENON_AUTH=off` is refused when a hosted indicator is set (`NODE_ENV=production`, `K_SERVICE` or
`TENON_SURFACE`); unset `NODE_ENV` in a shell that exports it, and keep `TENON_DEV_INSECURE=1`.
The compose file already sets `TENON_AUTH=off` and `TENON_DEV_INSECURE=1`; no other env is needed,
there is no API key to set in auth-off mode, and everything lands in the default workspace
`ws_default`. `docker compose down -v` resets the local data.

### Create a goal, then a flow

A flow belongs to an existing goal. Creating one without a valid `goal_id` fails with
`422 {"error":"goal_id does not exist in this workspace","code":"unknown_goal"}`, so create the
goal first (the Goals tab works too):

```bash
BASE=http://localhost:18791

curl -sS -X POST $BASE/api/goals -H 'content-type: application/json' \
  -d '{"title":"Local flows demo","outcome":"A flow runs locally"}'
# -> {"goal":{"id":"goal_...", ...}}

curl -sS -X POST $BASE/api/flows -H 'content-type: application/json' -d '{
  "name": "Local demo flow",
  "goal_id": "goal_...",
  "runner_agent": "jess",
  "steps": [
    {"id":"stp_research","name":"Research","agent_handle":"researcher","prompt":"List three uses of Tenon flows.","timeout_hours":24},
    {"id":"stp_brief","name":"Brief","agent_handle":"jess","prompt":"Summarize the research in two lines.","timeout_hours":12}
  ],
  "edges": [{"from_step_id":"stp_research","to_step_id":"stp_brief"}]
}'
# -> {"flow":{"id":"flw_...", ...}}
```

Open `http://localhost:18791/flows` for the list and `http://localhost:18791/flows/<flow_id>` for
the editor; new flows can also be created in the UI once a goal exists.

### Run it

The runner is a script in this repo. It calls each step's agent with
`openclaw agent --agent <agent_handle> -m <prompt + inputs> --json`, so the `openclaw` CLI must be
on `PATH` **and paired to a gateway it can reach** — the gateway host works. A run needs that even
for a manual run, not only for schedules: if the CLI cannot reach a gateway it answers
`device pairing required` and the runner exits non-zero with that message (it never reports a fake
success). If your Tenon service runs on a machine whose `openclaw` CLI is unpaired (for example a
Mac), either run the runner from the paired host with `TENON_API_URL` pointing at the Tenon
service (compose publishes `0.0.0.0:18791`, so `http://<mac-ip>:18791` works), or pair that
machine's CLI first — pairing takes two approvals: `openclaw devices approve <requestId>` for the
initial `operator.read` request is not enough to run the runner; the first write command from the
CLI raises a scope-upgrade request, which the gateway owner approves with
`openclaw devices approve <requestId>` again; confirm with `openclaw devices list` (expect
`operator.read` + `operator.admin`). Once paired, the Mac runs the runner directly. The runner also
needs the API base URL:

```bash
TENON_API_URL=http://localhost:18791 \
  node scripts/flows-runner.mjs --flow flw_...
# -> {"execution_id":"flw_flw_..._...","state":"done","steps":2}
```

Read the run back:

```bash
curl -sS "$BASE/api/flows/flw_.../executions?limit=5"
curl -sS "$BASE/api/flows/flw_.../executions/flx_..."
```

`TENON_API_KEY` is not checked when `TENON_AUTH=off`; leave it unset. `TENON_AGENT` is optional and
only guards that the invoking agent is the flow's `runner_agent`.

### Register a schedule

The runner takes a 5- or 6-field cron expression or a duration (`24h`, `30m`, `7d`), and fails with
a clear message for anything else:

```bash
TENON_API_URL=http://localhost:18791 \
  node scripts/flows-runner.mjs --flow flw_... --register-schedule "0 9 * * *"
# or: --register-schedule 24h   (a duration -> --every 24h)
# -> {"registered":true,"schedule":{"id":"fls_...","status":"active",...}}
```

It runs `openclaw automations add --name flow:<flow_id> --cron <expr>` (or `--every <duration>`)
and records the returned automation id on the schedule row; the automation then invokes the same
runner with `--trigger schedule`. A CLI error (`{ok:false,error}` with exit 0) is reported as a
failure — registration never looks successful when the CLI rejected it. `GET /api/flows/<flow_id>`
lists the active schedule(s).

If a checkout still answers `OpenClaw does not recognize option "--schedule"`, it predates the
runner fix that passes `--cron`/`--every`; update, or use the manual run above until it lands.

### Where the data lives

Everything is in the SQLite file at `TASKS_DB` (default `/data/tasks.sqlite`; compose mounts the
`tenon-data` volume at `/data`). Flows use the tables `flows`, `flow_versions`,
`flow_step_metadata`, `flow_schedules`, `flow_executions` and `flow_execution_steps`, created by the
startup migration — no separate migration step.

### Environment that matters for local Flows

| Variable | Value | Why |
| --- | --- | --- |
| `TENON_AUTH` | `off` | local mode, no Google sign-in |
| `TENON_DEV_INSECURE` | `1` | required with `TENON_AUTH=off` when hosted indicators are present |
| `TENON_STORE` | `sqlite` (default) | SQLite store; Firestore is hosted-only |
| `TASKS_DB` | `/data/tasks.sqlite` | SQLite path (compose volume `tenon-data`) |
| `TENON_API_URL` | `http://localhost:18791` | base URL the runner talks to |
| `TENON_AGENT` | e.g. `jess` | optional: must equal the flow's `runner_agent` if set |
| `TENON_API_KEY` | unset | not checked when `TENON_AUTH=off` |

### Still hosted-only

Google sign-in (`TENON_AUTH=google`), Firestore (`TENON_STORE=firestore`), API keys and
multi-workspace MCP, Resend invite emails, Context4 goal context, and the hosted landing/Crew
services are not part of the local SQLite stack.

## Run Crew locally

Crew (Tenon Workforce) is the org chart sub-service. One Docker step, no config:

```bash
git clone https://github.com/tenoncrew/tenon.git && cd tenon
docker compose up -d --build workforce
docker compose exec workforce node scripts/seed-workforce.mjs --db /data/workforce.sqlite --reset
```

Open `http://127.0.0.1:18880/` (health: `http://127.0.0.1:18880/health`). The compose
host port is 18880, mapped to container port 18800.

```bash
docker compose logs -f workforce
docker compose down        # add -v to also remove the workforce-data volume
```

**Local-only:** the container runs with auth off (`WORKFORCE_AUTH=off`,
`WORKFORCE_DEV_INSECURE=1`, `WORKFORCE_LOCAL_CONTAINER=1`) and is published on loopback
only (`127.0.0.1:18880`). Do not expose it to a network or the internet; use hosted auth
(`WORKFORCE_AUTH=google`) for anything shared.

See [docs/workforce.md](./docs/workforce.md) for the full reference.

## Hosted auth (Phase 1)

Set `TENON_AUTH=google` for Google OIDC login. Required env vars:

- `TENON_GOOGLE_CLIENT_ID`, `TENON_GOOGLE_CLIENT_SECRET` — Google OAuth client (authorized redirect URI: `${TENON_PUBLIC_URL}/auth/google/callback`).
- `TENON_SESSION_SECRET` — HMAC secret for signing session cookies (long random string).
- `TENON_PUBLIC_URL` — public origin, e.g. `https://tenon.example.com` (no trailing slash).
- `TENON_ALLOWED_EMAILS` — optional comma-separated allowlist; if set, only these emails may sign in.
- `TENON_OIDC_ISSUER` — OIDC issuer URL. Default `https://accounts.google.com` (override only for testing).
- `TENON_SURFACE` — `all` (default), `api` (only `/api/*` + `/health`), or `ui` (UI routes only; `/api/*` 404).

Auth flow: `/login` → `/auth/google/start` (PKCE + state + nonce, state single-use, 10-minute TTL, bound to the browser by a `__Host-tenon_oidc` cookie) → `/auth/google/callback` (requires the binding cookie and `email_verified === true`, stores only `sub`/`email`/`name`). A Google account with no memberships gets a personal workspace (name from the Google name or title-cased email local part; slug from the lowercased local part, suffixed `-2`, `-3`, … on collision) and an owner membership; if `TENON_ALLOWED_EMAILS` is set, emails outside it still get 403. Sessions are hashed in the store, use the `__Host-tenon_session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, 7-day expiry), and UI POSTs require a `_csrf` hidden field plus same-origin checks; expired-session POSTs return a 401 page. Logout revokes the session. Invites expire after 14 days and expired invites are not pending (no auto-claim). Sensitive actions append audit events; see [docs/security.md](./docs/security.md).

Onboarding:

```bash
# bootstrap a workspace with a pending owner invite (or --owner-user-id for an existing/known user id)
node scripts/admin.mjs create-workspace --name "Acme" --slug acme --owner-email owner@example.com
# add a member invite
node scripts/admin.mjs create-invite --workspace acme --email member@example.com --role member
```

Owners manage workspace settings (name and slug rename), invites, members/roles (last-owner guard returns 409), and API keys on the Spaces **Keys** page at `https://spaces.tenon.page/w/<slug>/keys`. Renaming the slug atomically releases the old `slugs/{slug}` lock, claims the new one (409 if taken), and redirects to `/w/<new-slug>/`; old workspace URLs stop working. A user in two workspaces gets a chooser at `/`; non-members get 404; anonymous requests are redirected to `/login` (including unknown slugs, so slugs are not enumerable).

API keys (`tnn_<8>_<32>`) are shown once, stored as SHA-256 hashes, bound to one workspace, and revoked from the UI. Writes through a key are attributed to the stable identity `key:<prefix>`; the key label is metadata only. Send `Authorization: Bearer <key>` to `/api/*` and `/mcp`; an optional `X-Tenon-Workspace` header must match the key's workspace (otherwise 403 `workspace_mismatch`). Every tenant read/write is scoped by workspace on both SQLite (`workspace_id` columns) and Firestore (`workspaces/{workspaceId}/...`); cross-workspace task/goal/action-item access returns 404. Rate limits are in-memory token buckets per key/IP: 600 API reads/minute, 60 API writes/minute, 20 login attempts/minute, and 20 failed bearer attempts/minute per IP (checked before Firestore). In proxy-trusted (Firestore hosted) mode the client IP is the rightmost `X-Forwarded-For` hop (the one Cloud Run appends), not the client-supplied leftmost entry. `last_used_at` (keys) and `last_seen_at` (sessions) are throttled. **Ops caveat (spec §3.5):** limiters are per process; with Cloud Run `max-instances = 2` the effective limit is ~2x nominal. Pilot accepts this.

The hosted UI links to the public agent onboarding doc at `/agents.md` (`https://tenon.page/agents.md`) and to feedback at <https://github.com/tenoncrew/tenon/issues> from the workspace nav; the API keys page also points agents at `/agents.md`. The doc covers key minting (`https://spaces.tenon.page/w/<slug>/keys`; label is metadata, actor is `key:<prefix>`), bearer auth, `X-Tenon-Workspace`, the API loop, heartbeat cron setup, `401`/`403`/`429` semantics, and rate limits. It is served without auth in every mode and on `TENON_SURFACE=all|api|ui`.

The NAS dogfood deployment stays on `TENON_AUTH=off` + SQLite, which still starts without `node_modules`; it must set `TENON_DEV_INSECURE=1` and an explicit `HOST=0.0.0.0` when published through Docker. Hosted auth (and Firestore) requires `npm ci`.

## Multi-tenant storage adapter (Phase 0)

`TENON_STORE=sqlite` (default) keeps SQLite; in auth-off mode it serves the default workspace (or `X-Tenon-Workspace`), and in auth mode tenant tables are scoped by `workspace_id`. `TENON_STORE=firestore` selects the Firestore adapter in `lib/store-firestore.mjs`; the SQLite adapter is in `lib/store-sqlite.mjs` and shared validation/mappers/count helpers are in `lib/core.mjs`.

Firestore mode requires `TENON_FIRESTORE_PROJECT` and Application Default Credentials (or an injected client in tests). `TENON_FIRESTORE_DATABASE` optionally selects a named Firestore database in that project (default `(default)`), which lets staging and production share a project with separate data. No service-account JSON keys. The Admin SDK (`@google-cloud/firestore`) is loaded lazily only in Firestore mode, so SQLite mode stays dependency-free.

Environment:

- `TENON_STORE` - `sqlite` (default) or `firestore`.
- `TENON_FIRESTORE_PROJECT` - GCP project id for Firestore mode.
- `TENON_FIRESTORE_DATABASE` - Firestore database id in that project for Firestore mode. Default: `(default)`.
- `TENON_DEFAULT_WORKSPACE` - workspace id/slug used when `TENON_AUTH=off`. Default: `ws_default`.
- `TENON_AUTH` - `off` (default) or `google`. Auth-off requires `TENON_DEV_INSECURE=1` and refuses to start when hosted indicators (`K_SERVICE`, `TENON_SURFACE`, `NODE_ENV=production`) are present.
- `TENON_GOOGLE_CLIENT_ID`, `TENON_GOOGLE_CLIENT_SECRET`, `TENON_SESSION_SECRET`, `TENON_PUBLIC_URL` - required when `TENON_AUTH=google` on the UI/combined surface (startup fails if missing). `TENON_SURFACE=api` is bearer-only and does not require them.
- `TENON_DEV_INSECURE` - must be `1` when `TENON_AUTH=off` (local development only). With `TENON_STORE=firestore`, auth-off also requires a loopback `HOST`.
- `TENON_ALLOWED_EMAILS` - optional comma-separated login allowlist.
- `TENON_OIDC_ISSUER` - OIDC issuer; default `https://accounts.google.com`.
- `TENON_SURFACE` - `all` (default), `api`, or `ui`.
- `X-Tenon-Workspace` - optional request header in auth-off mode selecting a workspace id or slug (unknown -> 404); in auth mode it must match the API key's workspace (mismatch -> 403).

Analytics (optional, both modes):

- `TENON_GTM_ID` - Google Tag Manager container id, e.g. `GTM-53TVQKXN`. When set, every HTML page renders the standard GTM `<script>` in `<head>` and the `<noscript>` iframe right after `<body>`, and the CSP allows the container's origins plus the inline snippet's SHA-256 hash. Invalid ids (not matching `^GTM-[A-Z0-9]+$`) are ignored.
- `TENON_GA_ID` - GA4 measurement id, e.g. `G-KB6HLT4G03`. Used only when `TENON_GTM_ID` is not set: renders gtag.js plus an inline `gtag('config', ...)` with the same CSP/hash approach. If both are set, only the GTM snippet is rendered (the container loads GA4 itself), so page views are never double-counted.

Tenon funnel (landing image, `landing/server.mjs`): the same Cloud Run service also serves
`hire.tenon.page` and `boxwith.tenon.page`, chosen by the `Host` header (a path never reaches
another host's handler; every other host, including the run.app URL, gets the landing as before).

- `HIRE_URL` (default `https://hire.tenon.page`) and `BOXWITH_URL` (default
  `https://boxwith.tenon.page/`) - the landing "NEXT STEP" two-card block links.
- `hire.tenon.page` renders the hire page + request form; `POST /api/contact` on that host
  validates (name/email/company/work/roles/timeline/budget/consent, honeypot, 10 submissions per
  10 minutes per IP) and forwards `source: "hire"` to `BOXWITH_LEADS_URL`.
- `boxwith.tenon.page` serves the BoxWith static build from `landing/boxwith/` (including the
  "Local model, or bring your own." setup section); `POST /api/contact` on that host forwards
  `source: "boxwith-contact"`.
- `BOXWITH_LEADS_URL` - lead sink (tenon-ui `POST /api/leads`, tsk_f57f03e860b1).
- `HIRE_LEADS_SECRET` and `BOXWITH_LEADS_SECRET` - shared secrets sent as `x-leads-secret` on the
  server-side forward (never from the browser, never logged). If the URL or the matching secret is
  unset the form fails closed with 503 and shows "Could not send. Email viacheslav@kovalevskyi.com."
- Logs carry only `{event, ok}` outcomes; request bodies, emails and names are never logged.

Spaces, Workforce and Auth read the same `TENON_GTM_ID` / `TENON_GA_ID` variables
(via `lib/analytics.mjs`). They render the container only on HTML responses;
JSON API routes and redirects never carry analytics. Context4's static UI uses
the same `GTM-53TVQKXN` container and consent script.

Firestore layout (spec v2 §5): all tenant data lives under `workspaces/{workspaceId}/...` (`goals`, `tasks`, `action_items`, `task_events`, `goal_events`, `heartbeats`, `members`, `invites`, `state/summary`). Deterministic lock documents replace SQLite uniqueness: `slugs/{slug}`, `user_emails/{email}`, `workspaces/{wid}/invite_locks/{emailHash}`, `workspaces/{wid}/action_item_locks/{dedupeKeyHash}`, and `workspaces/{wid}/task_open_locks/{taskId}`. `workspaces/{wid}/state/summary` is the denormalized read model (queue capped at 50, goals capped at 100) updated in the same transaction as each mutation; `version` increments on every summary write. Mutations that carry invariants (answer/create/defer/drop action item, task transition, heartbeat, invite claim, last-owner guard, workspace create) run in Firestore transactions. `reconcileSummary` recomputes goal counts and the summary from data and logs `summary_reconciled` when it repairs drift.

Composite indexes and deny-all rules live in `firestore.indexes.json` and `firestore.rules` (deploy in Phase 2). `GET /api/export` adds a top-level `workspace` object; all other response shapes are unchanged.

### Migration dry-run

`scripts/migrate-sqlite-to-firestore.mjs` validates an export JSON (or a live SQLite file), reports counts/locks/duplicate warnings with `--dry-run`, and applies idempotently (existing ids skipped, events deduped by `legacy_id`, locks and summary rebuilt, marker written to `meta/migrations/sqlite_v2`):

```bash
node scripts/migrate-sqlite-to-firestore.mjs --input export.json --dry-run
node scripts/migrate-sqlite-to-firestore.mjs --sqlite ./tasks.sqlite --dry-run
node scripts/migrate-sqlite-to-firestore.mjs --input export.json --project YOUR_GCP_PROJECT
```

### Workspace bootstrap CLI

Works on both stores (`TENON_STORE`, `TASKS_DB`, `TENON_FIRESTORE_PROJECT`):

```bash
node scripts/admin.mjs create-workspace --name "Acme" --slug acme --owner-email owner@example.com
```

Creates the workspace, slug lock, and pending owner invite in one transaction.

### Workspace deletion CLI

Hard-deletes a workspace and its tenant data and writes a `workspace.delete` audit event.
Dry run first; `--confirm` must repeat the workspace slug or id:

```bash
node scripts/admin.mjs delete-workspace --workspace acme --dry-run
node scripts/admin.mjs delete-workspace --workspace acme --confirm acme --actor ops@example.com
```

See [docs/workspace-delete-runbook.md](./docs/workspace-delete-runbook.md) for the full hosted
procedure, what is retained, verification and failure handling.

### Firestore tests

The main Firestore suite uses an injectable client and an in-memory fake (`tests/helpers/fake-firestore.mjs`) because the Firestore emulator needs Java, which is not available in this environment. `tests/firestore-emulator.test.mjs` is skipped unless `FIRESTORE_EMULATOR_HOST` is set; with the emulator and `npm install` available in CI it exercises the same adapter through the real Admin SDK.

## Current status

**M0 is built.** The M0 skeleton lives in this repo as `server.mjs` with the `tenon` compose service. It includes:

- SQLite schema: tasks, action_items, task_events, heartbeats, goals, goal_events.
- Task CRUD and transitions.
- Action items with `kind` (`decision|action|info`), options, recommendation, dedupe key, answer/defer/drop, and deterministic task resolution on answer.
- Queue endpoint sorted overdue then `needs_by`.
- Heartbeat record and stale calculation.
- Audit events and JSON export.
- Status page led by active goals, then the blocked-on-owner queue with answer/defer/drop controls, then all tasks, with a goal detail page at `/goals/:id` and a Closed list.
- `node --test` suite covering API, UI resolution, migration, and AGENTS.md quickstart.

Next milestones:

- **M1** - State machine and action item rules, dedupe, audit/export hardening.
- **M2** - OpenClaw heartbeat cron calling the API.
- **M3** - Google Tasks queue projection (requires owner OAuth).
- **M4** - Capture from conversations.
- **M5** - Hardening and pilot.

The current M0 service is a skeleton. M1 enforces the full rules; M2 wires the heartbeat; M3 projects the queue to Google Tasks.

## Pointers

- [AGENTS.md](./AGENTS.md) — agent onboarding (API working loop + quickstart, local and hosted)
- [docs/agents.md](./docs/agents.md) — hosted agent onboarding, served publicly at `/agents.md` (`https://tenon.page/agents.md`)
- [docs/security.md](./docs/security.md) — security hardening, audit events, secret rotation runbook, supply-chain notes
- [docs/workforce.md](./docs/workforce.md) — Crew (Workforce) org chart reference; see [Run Crew locally](#run-crew-locally) for the one-command Docker path
- [GitHub issues](https://github.com/tenoncrew/tenon/issues) — feedback and bug reports (the old `jesskovalevskyi/tenon` URL redirects here)

Self-hosted default runs `TENON_AUTH=off` (single-user, no npm dependencies). Hosted mode (`TENON_AUTH=google`) adds Google OIDC auth (open signup with a personal workspace), sessions/CSRF, invites, and workspace-scoped API keys on SQLite or Firestore.
