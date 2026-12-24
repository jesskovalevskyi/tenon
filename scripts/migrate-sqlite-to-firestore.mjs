#!/usr/bin/env node
// Migration from the NAS SQLite export (or live SQLite DB) into Firestore (spec §7).
//
// Usage:
//   node scripts/migrate-sqlite-to-firestore.mjs --input export.json --dry-run
//   node scripts/migrate-sqlite-to-firestore.mjs --input export.json --project YOUR_GCP_PROJECT
//   node scripts/migrate-sqlite-to-firestore.mjs --sqlite /data/tasks.sqlite --dry-run
//
// Flags: --project, --input, --sqlite, --workspace (default ws_default), --dry-run,
//        --owner-email EMAIL (required for single-tenant sources), --migration-id (default sqlite_v2).
// Uses Application Default Credentials; no service-account JSON key.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SLUG,
  sha256Hex,
  goalOut,
  goalEventOut,
  taskOut,
  actionItemOut,
  eventOut,
  heartbeatOut,
  nowIso,
  findMigrationConflicts,
} from '../lib/core.mjs';

const REQUIRED_ARRAYS = ['tasks', 'action_items', 'goals', 'task_events', 'goal_events', 'heartbeats'];

export function validateExport(data) {
  const errors = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, errors: ['export must be a JSON object'], counts: {} };
  }
  for (const key of REQUIRED_ARRAYS) {
    if (!Array.isArray(data[key])) errors.push(`missing or non-array field: ${key}`);
  }
  if (errors.length) return { ok: false, errors, counts: {} };

  const goalIds = new Set();
  const taskIds = new Set();
  const itemIds = new Set();
  const dup = (label, seen, id) => {
    if (typeof id !== 'string' || !id) errors.push(`${label} has missing/invalid id`);
    else if (seen.has(id)) errors.push(`duplicate ${label} id: ${id}`);
    else seen.add(id);
  };
  for (const g of data.goals) dup('goal', goalIds, g.id);
  for (const t of data.tasks) dup('task', taskIds, t.id);
  for (const i of data.action_items) dup('action_item', itemIds, i.id);
  const miscByWorkspace = new Map();
  for (const g of data.goals) {
    if (g && g.is_misc === true) {
      const key = g.workspace_id || '';
      if (!miscByWorkspace.has(key)) miscByWorkspace.set(key, []);
      miscByWorkspace.get(key).push(g.id);
    }
  }
  for (const ids of miscByWorkspace.values()) {
    if (ids.length > 1) {
      errors.push(`workspace has more than one is_misc goal: ${ids.join(', ')}`);
    }
  }

  const taskById = new Map(data.tasks.map((t) => [t.id, t]));
  const childCounts = new Map();
  for (const t of data.tasks) {
    if (t.goal_id !== null && t.goal_id !== undefined && t.goal_id !== '' && !goalIds.has(t.goal_id)) {
      errors.push(`task ${t.id} references unknown goal_id ${t.goal_id}`);
    }
    if (t.action_item_id && !itemIds.has(t.action_item_id)) {
      errors.push(`task ${t.id} references unknown action_item_id ${t.action_item_id}`);
    }
    if (t.parent_id !== null && t.parent_id !== undefined) {
      if (typeof t.parent_id !== 'string' || !t.parent_id.trim()) {
        errors.push(`task ${t.id} has invalid parent_id`);
      } else if (t.parent_id === t.id) {
        errors.push(`task ${t.id} cannot be its own parent`);
      } else {
        const parent = taskById.get(t.parent_id);
        if (!parent) {
          errors.push(`task ${t.id} references unknown parent_id ${t.parent_id}`);
        } else {
          if (parent.parent_id) {
            errors.push(`task ${t.id} exceeds max depth 2 (parent ${t.parent_id} is itself a child)`);
          }
          if ((parent.goal_id ?? null) !== (t.goal_id ?? null)) {
            errors.push(`task ${t.id} parent ${t.parent_id} is in a different goal`);
          }
          childCounts.set(t.parent_id, (childCounts.get(t.parent_id) || 0) + 1);
        }
      }
    }
  }
  for (const [parentId, count] of childCounts.entries()) {
    if (count > 50) errors.push(`task ${parentId} has more than 50 children`);
  }
  for (const i of data.action_items) {
    if (!taskIds.has(i.task_id)) errors.push(`action_item ${i.id} references unknown task_id ${i.task_id}`);
  }
  for (const ev of data.task_events) {
    if (ev.task_id && !taskIds.has(ev.task_id)) errors.push(`task_event ${ev.id} references unknown task_id ${ev.task_id}`);
    if (ev.action_item_id && !itemIds.has(ev.action_item_id)) {
      errors.push(`task_event ${ev.id} references unknown action_item_id ${ev.action_item_id}`);
    }
  }
  for (const ev of data.goal_events) {
    if (!goalIds.has(ev.goal_id)) errors.push(`goal_event ${ev.id} references unknown goal_id ${ev.goal_id}`);
  }

  for (const key of ['workspaces', 'users', 'workspace_members', 'invites', 'api_keys']) {
    if (data[key] !== undefined && !Array.isArray(data[key])) {
      errors.push(`field ${key} must be an array when present`);
    }
  }
  if (Array.isArray(data.api_keys) && data.api_keys.length > 0) {
    errors.push('api_keys must not be included in a migration bundle; re-mint hosted keys after import');
  }
  if (Array.isArray(data.workspaces)) {
    const slugs = new Set();
    for (const w of data.workspaces) {
      if (w && w.slug) {
        if (slugs.has(w.slug)) errors.push(`duplicate workspace slug: ${w.slug}`);
        slugs.add(w.slug);
      }
    }
  }
  for (const conflict of findMigrationConflicts(data)) {
    if (conflict.kind === 'dedupe_key') {
      errors.push(`duplicate dedupe_key ${conflict.dedupe_key} on action items: ${conflict.item_ids.join(', ')}`);
    } else if (conflict.kind === 'task_open') {
      errors.push(`task ${conflict.task_id} has multiple open/deferred action items: ${conflict.item_ids.join(', ')}`);
    }
  }

  const counts = Object.fromEntries(REQUIRED_ARRAYS.map((k) => [k, data[k].length]));
  return { ok: errors.length === 0, errors, counts };
}

