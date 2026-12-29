#!/usr/bin/env node
// Upload a Workforce org export (or build one from OpenClaw) into a workspace,
// redact and fail-closed scan it, then optionally publish a public slug.
//
// Usage:
//   node scripts/upload-org.mjs --workspace wf_default --mode replace \
//     --from-openclaw --public-slug tenon-crew [--dry-run]
//   node scripts/upload-org.mjs --workspace wf_default --file export.json [--public-slug tenon-crew]
//
// Store: WORKFORCE_STORE=sqlite|firestore (default sqlite), WORKFORCE_DB,
//        WORKFORCE_FIRESTORE_PROJECT, WORKFORCE_FIRESTORE_DATABASE.
// OpenClaw source: /home/node/.openclaw/openclaw.json + workspace/<id>/{IDENTITY,SOUL,AGENTS}.md
// (override with --openclaw-config and --workspace-root).

import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from '../lib/core.mjs';
import {
  DEFAULT_WORKFORCE_WORKSPACE_ID,
  WORKFORCE_EXPORT_FORMAT,
  WORKFORCE_EXPORT_VERSION,
  MAX_INSTRUCTIONS_CHARS,
  validateImportPayload,
  slugify,
} from '../lib/workforce-core.mjs';
import {
  buildPublicOrg,
  redactRecord,
  assertPublicPayloadClean,
  assertPublicCrewPayloadClean,
  validatePublicSlug,
  publicOrgUrl,
} from '../lib/workforce-public.mjs';
import { createSqliteWorkforceStore } from '../lib/workforce-store-sqlite.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';

export const PUBLIC_AGENT_IDS = [
  'jess', 'pm', 'developer', 'qa', 'cloud-architect', 'security',
  'devops', 'designer', 'frontend', 'researcher', 'writer', 'legal', 'people', 'cpa',
];
export const EXCLUDED_AGENT_IDS = ['wife-agent', 'buffet', 'doctor', 'lucky'];

export const TEAM_DEFS = [
  {
    id: 'team_leadership', name: 'Leadership', slug: 'leadership', lead: 'jess',
    members: ['jess'], charter: 'Sets direction and keeps the crew aligned.',
  },
  {
    id: 'team_product', name: 'Product', slug: 'product', lead: 'pm',
    members: ['pm', 'designer'], charter: 'Turns problems into clear, buildable requirements and design.',
  },
  {
    id: 'team_engineering', name: 'Engineering', slug: 'engineering', lead: 'developer',
    members: ['developer', 'frontend', 'devops', 'cloud-architect', 'security'],
    charter: 'Builds, ships and operates the product.',
  },
  {
    id: 'team_quality', name: 'Quality', slug: 'quality', lead: 'qa',
    members: ['qa'], charter: 'Verifies that what ships matches what was promised.',
  },
  {
    id: 'team_research', name: 'Research', slug: 'research', lead: 'researcher',
    members: ['researcher', 'writer'], charter: 'Finds evidence and turns it into clear writing.',
  },
  {
    id: 'team_operations', name: 'Operations', slug: 'operations', lead: 'people',
    members: ['people', 'legal', 'cpa'], charter: 'Runs people, legal and finance operations.',
  },
];

const BOOLEAN_FLAGS = new Set(['fromOpenclaw', 'dryRun', 'help', 'publicCrew']);

