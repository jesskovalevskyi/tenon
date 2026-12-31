#!/usr/bin/env node
// Operator CLI for workspace bootstrap and summary reconcile (spec §7 Phase 0).
//
//   node scripts/admin.mjs create-workspace --name "Acme" --slug acme --owner-email owner@example.com
//   node scripts/admin.mjs ensure-workspace [--id ws_default] [--name Default] [--slug default]
//   node scripts/admin.mjs reconcile --workspace ws_default
//   node scripts/admin.mjs delete-workspace --workspace acme --confirm acme --actor ops@example.com
//   node scripts/admin.mjs delete-workspace --workspace acme --dry-run
//   node scripts/admin.mjs assign-unowned --workspace acme --to owner@example.com [--actor ops@example.com] [--dry-run]
//   node scripts/admin.mjs backfill-task-owners [--workspace acme] [--dry-run]
//
// Store is selected by TENON_STORE (sqlite default, or firestore with TENON_FIRESTORE_PROJECT).
// Arguments are validated before opening the store.

import { pathToFileURL } from 'node:url';
import {
  newId, nowIso, DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_SLUG,
  WORKSPACE_SLUG_MAX, WORKSPACE_SLUG_RE,
} from '../lib/core.mjs';

function validateSlug(slug) {
  if (slug && slug.length > WORKSPACE_SLUG_MAX) {
    throw new Error(`--slug is too long (max ${WORKSPACE_SLUG_MAX} chars)`);
  }
  if (!slug || !WORKSPACE_SLUG_RE.test(slug)) {
    throw new Error('--slug is required and must match ^[a-z0-9][a-z0-9-]*$');
  }
}

export function validateCreateWorkspaceArgs(opts) {
  const name = String(opts.name || '').trim();
  const slug = String(opts.slug || '').trim().toLowerCase();
  if (!name) throw new Error('--name is required');
  validateSlug(slug);
  if (!opts.ownerEmail && !opts.ownerUserId) {
    throw new Error('--owner-email is required (or --owner-user-id)');
  }
}

export async function runCreateWorkspace(store, opts) {
  const name = String(opts.name || '').trim();
  const slug = String(opts.slug || '').trim().toLowerCase();
  if (!name) throw new Error('--name is required');
  validateSlug(slug);
  const id = opts.id || newId('ws');
  const ownerEmail = opts.ownerEmail ? String(opts.ownerEmail).trim().toLowerCase() : null;
  const ownerUserId = opts.ownerUserId || null;
  const createdBy = opts.createdBy || 'admin-cli';
  const inviteId = opts.inviteId || (ownerEmail ? newId('inv') : null);
  const result = await store.createWorkspace({
    id, name, slug, createdBy, ownerEmail, ownerUserId, inviteId, now: nowIso(),
  });
  return {
    workspace: result.workspace,
    invite: result.invite || null,
  };
}

export function validateEnsureWorkspaceArgs(opts) {
  const slug = String(opts.slug || DEFAULT_WORKSPACE_SLUG).trim().toLowerCase();
  validateSlug(slug);
  if (opts.id !== undefined && !String(opts.id).trim()) throw new Error('--id must be non-empty');
}

// Dev-only helper: create the workspace if absent, otherwise return the existing one.
export async function runEnsureWorkspace(store, opts = {}) {
  const id = opts.id || DEFAULT_WORKSPACE_ID;
  const name = String(opts.name || 'Default').trim();
  const slug = String(opts.slug || DEFAULT_WORKSPACE_SLUG).trim().toLowerCase();
  validateEnsureWorkspaceArgs({ ...opts, id, slug });
  const existing = await store.resolveWorkspace(id);
  if (existing) {
    return { workspace: existing, created: false };
  }
  const existingSlug = await store.resolveWorkspace(slug);
  if (existingSlug) {
    throw new Error(`Workspace slug already exists: ${slug}`);
  }
  const result = await store.createWorkspace({
    id, name, slug, createdBy: 'admin-cli', now: nowIso(),
  });
  return { workspace: result.workspace, created: true };
}

export function validateReconcileArgs(opts) {
  const workspace = String(opts.workspace || DEFAULT_WORKSPACE_ID).trim();
  if (!workspace) throw new Error('--workspace must be non-empty');
  return workspace;
}

export function validateCreateInviteArgs(opts) {
  const workspace = String(opts.workspace || '').trim();
  if (!workspace) throw new Error('--workspace is required (slug or id)');
  const email = String(opts.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('--email is required and must be a valid email');
  }
  const role = String(opts.role || 'member').trim().toLowerCase();
  if (!['owner', 'member'].includes(role)) {
    throw new Error('--role must be owner or member');
  }
  return { workspace, email, role };
}

