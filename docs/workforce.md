# Tenon Workforce — M0 + M1 (org chart, lifecycle, sync and authenticated MCP)

Tenon Workforce is the org layer for agent workers: teams, positions, agent employees,
reporting lines and the metadata the chief of staff uses to provision and run them. It is
the fourth sub-service of tenon.page and is intended for `crew.tenon.page`.

**Workforce stores metadata only.** It does not run agents, mint or revoke keys, register
heartbeats, grant tools or load context. Employees are agents only: there is no human
employee record and no `kind` field. Open signup is enabled. M1 adds the desired-state
lifecycle, the REST sync API, HMAC-signed webhooks, drift/stale detection, the task link
by `agent_handle`, and the authenticated MCP surface at `/mcp` (OAuth 2.1 with Google
delegation plus workspace keys).

## What ships in M0

- SQLite and Firestore schema for `org`, `team`, `position`, `employee`, `reporting_edge`,
  `contract`, `employee_event`, `sync_change` and `summary`.
- API: `GET/PATCH /api/org`, `GET /api/org/chart`, `GET/POST /api/teams`,
  `GET/PATCH/DELETE /api/teams/:id`, `GET/POST /api/positions`, `GET/PATCH /api/positions/:id`,
  `GET/POST /api/employees`, `GET/PATCH /api/employees/:id`, `GET /api/summary`,
  `GET /api/export`, `POST /api/import`, `GET /api/sync/changes`, `GET /health`.
- UI: org chart with team bands and reporting lines, team roster, employee page,
  create-position and create-agent forms.
- SSO skeleton: short-lived signed service token from `tenon.page` (`aud: workforce`),
  Google OIDC fallback, open signup, host-only session cookie `__Host-wf_session`.
- Seed fixture: 1 org, 3 teams, 6 positions, 6 employees, 2 reporting edges.

## Run locally

Two paths: Docker (one command) or Node 24 directly. Auth-off SQLite mode needs no npm
dependencies.

### Docker (one command)

```bash
git clone https://github.com/jesskovalevskyi/tenon.git && cd tenon
docker compose up -d --build workforce
docker compose exec workforce node scripts/seed-workforce.mjs --db /data/workforce.sqlite --reset
```

Open `http://127.0.0.1:18880/` (health: `http://127.0.0.1:18880/health`). The compose
host port is 18880, mapped to container port 18800.

```bash
docker compose logs -f workforce
docker compose down        # add -v to also remove the workforce-data volume
```

The `workforce` compose service builds `Dockerfile.workforce` (which keeps
`NODE_ENV=production`) and runs with exactly:

- `WORKFORCE_AUTH=off`, `WORKFORCE_DEV_INSECURE=1`, `WORKFORCE_LOCAL_CONTAINER=1`
- `HOST=0.0.0.0`, `PORT=18800`, `WORKFORCE_DB=/data/workforce.sqlite`
- volume `workforce-data:/data`, published on `127.0.0.1:18880:18800` only (host 18880
  -> container 18800)

**Local-only:** auth is off and the port is published on loopback only. Do not expose this
service to a network or the internet; use `WORKFORCE_AUTH=google` for anything shared.

### Node

```bash
WORKFORCE_DEV_INSECURE=1 WORKFORCE_DB=./workforce.sqlite PORT=18880 \
  node workforce/server.mjs

# In another shell: seed the 6-agent fixture, then open http://127.0.0.1:18880/
node scripts/seed-workforce.mjs --db ./workforce.sqlite --reset
```

`WORKFORCE_AUTH=off` is local development only. It refuses to start when hosted indicators
(`K_SERVICE`, `WORKFORCE_SURFACE`, `NODE_ENV=production`) are present, and requires
`WORKFORCE_DEV_INSECURE=1`. The one exception is `WORKFORCE_LOCAL_CONTAINER=1` (set by the
local compose service, where the image keeps `NODE_ENV=production`): it excludes
`NODE_ENV=production` from the hosted indicators only when `K_SERVICE` and
`WORKFORCE_SURFACE` are absent. Cloud Run (`K_SERVICE`) and an explicit `WORKFORCE_SURFACE`
still refuse auth-off even with the opt-in. Firestore auth-off is loopback-only.

### Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `18800` | HTTP port (Cloud Run injects `PORT`). |
| `HOST` | `127.0.0.1` auth-off / `0.0.0.0` hosted | Bind address. |
| `WORKFORCE_DB` | `/data/workforce.sqlite` | SQLite path. |
| `WORKFORCE_STORE` | `sqlite` | `sqlite` or `firestore`. |
| `WORKFORCE_FIRESTORE_PROJECT` | — | GCP project (ADC, no JSON keys). |
| `WORKFORCE_FIRESTORE_DATABASE` | `(default)` | Named Firestore database. |
| `WORKFORCE_DEFAULT_WORKSPACE` | `wf_default` | Auth-off workspace id. |
| `WORKFORCE_AUTH` | `off` | `off` or `google`. |
| `WORKFORCE_DEV_INSECURE` | — | `1` required for `WORKFORCE_AUTH=off`. |
| `WORKFORCE_LOCAL_CONTAINER` | — | `1` allows auth-off with `NODE_ENV=production` in the local container; only when `K_SERVICE` and `WORKFORCE_SURFACE` are absent. |
| `WORKFORCE_SURFACE` | `all` | `all`, `api`, or `ui`. |
| `WORKFORCE_GOOGLE_CLIENT_ID` / `WORKFORCE_GOOGLE_CLIENT_SECRET` | — | Google OIDC client (hosted UI). |
| `WORKFORCE_SESSION_SECRET` | — | Signs the host-only session cookie. |
| `WORKFORCE_PUBLIC_URL` | — | e.g. `https://crew.tenon.page`. |
| `WORKFORCE_ALLOWED_EMAILS` | open | Optional comma-separated allowlist. |
| `WORKFORCE_OIDC_ISSUER` | `https://accounts.google.com` | OIDC issuer. |
| `WORKFORCE_SERVICE_TOKEN_KEY` | — | HMAC key for tenon.page SSO tokens. |

## API

Auth-off local mode has no auth. Hosted M0 authenticates `/api/*` with the session cookie
(the UI uses the same session). Non-GET API requests must send `x-csrf-token` from
`GET /api/session`. Workspace-scoped `tnn_`-style keys and scopes arrive with the M1 sync
work; M0 does not mint agent keys.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness, service, version (auth-off also counts and store). |
| GET | `/api/session` | Hosted: user, workspace, role, CSRF token. |
| GET, PATCH | `/api/org` | Read or update org name, timezone, currency. |
| GET | `/api/org/chart` | Teams, positions, employees, reporting edges and tree. |
| GET, POST | `/api/teams` | List or create teams. |
| GET, PATCH, DELETE | `/api/teams/:id` | Detail, update or close (empty only) a team. |
| GET, POST | `/api/positions` | List (`?status=&team_id=`) or create positions. |
| GET, PATCH | `/api/positions/:id` | Detail or update a position. |
| GET, POST | `/api/employees` | List (`?state=&team=&sync=&q=`) or create a `draft` agent. |
| GET, PATCH | `/api/employees/:id` | Detail (team, position, manager, reports, edges, events) or edit non-state fields. |
| GET | `/api/summary` | One-read overview: counts, roster, alerts, pending changes. |
| GET | `/api/export` | Full workspace export (hosted: owner only). |
| POST | `/api/import?mode=replace\|merge` | Import an export payload (hosted: owner/admin). |
| GET | `/api/sync/changes` | Stored `sync_change` rows (M0 storage; sync API is M1). |
| GET, POST | `/api/keys` | Hosted owner/admin: list key metadata or create a key (`{label, scopes?}`; plaintext returned once). |
| DELETE | `/api/keys/:id` | Hosted owner/admin + CSRF: revoke a key (idempotent). |
| POST | `/api/keys/:id/rotate` | Hosted owner/admin + CSRF: revoke and mint a replacement with the same label/scopes. |
| GET | `/api/sync/org?since=<cursor>` | Bearer workspace key (`workforce:read`): org snapshot plus change feed; no cookies. |

