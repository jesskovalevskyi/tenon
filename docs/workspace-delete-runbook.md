# Workspace deletion runbook

Date: 2026-12-27. Owner: Bob (engineering). Operator: Jess / Otto.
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
- Action-item image attachment metadata (`attachments` lookup documents/rows) and the stored
  image objects under `workspaces/{id}/action-items/...` in the attachments bucket (or the local
  attachments directory). Objects are deleted before the Firestore/SQLite metadata, so a failed
  run can be retried.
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

1. The request is verified: the requester is the workspace owner and emails from the workspace
   owner's Google account address. Record the ticket or email in the request id. Do not delete on
   an unverified chat message alone. A real delete requires `--actor` (who ran it); `--request-id`
   is recommended and recorded in the audit event.
2. Identify the exact workspace slug or id. Prefer the id (`ws_…`) if the slug is ambiguous.
3. Authenticate Application Default Credentials for the target project and confirm the target
   database. For hosted production the project is `your-gcp-project-id` and the database is
   `(default)` unless the Cloud Run service sets `TENON_FIRESTORE_DATABASE` differently; staging
   uses `tenon-dev`. **Check the Cloud Run env before running against a named database.**
4. The operator needs Firestore read/write permission on that database (for example
   `roles/datastore.user` on the project). No service-account JSON keys are used.
5. `node` 24 and `npm ci` (or `npm ci --omit=dev`) are installed in the checkout.

## Procedure — hosted (Firestore)

From the repo checkout at the commit that contains this runbook:

```bash
export TENON_STORE=firestore
export TENON_FIRESTORE_PROJECT=your-gcp-project-id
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
  heartbeats, members, invites, api_keys, attachments, metrics, locks, summary). A zero count is fine for an empty
  workspace.
- `dry_run: true`, `audit_event_id: null`. Nothing was changed.

### 2. Quiesce writes (required)

The Firestore delete is **not transactional across collections**: it enumerates the workspace's
subcollections, deletes those documents in batches, and deletes the root `workspaces/{id}` document
last. A request that already resolved the workspace can write a task, action item or heartbeat
while the delete is running; that write lands under `workspaces/{id}/...` after the subcollection
was enumerated, and Firestore allows subcollections under a deleted parent, so it survives as an
orphan tenant document.

Before deleting, stop writes for the workspace for the duration of the run:

- Preferred: stop the Cloud Run service (or scale it to zero / remove its ingress) so no request
  can reach the store.
- If the service must stay up, block write traffic at the edge (maintenance page / deny API
  writes). Revoking API keys alone is not enough: already-authenticated sessions can still write.

Wait until in-flight requests have finished (Cloud Run request metrics/logs quiet for a minute or
two), then run the delete. Restore traffic after step 4 confirms the workspace is gone. If you
cannot quiesce traffic, after the delete check the Firestore console for any documents left under
`workspaces/{id}/...` and remove them; the root document is gone, so the CLI will not find the
workspace for a second run.

### 3. Execute

`--confirm` must repeat the workspace slug or id. `--actor` is required for a real delete;
`--request-id` is recommended and should carry the ticket or email reference. The default
workspace (`ws_default`) is refused unless `--allow-default` is passed; do not pass it without a
separate decision.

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
  "deleted": { "tasks": 0, "goals": 0, "action_items": 0, "task_events": 0, "goal_events": 0, "heartbeats": 0, "members": 0, "invites": 0, "api_keys": 0, "metrics": 0, "locks": 0, "summary": 1 },
  "audit_event_id": "aud_…",
  "deleted_at": "2026-12-24T…Z"
}
```

Record `workspace.id`, `deleted`, `audit_event_id` and `deleted_at` in the ticket. The command is
not reversible; if the requester may need their data, complete an export first
(`/w/:slug/export` or `/api/export`).

### 4. Verify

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

The same dry-run/confirm/audit behaviour applies. `--actor` is required for a real delete;
`--request-id` is recommended and should carry the ticket or email reference. SQLite
`audit_events` are kept under the same 12-month retention.

### Verify

The workspace must no longer resolve and the `workspace.delete` audit record must exist:

```bash
TASKS_DB=/data/tasks.sqlite node --input-type=module -e '
import { createSqliteStore } from "./lib/store-sqlite.mjs";
const store = createSqliteStore({ dbPath: process.env.TASKS_DB });
const ws = store.resolveWorkspace("<slug-or-id>");
const audit = store.listAuditEvents("<ws_id>", { limit: 100 })
  .filter((e) => e.action === "workspace.delete");
console.log(JSON.stringify({ workspace: ws, audit }, null, 2));
await store.close();
'
```

Expected: `workspace: null`, and one `workspace.delete` event with the operator (`actor`),
`request_id` and `metadata.counts`. The slug can be reused by a new workspace (the old id must not
be reused).

## Account deletion

Commitment: `docs/privacy.md` and the `/support` page say an account deletion request is completed
within 30 days, apart from records we must keep for security or legal reasons. Account deletion
combines the workspace procedure above with removing the user record; there is no separate
`delete-account` CLI, so use raw SQL (SQLite) or the Firestore console (hosted).

