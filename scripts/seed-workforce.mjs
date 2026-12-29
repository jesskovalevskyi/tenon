#!/usr/bin/env node
// Seed the M0 fixture into a Workforce workspace: 1 org, 3 teams, 6 positions,
// 6 employees, 2 reporting edges. Safe to re-run with --reset.
//
// Usage:
//   node scripts/seed-workforce.mjs [--db ./workforce.sqlite] [--workspace wf_default]
//   node scripts/seed-workforce.mjs --store firestore --firestore-project <id> --workspace ws_x
//   node scripts/seed-workforce.mjs --reset

import {
  DEFAULT_WORKFORCE_WORKSPACE_ID,
  DEFAULT_WORKFORCE_WORKSPACE_SLUG,
  slugify,
} from '../lib/workforce-core.mjs';
import { createSqliteWorkforceStore } from '../lib/workforce-store-sqlite.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';
import { nowIso, newId } from '../lib/core.mjs';

function parseArgs(argv) {
  const out = {
    store: process.env.WORKFORCE_STORE || 'sqlite',
    db: process.env.WORKFORCE_DB || './workforce.sqlite',
    workspace: process.env.WORKFORCE_DEFAULT_WORKSPACE || DEFAULT_WORKFORCE_WORKSPACE_ID,
    workspaceName: 'Tenon Crew',
    slug: null,
    reset: false,
    allowReservedSlug: false,
    project: process.env.WORKFORCE_FIRESTORE_PROJECT || null,
    database: process.env.WORKFORCE_FIRESTORE_DATABASE || '(default)',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--reset') out.reset = true;
    else if (arg === '--allow-reserved-slug') out.allowReservedSlug = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      out[key] = value;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Usage: node scripts/seed-workforce.mjs [options]
  --store sqlite|firestore   Store kind (default sqlite)
  --db <path>                SQLite database path (default ./workforce.sqlite)
  --workspace <id-or-slug>   Workspace id or slug (default wf_default)
  --workspace-name <name>    Name if the workspace is created (default Tenon Crew)
  --slug <slug>              Slug if the workspace is created
  --allow-reserved-slug      Admin/seed only: allow default, main or public
  --reset                    Replace existing org data with the fixture
  --firestore-project <id>   GCP project for Firestore
  --firestore-database <id>  Named Firestore database (default (default))`);
  process.exit(0);
}

const store = args.store === 'firestore'
  ? createFirestoreWorkforceStore({ projectId: args.project, databaseId: args.database })
  : createSqliteWorkforceStore({ dbPath: args.db });
await store.init();

let workspace = await store.resolveWorkspace(args.workspace);
if (!workspace) {
  const id = (args.workspace === DEFAULT_WORKFORCE_WORKSPACE_ID || args.workspace.startsWith('ws_') || args.workspace.startsWith('wf_'))
    ? args.workspace
    : newId('ws');
  const slug = args.slug || (args.workspace === DEFAULT_WORKFORCE_WORKSPACE_ID ? DEFAULT_WORKFORCE_WORKSPACE_SLUG : slugify(args.workspace));
  const created = await store.createWorkspace({
    id,
    name: args.workspaceName,
    slug,
    createdBy: 'seed',
    now: nowIso(),
    allowReservedSlug: args.allowReservedSlug === true,
  });
  workspace = created.workspace;
  console.log(`[seed-workforce] created workspace ${workspace.id} (${workspace.slug})`);
}

const wf = store.forWorkspace(workspace.id);
const result = await wf.seedDefaultOrg({ reset: args.reset });
console.log(`[seed-workforce] seeded ${workspace.id} (${workspace.slug}):`);
console.log(JSON.stringify(result, null, 2));
await store.close();