Validation highlights: `POST /api/employees` always creates `draft`; state fields are
rejected on PATCH; `kind` is rejected (agents only); secret-like fields (`api_key`, `key`,
`token`, `secret`, …) are rejected at any nesting depth on import and in position specs;
`agent_handle` is unique per workspace; reporting cycles are rejected; one non-terminated
employee per position; teams can only be deleted when empty. Import `merge` validates the
payload against existing rows and returns `409` on handle, team-slug or position-occupant
conflicts; concurrent writes use SQLite unique indexes and Firestore claim documents and
also return `409`. `POST /api/teams` accepts `lead_employee_id` for an existing employee.
Every structural write appends a `sync_change` row and employee writes append an
`employee_event`.

**Roles.** Hosted workspace roles are `owner`, `admin`, `manager` and `viewer`.
`owner`, `admin` and `manager` may create/update structural records; `viewer` is
read-only in both the API and the hosted UI (write attempts return `403`). Export is
owner-only; import is owner/admin-only.

## UI routes

| Route (auth-off) | Hosted equivalent | Page |
| --- | --- | --- |
| `/` | `/w/:slug/` | Org chart, stats, alerts, reporting lines |
| `/teams/:id` | `/w/:slug/teams/:id` | Team roster and positions |
| `/employees/:id` | `/w/:slug/employees/:id` | Employee page |
| `/positions/new` | `/w/:slug/positions/new` | Create-position form |
| `/employees/new` | `/w/:slug/employees/new` | Create-agent form |

Hosted routes: `/login`, `/signup`, `/auth/google/start`, `/auth/google/callback`,
`/auth/sso?token=...`, `/logout`, `/w/:slug/keys` (owner/admin keys page) and the
workspace pages above.

## Keyed MCP (Monday slice)

- **Keys.** Workspace keys use the Tenon format `tnn_<8>_<32>`; only SHA-256 is stored.
  Fields: `id, workspace_id, key_hash, prefix, label, scopes[], created_by, created_at,
  last_used_at, revoked_at`. SQLite table `workforce_api_keys`; Firestore top-level
  collection `workforce_api_keys` (separate from Tenon's `api_keys`, so a Workforce key
  never authorizes the Tenon task API and Tenon keys never resolve here). Plaintext is
  returned only by create/rotate with `Cache-Control: no-store`.
- **Scopes.** `workforce:read` (default) and `workforce:sync` (implies read; M1 enables the
  two write tools). `workforce:write`, `workforce:admin`, `sharing:publish` return 400
  `unsupported_scope`. Only `owner`/`admin` may create/list/revoke/rotate.
