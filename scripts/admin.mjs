#!/usr/bin/env node
// Operator CLI for workspace bootstrap (spec §2.3 / Phase 0).
//
//   node scripts/admin.mjs create-workspace --name "Acme" --slug acme --owner-email owner@example.com
//
// Store is selected by TENON_STORE (sqlite default, or firestore with TENON_FIRESTORE_PROJECT).
// Creates the workspace, the slug lock, and a pending owner invite in one transaction.

import { pathToFileURL } from 'node:url';
import { newId, nowIso } from '../lib/core.mjs';

export async function runCreateWorkspace(store, opts) {
  const name = String(opts.name || '').trim();
  const slug = String(opts.slug || '').trim().toLowerCase();
  if (!name) throw new Error('--name is required');
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error('--slug is required and must match ^[a-z0-9][a-z0-9-]*$');
  }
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
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

async function createStore() {
  const kind = String(process.env.TENON_STORE || 'sqlite').toLowerCase();
  if (kind === 'firestore') {
    const { createFirestoreStore } = await import('../lib/store-firestore.mjs');
    const store = await createFirestoreStore({ projectId: process.env.TENON_FIRESTORE_PROJECT || null });
    await store.init();
    return store;
  }
  const { createSqliteStore } = await import('../lib/store-sqlite.mjs');
  const store = createSqliteStore({ dbPath: process.env.TASKS_DB || '/data/tasks.sqlite' });
  await store.init();
  return store;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.command !== 'create-workspace') {
    console.log('Usage: admin.mjs create-workspace --name NAME --slug SLUG --owner-email EMAIL [--id ws_...]');
    process.exit(args.help ? 0 : 1);
  }
  const store = await createStore();
  try {
    const result = await runCreateWorkspace(store, args);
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