export async function runCreateInvite(store, opts) {
  const { workspace: workspaceRef, email, role } = validateCreateInviteArgs(opts);
  const workspace = await store.resolveWorkspace(workspaceRef);
  if (!workspace) throw new Error(`Workspace not found: ${workspaceRef}`);
  const invite = await store.createInvite(workspace.id, {
    id: opts.inviteId || newId('inv'),
    email,
    role,
    invitedBy: opts.invitedBy || 'admin-cli',
    now: nowIso(),
  });
  return { workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug }, invite };
}

export async function runReconcile(store, opts = {}) {
  const workspaceRef = validateReconcileArgs(opts);
  const workspace = await store.resolveWorkspace(workspaceRef);
  if (!workspace) throw new Error(`Workspace not found: ${workspaceRef}`);
  if (typeof store.reconcileWorkspaceSummary === 'function') {
    return store.reconcileWorkspaceSummary(workspace.id, { now: nowIso() });
  }
  const ws = store.forWorkspace(workspace.id);
  if (ws && typeof ws.reconcileSummary === 'function') {
    return ws.reconcileSummary({ now: nowIso() });
  }
  throw new Error('reconcile requires TENON_STORE=firestore');
}

export function validateAssignUnownedArgs(opts = {}) {
  const workspace = String(opts.workspace || '').trim();
  if (!workspace) throw new Error('--workspace is required (slug or id)');
  const email = String(opts.to || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('--to is required and must be a valid email');
  }
  return { workspace, email };
}

export async function runAssignUnowned(store, opts = {}) {
  const { workspace: workspaceRef, email } = validateAssignUnownedArgs(opts);
  const workspace = await store.resolveWorkspace(workspaceRef);
  if (!workspace) throw new Error(`Workspace not found: ${workspaceRef}`);
  const user = await store.getUserByEmail(email);
  if (!user) throw new Error(`No user with email: ${email}`);
  const member = await store.getMembership(workspace.id, user.id);
  if (!member) throw new Error(`User ${email} is not a current member of ${workspace.slug}`);
  const ws = store.forWorkspace(workspace.id);
  const result = await ws.assignUnowned({
    toUserId: user.id,
    actor: opts.actor ? String(opts.actor).trim() : 'admin-cli',
    now: nowIso(),
    dryRun: Boolean(opts.dryRun),
  });
  return {
    workspace: { id: workspace.id, slug: workspace.slug },
    to: { user_id: user.id, email: user.email, name: user.name ?? null },
    dry_run: Boolean(opts.dryRun),
    ...result,
  };
}

export async function runBackfillTaskOwners(store, opts = {}) {
  let workspaceId = null;
  if (opts.workspace) {
    const workspace = await store.resolveWorkspace(String(opts.workspace).trim());
    if (!workspace) throw new Error(`Workspace not found: ${opts.workspace}`);
    workspaceId = workspace.id;
  }
  const result = await store.backfillTaskOwners({
    workspaceId,
    actor: opts.actor ? String(opts.actor).trim() : 'system:backfill',
    now: nowIso(),
    dryRun: Boolean(opts.dryRun),
  });
  return { dry_run: Boolean(opts.dryRun), ...result };
}

export function validateDeleteWorkspaceArgs(opts = {}) {
  const workspace = String(opts.workspace || '').trim();
  if (!workspace) throw new Error('--workspace is required (slug or id)');
  const dryRun = Boolean(opts.dryRun);
  const confirm = opts.confirm === undefined || opts.confirm === null ? '' : String(opts.confirm).trim();
  if (!dryRun && !confirm) {
    throw new Error('--confirm <slug-or-id> is required (or pass --dry-run)');
  }
  const actor = opts.actor === undefined || opts.actor === null ? '' : String(opts.actor).trim();
  if (opts.actor !== undefined && !actor) {
    throw new Error('--actor must be non-empty');
  }
  if (!dryRun && !actor) {
    throw new Error('--actor is required for a real delete (or pass --dry-run)');
  }
  if (opts.requestId !== undefined && opts.requestId !== null && !String(opts.requestId).trim()) {
    throw new Error('--request-id must be non-empty when supplied');
  }
  return { workspace, dryRun, confirm };
}