- **Endpoint.** `POST /mcp` is stateless Streamable HTTP JSON-RPC 2.0
  (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`),
  bearer-only, no cookies, no session id, `GET /mcp` 405. Missing/bad/revoked key is 401
  with `WWW-Authenticate: Bearer realm="workforce"`; a tool outside scope is 403 JSON-RPC
  `-32003 insufficient_scope` with `WWW-Authenticate: Bearer error="insufficient_scope",
  scope="..."`. Protocol versions `2025-06-18` and `2025-03-26` are supported (default
  `2025-06-18`; arbitrary client values are never echoed).
- **Tools (M1):** `whoami`, `get_org_snapshot`, `get_change_feed`, `get_sync_status`
  (`workforce:read`); `submit_sync_report`, `report_usage` (`workforce:sync`). No
  destructive tools. The workspace comes only from the key; a supplied `workspace_id` that
  differs returns 404.
- **Audit.** SQLite table `audit` / Firestore `workspaces/{wid}/audit`: `key.create`,
  `key.revoke`, `key.rotate`, and one row per MCP `tools/call` with actor
  `key:<prefix>`, tool, outcome, request_id, IP and args digest (never raw payload or key
  material).
- **Limits.** 120 requests/min per key; 20 failed-auth attempts/min per IP (checked
  before prefix lookup); 429 with `Retry-After`.
- **Client config (Antigravity):** `~/.gemini/config/mcp_config.json`:
  `{"mcpServers":{"tenon-workforce":{"serverUrl":"https://crew.tenon.page/mcp","headers":{"Authorization":"Bearer tnn_<8>_<32>"}}}}`.
  Probe: `WORKFORCE_KEY=... scripts/probe-keyed-mcp.sh`.

## M1 — lifecycle, sync, webhooks, task link

### Desired-state lifecycle

`draft -> onboarding -> active <-> paused -> terminating -> terminated -> archived`.
Illegal transitions return `409 illegal_transition`. Every transition appends an
`employee_event`, a `sync_change` and an `audit` row.

| Action | Path | Rule |
| --- | --- | --- |
| Hire | `POST /api/employees/:id/hire` | `draft -> onboarding`; requires `team_id`; emits `employee.hire_requested` |
| Pause / resume | `POST /api/employees/:id/pause`, `/resume` | `active <-> paused`; emits `employee.paused` / `employee.resumed` |
| Terminate | `POST /api/employees/:id/terminate` | owner/admin; `onboarding\|active\|paused -> terminating`; body `{reason, effective_at?, task_disposition, reassign_to_employee_id?}`; emits `employee.termination_requested` |
| Reinstate | `POST /api/employees/:id/reinstate` | `terminated -> onboarding` within 30 days; emits `employee.reinstated` |
| Archive | `POST /api/employees/:id/archive` | `terminated -> archived`; auto-archive after 30 days on the drift scan |
| Resync | `POST /api/employees/:id/sync` | re-emits the pending request/change |
| Usage | `POST /api/employees/:id/usage` | period cost/tokens; idempotent per employee + period |
| Work | `GET /api/employees/:id/work` | tasks/action items linked by `agent_handle == owner_agent` |

**Termination confirmation.** A sync report with `reported_state: terminated` moves
`terminating -> terminated` only when all offboard checklist steps are confirmed
(`task_assignment_blocked`, `heartbeat_stopped`, `keys_revoked`, `tasks_reassigned`,
`context_access_revoked`, `agent_stopped`) and zero live keys remain
(`keys_revoked >= key_count`). `terminated_at` is the confirmation time. Otherwise the
employee stays `terminating`, `sync_state` becomes `drift`, and the report returns
`rejected[{reason: "termination_not_confirmed", missing, live_keys}]`.

**Drift / stale.** Reported state that differs from desired state sets `sync_state: drift`
and emits `employee.drift_detected`. Onboarding or termination unconfirmed after 15
minutes is marked `drift` by the scan. Sync status is `stale` when no report arrived in
15 minutes; the status lists `drift[]` and `unconfirmed_terminations[]`. The chief of staff
polls every 5 minutes (`pull_interval_seconds: 300`).

### REST sync (bearer workspace key, no cookies)

| Method | Path | Scope | Purpose |
| --- | --- | --- | --- |
| GET | `/api/sync/org?since=<cursor>&limit=<n>` | `workforce:read` | Org snapshot (org, teams, positions, employees, active reporting edges, contracts, cursor, version) plus change feed after `since` |
| POST | `/api/sync/report` | `workforce:sync` | Runtime facts, acks, discovered agents. Idempotent by `report_id` and `change_id`; structure fields rejected |
| GET | `/api/sync/status` | `workforce:read` | `last_synced_at`, `stale`, `pending_changes`, `drift[]`, `unconfirmed_terminations[]`, alerts, version |

Report body: `{report_id, ack_change_ids[], employees[], discovered_agents[], reported_at}`.
Employee entries accept only runtime fields: `employee_id` or `agent_handle`,
`reported_state`, `last_heartbeat_at`, `key_count`, `keys_revoked`, `cost_monthly_usd`,
`offboard_checklist{}`, `notes`, `error`. Structure fields (`display_name`, `team_id`,
`model`, `tools`, ...) are returned in `rejected[{reason: "structure_field_not_allowed"}]`.
Discovered agents land as `draft` with `source: reported` in the caller's workspace only.

### Webhooks (HMAC-signed, at-least-once)

`GET/POST /api/webhooks`, `GET/DELETE /api/webhooks/:id` (hosted owner/admin session, or
bearer key with `workforce:sync`). `POST {url, events?, description?}` returns the webhook
and a one-time `signing_secret` (derived from `WORKFORCE_WEBHOOK_SECRET` + webhook id; no
per-webhook secret is stored). Deliveries send:

- `X-Tenon-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`
- `X-Tenon-Event`, `X-Tenon-Delivery`, `X-Tenon-Timestamp`
- body `{event_id, event_type, workspace_id, created_at, data}`

Retries use exponential backoff (up to 5 attempts); `GET /api/webhooks/:id` lists recent
deliveries. Events: `employee.hire_requested`, `employee.activated`, `employee.paused`,
`employee.resumed`, `employee.termination_requested`, `employee.terminated`,
`employee.reinstated`, `employee.archived`, `employee.drift_detected`,
`employee.sync_failed`, `employee.created`.

### Authenticated MCP — OAuth 2.1 + Google delegation

`POST https://crew.tenon.page/mcp` is stateless Streamable HTTP JSON-RPC. It accepts either
an OAuth access token or a workspace key (`tnn_...`). Unauthenticated requests return 401
with `WWW-Authenticate: Bearer realm="workforce", resource_metadata="<issuer>/.well-known/oauth-protected-resource"`.

- Discovery: `GET /.well-known/oauth-protected-resource` (and `/mcp` suffix),
  `GET /.well-known/oauth-authorization-server`.
- Endpoints: `POST /register` (DCR; `https://` or loopback redirect URIs only),
  `GET/POST /authorize` (consent interstitial naming client, redirect host and scopes;
  `workforce:sync` is called out), `GET /callback` (Google code exchange; only `sub`/`email`
  are kept, never Google tokens), `POST /token` (authorization code + PKCE S256, refresh
  rotation), `POST /revoke`.
- Storage: top-level `workforce_oauth_clients`, `workforce_oauth_codes`,
  `workforce_oauth_tokens` (Firestore) / matching SQLite tables, each with an `expiresAt`
  TTL field. Tokens and codes are stored by SHA-256 hash only.
- Lifetimes: read access 1h / refresh 30d; `workforce:sync` access 15m / refresh 7d;
  refresh rotates and revokes the paired access token.
- Identity: token `sub`/`email` -> shared Tenon user -> membership. `workspace_id` is a
  selector and is required for every tool except `whoami`; a non-member workspace returns
  `404` (JSON-RPC `-32004`). `workforce:sync` writes additionally require an `owner` or
  `admin` role.
- Tools: `whoami`, `get_org_snapshot`, `get_change_feed`, `get_sync_status` (read);
  `submit_sync_report`, `report_usage` (sync). No destructive tools.
- Audit: one `mcp.tools/call` row per call with actor email, `client_id`, `client_name`,
  tool, workspace, outcome, request id, IP and args digest. Tokens/codes are never logged.
- Limits: 120 reads/min per token, 60 writes/min per token, 300/min per user; 429 with
  `Retry-After`.

Deploy env additions: `WORKFORCE_OAUTH_CONSENT_SECRET` (required in production; consent
fails closed without it) and `WORKFORCE_WEBHOOK_SECRET` (webhook signing master secret).
`WORKFORCE_PUBLIC_URL` is the OAuth issuer (`https://crew.tenon.page`).

## Auth and SSO skeleton

- **Open signup.** A Google account with no membership gets a personal workspace, an owner
  membership and an `org` record; there is no invite gate.
- **Host-only session.** Cookie `__Host-wf_session` is `Path=/`, `HttpOnly`, `SameSite=Lax`,
  `Secure`, with no `Domain`. OIDC binding uses `__Host-wf_oidc`. Sessions live in
  `wf_sessions` / `wf_oidc_states`, separate from the task service's cookies.
- **SSO token from tenon.page.** `GET /auth/sso?token=...` verifies:
  `wf1.<base64url(payload)>.<base64url(HMAC-SHA256("wf1.<payload>", key))>`.
  Payload claims: `iss: "tenon.page"`, `aud: "workforce"`, `sub`, `email`, `name`,
  `workspace_id`, `workspace_slug`, `workspace_name`, `role` (`owner|admin|manager|viewer`),
  `iat` and `exp` (unix seconds). The verifier requires `iat`, rejects an `iat` more than
  60s in the future, and rejects tokens whose lifetime (`exp - iat`) exceeds 300s. The SSO
  subject `sub` is stored as `sso_sub`, separate from `google_sub`; an existing user with
  the same verified email is linked to the SSO identity without overwriting `google_sub`.
  A valid token upserts the user, creates the workspace if missing, upserts the membership
  at the token role, and issues a session.
- **Membership check.** Every hosted UI/API request resolves the workspace and requires a
  membership row; a non-member gets 404, never data.

## Storage

SQLite tables: `org`, `team`, `position`, `employee`, `reporting_edge`, `contract`,
`employee_event`, `sync_change`, `summary` (each carries `workspace_id`), plus
`workspaces`, `workspace_members`, `users`, `wf_sessions`, `wf_oidc_states`, `workforce_api_keys`
and `audit`.

Firestore paths under the shared workspace tree:

- `workspaces/{wid}/teams/{id}`, `positions/{id}`, `employees/{id}`,
  `reporting_edges/{id}`, `contracts/{id}`, `employee_events/{id}`, `sync_changes/{id}`
- `workspaces/{wid}/audit/{audit_id}`; top-level `workforce_api_keys/{key_id}`
- `workspaces/{wid}/state/workforce_org` and `workspaces/{wid}/state/workforce_summary`

> Path note: the PRD sketches `org` at `workspaces/{wid}/org` and `summary` at
> `workspaces/{wid}/state/summary`. A Firestore document cannot sit directly under a
> workspace document without a collection, and `state/summary` is the task service's
> denormalized read model in the shared workspace. M0 uses `state/workforce_org` and
> `state/workforce_summary` so the two sub-services never overwrite each other.

Identity collections are shared with Tenon (`workspaces`, `slugs`, `users`,
`user_emails`, `workspaces/{wid}/members`), so `workspace_id` is the same across services.
`collectionGroup('members')` is already indexed in `firestore.indexes.json`; if the index
is absent, `listUserWorkspaces` falls back to the `users.workspace_ids` denormalized index.

## Seed fixture

`node scripts/seed-workforce.mjs [--db path] [--reset]` creates:

- Org `Tenon Crew` (UTC, USD)
- Teams: Leadership, Research, Delivery
- Positions: Chief of Staff, Research Lead, Research Analyst, Delivery Lead, QA Engineer,
  Backend Engineer (seat hierarchy via `reports_to_position_id`)
- Employees: Ada, Grace, Linus, Mira, Kit, Bob (all `active`)
- Reporting edges: exactly 2 (`Grace → Ada`, `Linus → Grace`); the remaining managers are
  resolved from the seat hierarchy for the chart.

The seed is idempotent in the sense that it refuses to overwrite a non-empty org unless
`--reset` is passed.

## Tests

```bash
node --test tests/workforce.test.mjs tests/workforce-auth.test.mjs tests/workforce-firestore.test.mjs
```

- `workforce.test.mjs`: seeded API + UI, create forms/API, validation, export/import
  round-trip, workspace isolation, `sync_change`/event storage.
- `workforce-auth.test.mjs`: open signup, host-only cookie, CSRF, cross-workspace denial,
  SSO token signature/audience/expiry/lifetime, SSO identity linking, viewer read-only
  enforcement, role-gated export.
- `workforce-firestore.test.mjs`: Firestore adapter parity against the in-memory fake,
  including the `state/workforce_*` paths and auth helpers.

## Deploy notes (for Otto)

- Build with `Dockerfile.workforce`; Cloud Run service `tenon-workforce` in `us-west1`,
  same GCP project as Tenon, Firestore Native `(default)`.
- Map `crew.tenon.page` to the service. Set `WORKFORCE_SURFACE=all` (or split `ui`/`api`
  surfaces later), `WORKFORCE_AUTH=google`, `WORKFORCE_STORE=firestore`,
  `WORKFORCE_FIRESTORE_PROJECT`, `WORKFORCE_PUBLIC_URL=https://crew.tenon.page`.
- Secrets: `WORKFORCE_SESSION_SECRET`, `WORKFORCE_GOOGLE_CLIENT_SECRET`,
  `WORKFORCE_SERVICE_TOKEN_KEY` (shared with tenon.page's token signer). No agent keys.
- Health check: `GET /health` → `{"ok":true,...}`.
- No new Firestore composite indexes are required beyond the existing workspace/members
  collection-group index; all org reads are per-workspace collections.

## Not in M0

Lifecycle transitions (`hire`, `pause`, `resume`, `terminate`, `reinstate`), sync client
and webhook/pull, chief-of-staff reports, drift detection, reviews, shared agents and
discovery, workspace API keys/scopes, task work view, on-prem export/import UI. Schema
fields for later milestones exist (`contract`, `employee_event`, `sync_change`, runtime
fields) but no M0 endpoint advances lifecycle state or claims an agent is running.