export function buildMigrationPlan(data, { workspaceId = DEFAULT_WORKSPACE_ID, ownerEmail = null } = {}) {
  const validation = validateExport(data);
  const dedupeGroups = new Map();
  for (const it of data.action_items || []) {
    if (!it.dedupe_key) continue;
    if (!dedupeGroups.has(it.dedupe_key)) dedupeGroups.set(it.dedupe_key, []);
    dedupeGroups.get(it.dedupe_key).push(it.id);
  }
  const openGroups = new Map();
  for (const it of data.action_items || []) {
    if (it.status !== 'open' && it.status !== 'deferred') continue;
    if (!openGroups.has(it.task_id)) openGroups.set(it.task_id, []);
    openGroups.get(it.task_id).push(it.id);
  }
  const duplicates = [];
  for (const [key, ids] of dedupeGroups.entries()) {
    if (ids.length > 1) duplicates.push({ kind: 'dedupe_key', dedupe_key: key, item_ids: ids });
  }
  for (const [taskId, ids] of openGroups.entries()) {
    if (ids.length > 1) duplicates.push({ kind: 'task_open', task_id: taskId, item_ids: ids });
  }
  return {
    dry_run: true,
    valid: validation.ok,
    errors: validation.errors,
    workspace: { id: workspaceId, slug: DEFAULT_WORKSPACE_SLUG, owner_invite_email: ownerEmail },
    counts: validation.counts,
    locks: {
      action_item_locks: dedupeGroups.size,
      task_open_locks: openGroups.size,
      slug_locks: 1,
    },
    duplicates,
  };
}