function parseArgs(argv) {
  const out = {
    store: process.env.WORKFORCE_STORE || 'sqlite',
    db: process.env.WORKFORCE_DB || './workforce.sqlite',
    workspace: process.env.WORKFORCE_DEFAULT_WORKSPACE || DEFAULT_WORKFORCE_WORKSPACE_ID,
    mode: 'replace',
    fromOpenclaw: false,
    file: null,
    publicSlug: null,
    publicCrew: false,
    dryRun: false,
    project: process.env.WORKFORCE_FIRESTORE_PROJECT || null,
    database: process.env.WORKFORCE_FIRESTORE_DATABASE || '(default)',
    openclawConfig: '/home/node/.openclaw/openclaw.json',
    workspaceRoot: '/home/node/.openclaw/workspace',
    publicUrl: process.env.WORKFORCE_PUBLIC_URL || 'https://crew.tenon.page',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (BOOLEAN_FLAGS.has(key)) {
      out[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    i += 1;
    out[key] = value;
  }
  return out;
}

function helpText() {
  return `Usage: node scripts/upload-org.mjs [options]
  --workspace <id-or-slug>     Target workspace (default wf_default)
  --mode replace|merge         Import mode (default replace)
  --from-openclaw              Build the payload from openclaw.json + workspace/<id>
  --file <export.json>         Use an existing Workforce export payload
  --public-slug <slug>         Publish the workspace under this public slug
  --public-crew                Validate as the designated public crew showcase
  --dry-run                    Build, redact and validate without writing
  --store sqlite|firestore     Store kind (default sqlite)
  --db <path>                  SQLite database path (default ./workforce.sqlite)
  --firestore-project <id>     GCP project for Firestore
  --firestore-database <id>    Named Firestore database (default (default))
  --openclaw-config <path>     openclaw.json path
  --workspace-root <path>      Workspace root for agent files
  --public-url <url>           Base URL printed for the public org
  --help                       Show this help`;
}

function readText(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`Missing ${label}: ${file}`);
  }
}

function identityField(text, field) {
  const re = new RegExp(`^-\\s*\\*\\*${field}:\\*\\*\\s*(.+)$`, 'mi');
  const m = text.match(re);
  return m ? m[1].trim() : null;
}

export function buildInstructions({ identity, soul, agents }, { agentId = 'agent' } = {}) {
  const parts = [
    ['IDENTITY.md', identity],
    ['SOUL.md', soul],
    ['AGENTS.md', agents],
  ];
  const text = parts
    .map(([name, body]) => `# ${name}\n\n${String(body ?? '').trim()}`)
    .join('\n\n');
  if (text.length > MAX_INSTRUCTIONS_CHARS) {
    throw new Error(
      `${agentId} instructions is ${text.length} chars, exceeding the ${MAX_INSTRUCTIONS_CHARS} char limit (no truncation)`
    );
  }
  return text;
}

