# Workspace deletion runbook

Date: 2026-12-24. Owner: Bob (engineering). Operator: Jess / Otto.
Commitment: `docs/privacy.md` says a workspace deletion request is completed within 30 days.
This is the procedure that honours it.

The operator CLI (`scripts/admin.mjs delete-workspace`) hard-deletes a workspace and its tenant
data and appends a `workspace.delete` audit event. It works against SQLite (self-host/local) and
Firestore (hosted). `scripts/` is not copied into the production image, so run the command from a
checkout of the repo (a workstation or Cloud Shell), not from inside Cloud Run.

## What is deleted and what is kept

Deleted:

- The workspace record and its slug lock (the slug becomes reusable).
- Memberships (`workspace_members` rows / `workspaces/{id}/members`).
- Invites and invite locks.
- API keys for the workspace.
- Goals, tasks, action items (including the open queue), task events, goal events, heartbeats.
- The denormalized summary and per-workspace dedupe/open locks (Firestore).
- The deleted workspace id is removed from each member's `users/{uid}.workspace_ids` index
  (Firestore). The user account itself is not deleted; account deletion is a separate request.

Kept:

- **Audit events** (`audit_events`) for that workspace, including the new `workspace.delete`
  event. They are the security log and follow the 12-month retention in `docs/security.md`; they
  contain actor, workspace, target, request id and counts, not task/goal content. This is the
  "records we must keep for security or legal reasons" carve-out in `docs/privacy.md`.
- **Global user accounts** (`users`, `user_emails`), unless the request also asks for account
  deletion (separate procedure).
- **Google Cloud request logs** (up to 30 days), managed by Cloud Logging, not by the app.
- Sessions for users who belong to other workspaces; workspace access is gone because the
  workspace and its keys are gone.

## Preconditions

1. The request is verified (the requester is authorised for the workspace; record the ticket or
   email in the request id). Do not delete on an unverified chat message alone.
2. Identify the exact workspace slug or id. Prefer the id (`ws_…`) if the slug is ambiguous.
3. Authenticate Application Default Credentials for the target project and confirm the target
   database. For hosted production the project is `gen-lang-client-0666974601` and the database is
   `(default)` unless the Cloud Run service sets `TENON_FIRESTORE_DATABASE` differently; staging
   uses `tenon-dev`. **Check the Cloud Run env before running against a named database.**
4. The operator needs Firestore read/write permission on that database (for example
   `roles/datastore.user` on the project). No service-account JSON keys are used.
5. `node` 24 and `npm ci` (or `npm ci --omit=dev`) are installed in the checkout.

## Procedure — hosted (Firestore)

From the repo checkout at the commit that contains this runbook:

```bash
export TENON_STORE=firestore
export TENON_FIRESTORE_PROJECT=gen-lang-client-0666974601
export TENON_FIRESTORE_DATABASE='(default)'   # staging: tenon-dev
gcloud auth application-default login
```

### 1. Dry run

```bash
node scripts/admin.mjs delete-workspace --workspace <slug-or-id> --dry-run
```

Check the JSON:

- `workspace.id` / `workspace.slug` are the intended workspace.
- `deleted` counts match what you expect (tasks, goals, action_items, task_events, goal_events,
  heartbeats, members, invites, api_keys, locks, summary). A zero count is fine for an empty
  workspace.
- `dry_run: true`, `audit_event_id: null`. Nothing was changed.

### 2. Execute

`--confirm` must repeat the workspace slug or id. The default workspace (`ws_default`) is refused
unless `--allow-default` is passed; do not pass it without a separate decision.

```bash
node scripts/admin.mjs delete-workspace \
  --workspace <slug-or-id> \
  --confirm <slug-or-id> \
  --actor ops@example.com \
  --request-id <ticket-or-email-ref>
```

The command prints one JSON object:

```json
{
  "workspace": { "id": "ws_…", "name": "…", "slug": "…" },
  "dry_run": false,
  "deleted": { "tasks": 0, "goals": 0, "action_items": 0, "task_events": 0, "goal_events": 0, "heartbeats": 0, "members": 0, "invites": 0, "api_keys": 0, "locks": 0, "summary": 1 },
  "audit_event_id": "aud_…",
  "deleted_at": "2026-12-24T…Z"
}
```

Record `workspace.id`, `deleted`, `audit_event_id` and `deleted_at` in the ticket. The command is
not reversible; if the requester may need their data, complete an export first
(`/w/:slug/export` or `/api/export`).

### 3. Verify

The workspace must no longer resolve and the audit record must exist. This read-only check does
not call `init()`:

```bash
node --input-type=module -e '
import { createFirestoreStore } from "./lib/store-firestore.mjs";
const store = await createFirestoreStore({ projectId: process.env.TENON_FIRESTORE_PROJECT });
const ws = await store.resolveWorkspace("<slug-or-id>");
const audit = (await store.listAuditEvents("<ws_id>", { limit: 100 }))
  .filter((e) => e.action === "workspace.delete");
console.log(JSON.stringify({ workspace: ws, audit }, null, 2));
await store.close();
'
```

Expected: `workspace: null`, and one `workspace.delete` event with the operator, request id and
counts. The workspace slug can be reused by a new workspace (the old id must not be reused).
Optionally confirm in the Firestore console that `workspaces/{id}`, `slugs/{slug}` and the
workspace's `api_keys` documents are gone.

## Procedure — SQLite (self-host / local)

Stop the service first if possible, or accept a short write race; the delete runs in one
transaction and is fast.

```bash
export TENON_STORE=sqlite
export TASKS_DB=/data/tasks.sqlite   # path to the target database
node scripts/admin.mjs delete-workspace --workspace <slug-or-id> --dry-run
node scripts/admin.mjs delete-workspace \
  --workspace <slug-or-id> --confirm <slug-or-id> \
  --actor ops@example.com --request-id <ticket-or-email-ref>
```

The same dry-run/confirm/audit behaviour applies. SQLite `audit_events` are kept under the same
12-month retention.

## Failure and retry

- Deletion deletes tenant documents first and the root workspace document last. If a run fails
  partway, the workspace still resolves; re-run the dry run and the delete. Firestore batches are
  chunked at 500 writes.
- If the delete succeeds but the audit append fails, the CLI exits non-zero after the data is
  gone. Re-run is a 404 because the workspace is gone; append the audit event manually only after
  confirming the workspace is absent, and record the failure in the ticket.
- There is no rollback. The only recovery is restoring from a backup, if one exists; do not
  promise recovery in the request response.

## Release / deploy notes (Otto)

- No new environment variables, secrets, Firestore indexes, TTL policies, migrations or IAM
  changes are required for the runtime service.
- The CLI is operator-run from a checkout; it is not in the Docker image. No deploy is required
  to run it after the change is merged to `main`.
- The operator running the CLI needs Firestore read/write on the target database (or write access
  to the SQLite file for self-host).
- If a future change adds a new collection under `workspaces/{id}/...`, add it to
  `WORKSPACE_DELETE_SUBCOLLECTIONS` in `lib/store-firestore.mjs` and to this runbook.