export async function runMigration({
  store,
  data,
  workspaceId = DEFAULT_WORKSPACE_ID,
  workspaceName = 'Default',
  workspaceSlug = DEFAULT_WORKSPACE_SLUG,
  ownerEmail = null,
  dryRun = false,
  source = 'export.json',
  sourceHash = null,
  migrationId = 'sqlite_v2',
  now = nowIso(),
  force = false,
}) {
  const validation = validateExport(data);
  if (!validation.ok) {
    const err = new Error(`Invalid export: ${validation.errors.slice(0, 5).join('; ')}`);
    err.errors = validation.errors;
    throw err;
  }
  if (dryRun) {
    return buildMigrationPlan(data, { workspaceId, ownerEmail });
  }
  if (!store || typeof store.importExportData !== 'function') {
    throw new Error('apply requires a Firestore store (TENON_STORE=firestore with TENON_FIRESTORE_PROJECT)');
  }
  return store.importExportData({
    workspaceId, workspaceName, workspaceSlug, ownerEmail, data, source, sourceHash, migrationId, now, force,
  });
}

function parseArgs(argv) {
  const args = { workspace: DEFAULT_WORKSPACE_ID, dryRun: false, ownerEmail: null, migrationId: 'sqlite_v2', force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--force') args.force = true;
    else if (a === '--project') args.project = argv[++i];
    else if (a === '--input') args.input = argv[++i];
    else if (a === '--sqlite') args.sqlite = argv[++i];
    else if (a === '--workspace') args.workspace = argv[++i];
    else if (a === '--owner-email') args.ownerEmail = argv[++i];
    else if (a === '--migration-id') args.migrationId = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

async function loadExportFromSqlite(dbPath) {
  const { createSqliteStore } = await import('../lib/store-sqlite.mjs');
  const store = createSqliteStore({ dbPath });
  await store.init();
  const ws = store.forWorkspace();
  const data = await ws.exportData();
  await store.close();
  return {
    exported_at: nowIso(),
    version: '0.1.0-m0',
    goals: data.goals.map(goalOut),
    goal_events: data.goal_events.map(goalEventOut),
    tasks: data.tasks.map(taskOut),
    action_items: data.action_items.map(actionItemOut),
    task_events: data.task_events.map(eventOut),
    heartbeats: data.heartbeats.map(heartbeatOut),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.input && !args.sqlite)) {
    console.log('Usage: migrate-sqlite-to-firestore.mjs (--input export.json | --sqlite tasks.sqlite) [--dry-run] [--force] [--project ID] [--workspace ws_default] [--owner-email EMAIL]');
    process.exit(args.help ? 0 : 1);
  }
  let data;
  let sourceHash;
  if (args.input) {
    const raw = fs.readFileSync(args.input, 'utf8');
    sourceHash = sha256Hex(raw);
    data = JSON.parse(raw);
  } else {
    data = await loadExportFromSqlite(args.sqlite);
    sourceHash = sha256Hex(JSON.stringify(data));
  }

  const hasV1Workspaces = Array.isArray(data.workspaces) && data.workspaces.length > 0;
  if (!args.ownerEmail && !hasV1Workspaces) {
    console.error('--owner-email is required for a single-tenant source');
    process.exit(1);
  }

  const validation = validateExport(data);
  if (!validation.ok) {
    console.error(JSON.stringify({ ok: false, errors: validation.errors }, null, 2));
    process.exit(1);
  }

  if (args.dryRun) {
    const plan = buildMigrationPlan(data, { workspaceId: args.workspace, ownerEmail: args.ownerEmail });
    plan.source = args.input ? path.basename(args.input) : args.sqlite;
    plan.source_hash = sourceHash;
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (!args.project && !process.env.TENON_FIRESTORE_PROJECT) {
    throw new Error('--project (or TENON_FIRESTORE_PROJECT) is required unless --dry-run is set');
  }
  const { createFirestoreStore } = await import('../lib/store-firestore.mjs');
  const store = await createFirestoreStore({ projectId: args.project || process.env.TENON_FIRESTORE_PROJECT });
  const result = await runMigration({
    store,
    data,
    workspaceId: args.workspace,
    ownerEmail: args.ownerEmail,
    dryRun: false,
    source: args.input ? path.basename(args.input) : args.sqlite,
    sourceHash,
    migrationId: args.migrationId,
    force: args.force,
  });
  console.log(JSON.stringify(result, null, 2));
  await store.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  });
}