// Hard-delete a workspace and its tenant data. Requires either --dry-run or a typed
// --confirm matching the resolved workspace id or slug. The default workspace is
// protected unless --allow-default is passed.
export async function runDeleteWorkspace(store, opts = {}) {
  const { workspace: workspaceRef, dryRun, confirm } = validateDeleteWorkspaceArgs(opts);
  const workspace = await store.resolveWorkspace(workspaceRef);
  if (!workspace) throw new Error(`Workspace not found: ${workspaceRef}`);
  if (!dryRun) {
    const matches = confirm === workspace.id
      || confirm.toLowerCase() === String(workspace.slug || '').toLowerCase();
    if (!matches) {
      throw new Error(`--confirm must match the workspace id or slug (${workspace.id} / ${workspace.slug})`);
    }
  }
  if (workspace.id === DEFAULT_WORKSPACE_ID && !opts.allowDefault) {
    throw new Error('Refusing to delete the default workspace without --allow-default');
  }
  return store.deleteWorkspace(workspace.id, {
    actor: opts.actor ? String(opts.actor).trim() : 'admin-cli',
    requestId: opts.requestId ? String(opts.requestId).trim() : null,
    dryRun,
    now: nowIso(),
  });
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--name') args.name = rest[++i];
    else if (a === '--slug') args.slug = rest[++i];
    else if (a === '--owner-email') args.ownerEmail = rest[++i];
    else if (a === '--owner-user-id') args.ownerUserId = rest[++i];
    else if (a === '--id') args.id = rest[++i];
    else if (a === '--invite-id') args.inviteId = rest[++i];
    else if (a === '--workspace') args.workspace = rest[++i];
    else if (a === '--email') args.email = rest[++i];
    else if (a === '--role') args.role = rest[++i];
    else if (a === '--invited-by') args.invitedBy = rest[++i];
    else if (a === '--confirm') args.confirm = rest[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--allow-default') args.allowDefault = true;
    else if (a === '--actor') args.actor = rest[++i];
    else if (a === '--to') args.to = rest[++i];
    else if (a === '--request-id') args.requestId = rest[++i];
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

const USAGE = `Usage:
  admin.mjs create-workspace --name NAME --slug SLUG --owner-email EMAIL [--id ws_...]
  admin.mjs create-invite --workspace SLUG_OR_ID --email EMAIL [--role owner|member]
  admin.mjs ensure-workspace [--id ws_default] [--name Default] [--slug default]
  admin.mjs reconcile --workspace ws_default
  admin.mjs delete-workspace --workspace SLUG_OR_ID --confirm SLUG_OR_ID --actor ACTOR [--request-id ID]
  admin.mjs delete-workspace --workspace SLUG_OR_ID --dry-run
  admin.mjs assign-unowned --workspace SLUG_OR_ID --to EMAIL [--actor ACTOR] [--dry-run]
  admin.mjs backfill-task-owners [--workspace SLUG_OR_ID] [--actor ACTOR] [--dry-run]`;

async function createStore() {
  const kind = String(process.env.TENON_STORE || 'sqlite').toLowerCase();
  const { resolveAttachmentStorage } = await import('../lib/attachments.mjs');
  const dbPath = process.env.TASKS_DB || '/data/tasks.sqlite';
  const attachmentStorage = resolveAttachmentStorage({ storeKind: kind, dbPath });
  if (kind === 'firestore') {
    const { createFirestoreStore } = await import('../lib/store-firestore.mjs');
    const store = await createFirestoreStore({
      projectId: process.env.TENON_FIRESTORE_PROJECT || null,
      attachmentStorage,
    });
    await store.init();
    return store;
  }
  const { createSqliteStore } = await import('../lib/store-sqlite.mjs');
  const store = createSqliteStore({ dbPath, attachmentStorage });
  await store.init();
  return store;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !['create-workspace', 'create-invite', 'ensure-workspace', 'reconcile', 'delete-workspace', 'assign-unowned', 'backfill-task-owners'].includes(args.command)) {
    console.log(USAGE);
    process.exit(args.help ? 0 : 1);
  }
  // Validate arguments before opening the store so bad args do not touch /data.
  if (args.command === 'create-workspace') validateCreateWorkspaceArgs(args);
  else if (args.command === 'create-invite') validateCreateInviteArgs(args);
  else if (args.command === 'ensure-workspace') validateEnsureWorkspaceArgs(args);
  else if (args.command === 'reconcile') validateReconcileArgs(args);
  else if (args.command === 'delete-workspace') validateDeleteWorkspaceArgs(args);
  else if (args.command === 'assign-unowned') validateAssignUnownedArgs(args);

  const store = await createStore();
  try {
    let result;
    if (args.command === 'create-workspace') result = await runCreateWorkspace(store, args);
    else if (args.command === 'create-invite') result = await runCreateInvite(store, args);
    else if (args.command === 'ensure-workspace') result = await runEnsureWorkspace(store, args);
    else if (args.command === 'reconcile') result = await runReconcile(store, args);
    else if (args.command === 'delete-workspace') result = await runDeleteWorkspace(store, args);
    else if (args.command === 'assign-unowned') result = await runAssignUnowned(store, args);
    else result = await runBackfillTaskOwners(store, args);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  });
}