export function buildPayloadFromOpenclaw({ configPath, workspaceRoot }) {
  const config = JSON.parse(readText(configPath, 'openclaw.json'));
  const entries = config?.agents?.entries || {};
  const defaultModel = config?.agents?.defaults?.model?.primary || null;
  const now = nowIso();

  const managerByAgent = new Map();
  managerByAgent.set('jess', null);
  for (const team of TEAM_DEFS) {
    for (const member of team.members) {
      if (member === team.lead) continue;
      managerByAgent.set(member, team.lead);
    }
    if (team.lead !== 'jess') managerByAgent.set(team.lead, 'jess');
  }

  const agents = [];
  for (const id of PUBLIC_AGENT_IDS) {
    const entry = entries[id];
    if (!entry) throw new Error(`Agent "${id}" is missing from ${configPath}`);
    const dir = entry.workspace || path.join(workspaceRoot, id);
    const identity = readText(path.join(dir, 'IDENTITY.md'), `${id} IDENTITY.md`);
    const soul = readText(path.join(dir, 'SOUL.md'), `${id} SOUL.md`);
    const agentsMd = readText(path.join(dir, 'AGENTS.md'), `${id} AGENTS.md`);
    const instructions = buildInstructions({ identity, soul, agents: agentsMd }, { agentId: id });
    const openclawName = typeof entry.name === 'string' ? entry.name : (entry.identity?.name || id);
    const [namePart, ...titleParts] = openclawName.split(' - ');
    const displayName = identityField(identity, 'Name') || namePart || id;
    const title = titleParts.join(' - ') || identityField(identity, 'Role') || id;
    const model = entry.model?.primary || defaultModel || null;
    const tools = Array.isArray(entry.tools)
      ? entry.tools.filter((t) => typeof t === 'string' && t.trim())
      : [];
    agents.push({
      id,
      display_name: displayName,
      title,
      role_key: id,
      agent_handle: id,
      instructions,
      program: entry.program || 'openclaw',
      model,
      tools,
      team: TEAM_DEFS.find((t) => t.members.includes(id)),
      manager: managerByAgent.get(id) ?? null,
    });
  }

  const teams = TEAM_DEFS.map((t) => ({
    id: t.id,
    name: t.name,
    slug: t.slug,
    parent_team_id: null,
    lead_employee_id: `emp_${t.lead}`,
    charter: t.charter,
    created_at: now,
    updated_at: now,
  }));

  const positions = agents.map((a) => ({
    id: `pos_${a.id}`,
    team_id: a.team.id,
    title: a.title,
    role_key: a.role_key,
    reports_to_position_id: a.manager ? `pos_${a.manager}` : null,
    status: 'filled',
    default_spec: { program: a.program, model: a.model, tools: a.tools },
    created_at: now,
    updated_at: now,
  }));

  const employees = agents.map((a) => ({
    id: `emp_${a.id}`,
    display_name: a.display_name,
    title: a.title,
    role_key: a.role_key,
    team_id: a.team.id,
    position_id: `pos_${a.id}`,
    agent_handle: a.agent_handle,
    state: 'active',
    desired_state: 'active',
    reported_state: 'active',
    sync_state: 'in_sync',
    last_synced_at: now,
    reports_to_employee_id: a.manager ? `emp_${a.manager}` : null,
    program: a.program,
    model: a.model,
    tools: a.tools,
    budget_monthly_usd: null,
    budget_used_usd: 0,
    context_ref: null,
    instructions: a.instructions,
    runtime: {},
    shared_agent_id: null,
    shared_agent_version: null,
    source: 'import',
    hired_at: now,
    activated_at: now,
    paused_at: null,
    terminated_at: null,
    termination_reason: null,
    offboard_checklist: {},
    created_by: 'upload-org',
    created_at: now,
    updated_at: now,
  }));

  const reportingEdges = agents
    .filter((a) => a.manager)
    .map((a) => ({
      id: `edge_${a.id}_${a.manager}`,
      employee_id: `emp_${a.id}`,
      manager_employee_id: `emp_${a.manager}`,
      kind: 'line',
      effective_from: now,
      effective_to: null,
      reason: 'line manager',
      created_at: now,
    }));

  return {
    format: WORKFORCE_EXPORT_FORMAT,
    format_version: WORKFORCE_EXPORT_VERSION,
    exported_at: now,
    workspace: null,
    org: { name: 'Tenon Crew', timezone: 'UTC', currency: 'USD', created_at: now, updated_at: now },
    teams,
    positions,
    employees,
    reporting_edges: reportingEdges,
    contracts: [],
    employee_events: [],
    sync_changes: [],
  };
}

function promptStats(data) {
  const sizes = data.employees
    .map((e) => ({ id: e.id, display_name: e.display_name, chars: typeof e.instructions === 'string' ? e.instructions.length : 0 }))
    .sort((a, b) => b.chars - a.chars);
  return {
    total: data.employees.length,
    with_prompts: sizes.filter((s) => s.chars > 0).length,
    min: sizes.length ? Math.min(...sizes.map((s) => s.chars)) : 0,
    max: sizes.length ? sizes[0].chars : 0,
    max_employee: sizes.length ? sizes[0].id : null,
    sizes,
  };
}