### Preconditions

1. The request is verified: the requester emails from the account's Google address (the email on
   the `users` record). Record the ticket or email in the request id. Do not delete on an
   unverified message alone.
2. Identify the user id (`usr_…`) from the account email:
   - SQLite: `SELECT id, email FROM users WHERE email = ?` (lowercase the address).
   - Firestore: read `user_emails/{email}` for `user_id`; the user document is `users/{uid}`.
3. List the workspaces the user belongs to and their role (`owner` or `member`).
4. Confirm with the requester whether they want an export before deletion; complete it first if
   so (`/w/:slug/export` or `/api/export`).

### Procedure

1. **Workspaces owned by the user.** For each workspace where the user's role is `owner`, check
   the other members.
   - If another owner already exists, do not delete the workspace; continue with step 2 for it.
   - Otherwise, if other members exist, offer to transfer ownership to one of them. If they
     accept, make them an owner in Settings > Members (or
     `store.setMemberRole(workspaceId, userId, 'owner')`) and continue with step 2 for that
     workspace instead of deleting it.
   - If the workspace has no other members, or no other member accepts, notify the remaining
     members by email that the workspace and their data in it will be deleted, then run the
     workspace deletion procedure above (dry run, quiesce writes, execute, verify). This deletes
     the workspace data, memberships, invites and API keys.
2. **Workspaces owned by someone else.** Remove the user's membership with
   `store.removeMember(workspaceId, userId)` (or have the workspace owner remove them in the
   Members page). This deletes the membership, revokes the user's sessions and revokes keys the
   user created in that workspace; the other workspace's data stays. Also, in every workspace that
   was not deleted in step 1, remove the user's email address from invite history:
   - SQLite: `UPDATE invites SET email = 'removed-' || id || '@deleted.invalid' WHERE lower(email) = lower(?);`
     and `UPDATE invites SET invited_by = 'removed@deleted.invalid' WHERE lower(invited_by) = lower(?);`
   - Firestore: query the `invites` collection group for documents where `email == <address>`,
     and separately where `invited_by == <address>`; set `email` to
     `removed-<invite id>@deleted.invalid` and `invited_by` to `removed@deleted.invalid`. Delete
     any `workspaces/{wid}/invite_locks/{sha256(email)}` document whose `email` is the address.
   The placeholder includes the invite id so the unique pending index still holds; the invite
   keeps its role, status and dates.
3. **User record.**
   - SQLite: `DELETE FROM users WHERE id = ?` and `DELETE FROM sessions WHERE user_id = ?`.
   - Firestore: delete `users/{uid}`, the `user_emails/{email}` lock, and every `sessions`
     document where `user_id == uid`.
4. **Verify.** The user record, email lock and sessions are gone; owned workspaces no longer
   resolve; the user has no remaining `workspace_members` rows / member documents.

### What is kept

- **Audit events** (`audit_events`) for up to 12 months; they hold actor, workspace, target,
  request id and counts, not task/goal content.
- **Workspace invite history** in workspaces not deleted with the account, with the user's email
  address replaced by a non-identifying placeholder; the role, status and dates are kept.
- **Google Cloud request logs** (up to 30 days).

## Failure and retry

The behaviour on failure differs by store.

**SQLite.** The delete and the `workspace.delete` audit insert run in one transaction
(`BEGIN IMMEDIATE` … `COMMIT`). If any statement fails, including the audit insert, the
transaction rolls back: the workspace and all tenant rows are still present, the CLI exits
non-zero, and nothing is half-deleted. Fix the cause and re-run the same command (dry run first
if you want); do **not** append an audit event manually. A successful re-run deletes normally.

**Firestore.** Deletion is not transactional. Tenant documents are deleted in batches (chunked at
500 writes) and the root workspace document is deleted last, so if a run fails partway the
workspace still resolves and some tenant data may already be gone; re-run the dry run and the
delete. If the delete succeeds but the audit append fails, the CLI exits non-zero after the data
is gone: re-running returns "Workspace not found" (404). Confirm the workspace is absent, append
the `workspace.delete` audit event manually (actor, workspace id, request id, counts from the
JSON output), and record the failure in the ticket. Quiesce writes before retrying as in step 2.

**Both stores.** There is no rollback. The only recovery is restoring from a backup, if one
exists; do not promise recovery in the request response.

## Release / deploy notes (Otto)

- No new environment variables, secrets, Firestore indexes, TTL policies, migrations or IAM
  changes are required for the runtime service.
- The CLI is operator-run from a checkout; it is not in the Docker image. No deploy is required
  to run it after the change is merged to `main`.
- The operator running the CLI needs Firestore read/write on the target database (or write access
  to the SQLite file for self-host).
- If a future change adds a new collection under `workspaces/{id}/...`, add it to
  `WORKSPACE_DELETE_SUBCOLLECTIONS` in `lib/store-firestore.mjs` and to this runbook.
