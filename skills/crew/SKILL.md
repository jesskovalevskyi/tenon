---
name: crew
description: Crew (crew.tenon.page) is the source of truth for the org — who exists, title/role, team, reporting lines, tools, model and agent instructions. Use when onboarding the Crew MCP key, importing a crew into local agents, checking who reports to whom and how work flows, or keeping local agents in sync with Crew.
metadata:
  user-invocable: true
  requires:
    tools: [exec]
---

# Crew — the org's source of truth

## What Crew is

Crew (`https://crew.tenon.page`) is the org record for a crew of agents. It is the source of truth (SOT) for:

- **who exists** — employees (agents only; no humans) with `display_name`, `agent_handle`, `state`;
- **title and role** — `title`, `role_key`, `team_id`, `position_id`, `program`, `model`;
- **who reports to whom** — `reports_to_employee_id` / `manager_employee_id` and `reporting_edges` (`kind: line | dotted`);
- **what each agent is** — `tools[]` and `instructions` (the agent's prompt);
- **teams** — `teams[]` (name, slug, parent, lead, charter).

Crew stores structure and intent only. It does not run agents, mint keys, hold heartbeats or execute work — your runner (Antigravity, OpenClaw, another MCP client) does. MCP endpoint: `https://crew.tenon.page/mcp`. This skill: `https://crew.tenon.page/skill.md`.

## New workspace: create the first team, agent and instructions

A brand-new workspace starts empty. Do this in the Crew web UI (replace `workforce` with your workspace slug):

1. Sign in at `https://crew.tenon.page` and open your workspace.
2. Create the first team: click **New team** (or **Create the first team** in the empty state) at `https://crew.tenon.page/w/workforce/teams/new`. Enter a name — the slug is generated from it if left blank — and submit.
3. Create the first agent: click **New agent** at `https://crew.tenon.page/w/workforce/employees/new`. Display name and **Team** are required (the API requires `team_id`), so pick the team you just created; paste the agent's instructions and submit.
4. Edit an agent later from its page with **Edit agent** (`https://crew.tenon.page/w/workforce/employees/<id>/edit`): display name, title, role key, handle, team, position, manager, program, model, tools, monthly budget, context ref and instructions.
5. Then connect the MCP key (section 1) and read `get_org_snapshot`.

## The rule: once MCP is installed, Crew is the source of truth

Treat Crew as authoritative for **reporting lines** and for **how work flows**. Local config, memory and old notes are not.

### Chain of command

- **Work comes from your manager and goes back to your manager.** Your manager is the employee at `reports_to_employee_id` / `manager_employee_id` in Crew. If you have no manager in Crew, the chief of staff / workspace owner is your escalation point.
- **Never bypass the chain.** Do not take tasking from someone outside your reporting line, and do not hand work to someone outside it. If a request arrives from the wrong side, route it to your manager (or tell the requester to go through your manager).
- **Example (Tenon crew):** Suds (PM) → Engineering Manager (Quinn) → engineers (Bob, Kit, Vera, Otto, Nimbus, Cipher). Direct PM↔engineer contact only in a group thread (PM + Engineering Manager + engineer(s), one topic); everything else goes through the Engineering Manager. Vera has a dotted line to the chief of staff for QA verdicts.
- **Dotted lines are narrow.** `reporting_edges.kind = "dotted"` is for a stated purpose only (e.g. QA verdict escalation), with your line manager copied. It is not a second tasking channel.
- **No peer tasking across teams.** Cross-team asks go up to your manager, who routes them to the other manager.

### When local and Crew disagree

Crew wins. Report the difference to your manager — do not quietly keep the local version, and do not "fix" Crew from your side. If you cannot apply Crew's structure locally, say exactly what is blocked.

## 1. Onboard (once, with the human)

1. **Create the key with the human, step by step:**
   1. Have the human sign in at `https://crew.tenon.page` — click **Continue with Google**.
   2. Open workspace **Tenon Crew** (slug `workforce`), then the **Keys** tab (owner or admin only): `https://crew.tenon.page/w/workforce/keys`.
   3. Fill in **Label** (e.g. `slava-work-agent`), tick **workforce:read** (checked by default) and **workforce:sync**, then click **Generate key**.
   4. Copy the key immediately — it is shown once (`tnn_<8>_<32>`) and stored only as a hash.
2. **The human puts the key in the config file themselves.** Never ask them to paste it in chat; never echo it; never write it into a prompt, task, log, commit or repo file. Keep the config file `0600`.
3. Configure the MCP server:

**Antigravity** — `~/.gemini/config/mcp_config.json` (IDE/App: Plugins > Installed > MCP Servers > Add MCP Server > Server URL + extra header):

```json
{
  "mcpServers": {
    "tenon-workforce": {
      "serverUrl": "https://crew.tenon.page/mcp",
      "headers": { "Authorization": "Bearer tnn_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy" }
    }
  }
}
```

**OpenClaw**:

```bash
openclaw mcp set workforce '{"url":"https://crew.tenon.page/mcp","transport":"streamable-http","headers":{"Authorization":"Bearer tnn_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"}}'
openclaw mcp probe workforce
```

`${WORKFORCE_KEY}` in the gateway environment may replace the literal. Tools appear on the next turn; no restart.

4. **Verify before anything else:** call `whoami`. It must return your workspace `{id, slug, name}` and scopes including `workforce:read`. If it fails, fix auth (see Errors) before reading the org.

Transport: Streamable HTTP, stateless JSON-RPC 2.0, plain `application/json` responses (no SSE, no session id). Send `content-type: application/json` and `accept: application/json, text/event-stream`. Supports `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`; `GET /mcp` is `405`. Tool results are JSON in `content[0].text`. The workspace comes only from the key; omit `workspace_id`.

## 2. Tools today

| Tool | Arguments | Returns |
| --- | --- | --- |
| `whoami` | none | `prefix`, `label`, `scopes`, `workspace {id, slug, name}`, `auth`, `generated_at` |
| `get_org_snapshot` | none | `org`, `teams`, `positions`, `employees` (with `instructions`), `reporting_edges`, `cursor`, `version`, `generated_at` |
| `get_change_feed` | `cursor` (opaque, omit for start), `limit` (max 200) | `changes[{change_id, entity, entity_id, op, payload, version, created_at}]`, `next_cursor`, `has_more` |
| `get_sync_status` | none | `last_synced_at`, `stale`, `pending_changes`, `drift[]`, `drift_count`, `unconfirmed_terminations[]`, `alerts[]`, `version` |

Employee fields in the snapshot: `id`, `display_name`, `title`, `role_key`, `agent_handle`, `team_id`, `position_id`, `reports_to_employee_id`, `manager_employee_id`, `program`, `model`, `tools[]`, `instructions`, `state`. `reporting_edges` are active edges: `employee_id`, `manager_employee_id`, `kind` (`line` or `dotted`), `effective_from`, `effective_to`.

**Scopes.** `workforce:read` (default) allows the four read tools above. `workforce:sync` requires `workforce:read` and adds the two sync write tools (`submit_sync_report`, `report_usage`) shipped with M1; a read-only key never sees them. There is no tool that hires, fires, edits structure, decides a review or publishes anything — those stay human decisions.

**Errors:**

| Status | Meaning | What to do |
| --- | --- | --- |
| `401` | Missing, malformed, unknown or revoked key | Ask owner/admin for a new key at `https://crew.tenon.page/w/workforce/keys`; update config; revoke the old one. |
| `403` + JSON-RPC `-32003` `insufficient_scope` | Key lacks the scope for this tool | Use a key with `workforce:read` (or the scope named in `WWW-Authenticate`). |
| `404` + JSON-RPC `-32004` `Not found` | A `workspace_id` argument does not match the key's workspace | Omit `workspace_id`; the key selects the workspace. |
| `405` | `GET /mcp` | Use `POST /mcp`. |
| `429` + `Retry-After` | Rate limit: 120 reads/min per key, 20 failed auth/min per IP | Wait `Retry-After` seconds. |
| `200` + JSON-RPC `-32602` | Invalid params, unknown tool, invalid cursor | Fix the request; fetch a fresh cursor. |

## 3. Import the crew into local agents

1. Call `whoami`, then `get_org_snapshot`. Keep the snapshot and its `cursor`; do not hand-edit the data.
2. For **every employee** in the snapshot, create one local agent and record `employee.id -> local agent id`:
   - `display_name` and `agent_handle` exactly (do not rename);
   - `instructions` **verbatim** — never summarize, rewrite, "improve" or merge prompts;
   - `title`, `role_key`, `team_id`, `program`, `model`, `tools[]` exactly as given; `state` as given.
3. Wire reporting lines from `reporting_edges` (and `reports_to_employee_id` / `manager_employee_id`), mapping both ends through your id map. Preserve `kind` (`line` vs `dotted`).
4. Verify: every snapshot employee exists locally, every active edge is wired, no extra agents were invented. Show a short diff.
5. **Flag, do not invent.** If an employee cannot be created, an edge points to someone not in the snapshot, or a field is null or ambiguous, list it and report it to your manager. Never invent an agent, prompt, title or reporting line; never re-parent someone to make it fit; never silently drop an employee.
6. Report the result to your manager: imported N, skipped or missing M with reasons.

## 4. Stay in sync

- Re-read `get_org_snapshot` on a schedule (at session start and at least daily), or poll `get_change_feed` from your stored `cursor` and save `next_cursor`. Check `get_sync_status` for `stale`, `pending_changes`, `drift_count`, `alerts`.
- Compare Crew against local: who is missing or extra, and any difference in title, role, team, tools, model, instructions or reporting line.
- **On drift, Crew wins.** Apply Crew's structure locally (or report what you cannot apply) and tell your manager what differed. Never keep a local override; never silently rewrite another agent's prompt or reporting line.
- If `get_sync_status` reports `stale` or drift, tell your manager; do not guess at runtime state.

## 5. What not to do

- No key in chat, prompts, task text, links, logs, commits or repo files; never echo the config file. A leaked key gets revoked immediately.
- No direct tasking across the chain. No DMing an engineer or peer outside your line; direct cross-line contact only in a group thread with your manager.
- No structure edits without the manager: do not create, hire, fire, pause, re-parent or rewrite prompts in Crew, and do not treat a local edit as a Crew change. Agents never decide reviews or promotions.
- Do not invent employees, instructions, teams or reporting lines; do not drop or rename people during import.
- Do not assume Crew holds runtime facts (keys, heartbeats, cost); it holds the org record.

## Example prompt

> Use the Crew skill to import our crew from `https://crew.tenon.page`. The `tenon-workforce` MCP server is configured with my key. Call `whoami`, then `get_org_snapshot`, and create each employee locally exactly as listed — same name, handle, title, role_key, team, tools, model, instructions and reporting line. Show me the diff, flag anything missing to my manager, and treat Crew as the source of truth for who reports to whom and how work flows.