function buildPublicPreview(slug, data, { publicCrew = false } = {}) {
  const envelope = redactRecord(buildPublicOrg({
    slug,
    org: data.org,
    teams: data.teams,
    positions: data.positions,
    employees: data.employees,
    edges: data.reporting_edges,
  }), null, { keepPlaceholderEmail: publicCrew });
  if (publicCrew) assertPublicCrewPayloadClean(envelope);
  else assertPublicPayloadClean(envelope);
  return envelope;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(helpText());
    return;
  }
  if (!['replace', 'merge'].includes(args.mode)) throw new Error('--mode must be replace or merge');
  if (args.fromOpenclaw && args.file) throw new Error('Use either --from-openclaw or --file, not both');
  if (!args.fromOpenclaw && !args.file) throw new Error('One of --from-openclaw or --file is required');
  if (args.publicSlug) validatePublicSlug(args.publicSlug);

  const rawPayload = args.fromOpenclaw
    ? buildPayloadFromOpenclaw({ configPath: args.openclawConfig, workspaceRoot: args.workspaceRoot })
    : JSON.parse(readText(args.file, 'import payload'));

  // Redact before validation/storage so no email, path, token or project id is written.
  const payload = redactRecord(rawPayload, null, { keepPlaceholderEmail: args.publicCrew });
  const data = validateImportPayload(payload);
  const stats = promptStats(data);
  const previewSlug = args.publicSlug || 'preview';
  buildPublicPreview(previewSlug, data, { publicCrew: args.publicCrew });

  console.log(`[upload-org] payload: teams=${data.teams.length} positions=${data.positions.length} employees=${data.employees.length} reporting_edges=${data.reporting_edges.length}`);
  console.log(`[upload-org] instructions: ${stats.with_prompts}/${stats.total} set, min=${stats.min} max=${stats.max}${stats.max_employee ? ` (${stats.max_employee})` : ''}, limit=${MAX_INSTRUCTIONS_CHARS}`);
  console.log('[upload-org] denylist: clean');

  if (args.dryRun) {
    if (args.publicSlug) {
      console.log(`[upload-org] dry-run: would publish slug=${args.publicSlug} url=${publicOrgUrl(args.publicSlug, args.publicUrl)}`);
    }
    console.log('[upload-org] dry-run: no store writes');
    return;
  }

  const store = args.store === 'firestore'
    ? createFirestoreWorkforceStore({ projectId: args.project, databaseId: args.database })
    : createSqliteWorkforceStore({ dbPath: args.db });
  await store.init();

  let workspace = await store.resolveWorkspace(args.workspace);
  if (!workspace) {
    if (args.workspace === DEFAULT_WORKFORCE_WORKSPACE_ID) {
      workspace = await store.ensureDefaultWorkspace();
    } else {
      const created = await store.createWorkspace({
        id: args.workspace,
        name: data.org.name || 'Tenon Crew',
        slug: slugify(args.workspace),
        createdBy: 'upload-org',
        now: nowIso(),
      });
      workspace = created.workspace;
    }
    console.log(`[upload-org] created workspace ${workspace.id} (${workspace.slug})`);
  }

  const wf = store.forWorkspace(workspace.id);
  const result = await wf.importData(payload, { mode: args.mode, actor: 'upload-org' });

  // Rebuild from the stored rows and scan again before publishing.
  const [org, teams, positions, employees, edges] = await Promise.all([
    wf.getOrg(), wf.listTeams(), wf.listPositions(), wf.listEmployees(), wf.listReportingEdges(),
  ]);
  const stored = { org, teams, positions, employees, reporting_edges: edges };
  const storedStats = promptStats(stored);
  const storedEnvelope = buildPublicPreview(previewSlug, stored, { publicCrew: args.publicCrew });

  let published = null;
  if (args.publicSlug) {
    published = await store.publishPublicOrg({
      slug: args.publicSlug,
      workspaceId: workspace.id,
      name: storedEnvelope.name,
      actor: 'upload-org',
      now: nowIso(),
    });
  }

  console.log(`[upload-org] imported ${workspace.id} (${workspace.slug}) mode=${result.mode}: teams=${result.imported.teams} positions=${result.imported.positions} employees=${result.imported.employees} reporting_edges=${result.imported.reporting_edges}`);
  console.log(`[upload-org] stored instructions: ${storedStats.with_prompts}/${storedStats.total} set, min=${storedStats.min} max=${storedStats.max}${storedStats.max_employee ? ` (${storedStats.max_employee})` : ''}`);
  if (published) {
    console.log(`[upload-org] published slug=${published.slug} url=${publicOrgUrl(published.slug, args.publicUrl)}`);
  } else {
    console.log('[upload-org] no public slug requested');
  }
  await store.close();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((err) => {
    console.error(`[upload-org] error: ${err?.message || err}`);
    if (err?.hits) console.error(`[upload-org] denylist hits: ${err.hits.join(', ')}`);
    process.exitCode = 1;
  });
}
