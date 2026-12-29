#!/usr/bin/env node
// Export the current Workforce crew and produce a sanitized, importable public
// crew payload.
//
// Sources:
//   --input <file>       A raw `tenon-workforce-export` JSON file (offline path).
//   --project/--database/--workspace  Read the live crew over the Firestore REST
//                        API. Uses TENON_FIRESTORE_ACCESS_TOKEN when set, else
//                        `gcloud auth print-access-token` (never printed).
//
// Content pack (required): a directory with role-briefs.md containing one
// `## N. Name — Title (`role_key`, Team)` section per role. The brief body
// replaces the internal `instructions` field for that role.
//
// Output: a `tenon-workforce-export` v1 payload with only whitelisted roster
// fields: employees (active), teams, positions, active reporting edges, titles,
// tools, model and sanitized role briefs. No instructions, runtime state,
// personal data, secrets, private project names or internal identifiers.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateImportPayload } from '../lib/workforce-core.mjs';
import { assertPublicPayloadClean } from '../lib/workforce-public.mjs';

const DEFAULT_PROJECT = 'gen-lang-client-0666974601';
const DEFAULT_DATABASE = '(default)';
const DEFAULT_WORKSPACE = 'wf_default';

// Public label for the model used by every role. Internal model names carry a
// private routing namespace (spark-cluster/...); only the public label leaves.
export const PUBLIC_MODEL_LABEL = 'deepseek-v4.1-flash';

// Extra terms specific to this crew's internal material. The shared public
// denylist (lib/workforce-public.mjs) already covers '@', paths, tokens and
// the owner's surname; this closes over the full Cipher bar: operator identity,
// private projects/companies, internal service names and hosts, internal
// tooling, GCP ids and the model namespace.
const INTERNAL_DENYLIST = [
  // operator identity / personal life
  'slava',
  'viacheslav',
  'kovalevskyi',
  'ivanna',
  'wife',
  'family',
  'jess@',
  'jesskovalevskyi',
  'gmail',
  // private projects / employers / brokers
  'context4ai',
  'context4',
  'contextual-llm',
  'boxwith',
  'b0noi',
  'alphabet',
  'alpaca',
  'robinhood',
  // internal workspaces / infra / service names / hosts
  'wf_default',
  'spark-cluster',
  'gen-lang-client-',
  'tenon-518418',
  'tenon-api',
  'tenon-ui',
  'tenon-spaces',
  'tenon-landing',
  'tenoncrew',
  '.run.app',
  'tenon.page',
  // internal tooling
  'gcloud',
  'gogcli',
  'github-private',
  '1password',
  'keyring',
  // secret shapes
  'private_key',
  'client_secret',
  'authorization: bearer',
  'ya29.',
  'BEGIN PRIVATE KEY',
];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { args.help = true; continue; }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    args[key] = value;
    i += 1;
  }
  return args;
}

function help() {
  return `Usage: node scripts/export-public-crew.mjs --content <dir> --out <file> [options]

  --content <dir>        Content pack directory (role-briefs.md) [required]
  --out <file>           Output sanitized payload [required]
  --input <file>         Read a raw export JSON instead of Firestore
  --project <id>         GCP project (default ${DEFAULT_PROJECT})
  --database <id>        Firestore database (default ${DEFAULT_DATABASE})
  --workspace <id>       Workforce workspace (default ${DEFAULT_WORKSPACE})
  --exported-at <iso>    Pin exported_at for reproducible output
  --help                 Show this help

Firestore auth: TENON_FIRESTORE_ACCESS_TOKEN, else \`gcloud auth print-access-token\`.
`;
}

function decodeValue(v) {
  if (!v || typeof v !== 'object') return v;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('referenceValue' in v) return v.referenceValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return v;
}

function decodeFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value);
  return out;
}

function decodeDoc(doc) {
  return { id: doc.name.split('/').pop(), ...decodeFields(doc.fields || {}) };
}

function accessToken() {
  if (process.env.TENON_FIRESTORE_ACCESS_TOKEN) return process.env.TENON_FIRESTORE_ACCESS_TOKEN.trim();
  return execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function fetchCollection({ project, database, workspace, collection, token }) {
  const docs = [];
  let pageToken = null;
  do {
    const url = new URL(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/${encodeURIComponent(database)}/documents/workspaces/${encodeURIComponent(workspace)}/${encodeURIComponent(collection)}`
    );
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Firestore ${collection} read failed (${res.status}): ${body.slice(0, 200)}`);
    }
    const json = await res.json();
    for (const doc of json.documents || []) docs.push(decodeDoc(doc));
    pageToken = json.nextPageToken || null;
  } while (pageToken);
  return docs;
}

async function fetchRawCrew({ project, database, workspace }) {
  const token = accessToken();
  const [employees, teams, positions, reporting_edges] = await Promise.all([
    fetchCollection({ project, database, workspace, collection: 'employees', token }),
    fetchCollection({ project, database, workspace, collection: 'teams', token }),
    fetchCollection({ project, database, workspace, collection: 'positions', token }),
    fetchCollection({ project, database, workspace, collection: 'reporting_edges', token }),
  ]);
  return { employees, teams, positions, reporting_edges };
}

export function parseRoleBriefs(markdown) {
  const briefs = new Map();
  const sections = String(markdown).split(/^##\s+/m).slice(1);
  for (const section of sections) {
    const lines = section.split('\n');
    const heading = lines[0].trim();
    const keyMatch = heading.match(/\(`([^`]+)`/);
    if (!keyMatch) continue;
    const roleKey = keyMatch[1];
    const body = lines.slice(1)
      .filter((line) => line.trim() !== '---')
      .join('\n')
      .trim();
    if (!body) throw new Error(`Role brief for ${roleKey} is empty`);
    if (briefs.has(roleKey)) throw new Error(`Duplicate role brief for ${roleKey}`);
    briefs.set(roleKey, body);
  }
  return briefs;
}

function sortedById(rows) {
  return [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function buildSanitizedCrew(raw, { briefs, exportedAt }) {
  const now = exportedAt;
  const activeEmployees = (raw.employees || []).filter((e) => (e.state || 'active') === 'active');
  if (!activeEmployees.length) throw new Error('No active employees found in source crew');

  const activeById = new Map(activeEmployees.map((e) => [e.id, e]));

  const teams = sortedById((raw.teams || []).map((t) => ({
    id: t.id,
    name: t.name,
    slug: t.slug,
    parent_team_id: t.parent_team_id ?? null,
    lead_employee_id: t.lead_employee_id ?? null,
    charter: t.charter ?? null,
    created_at: t.created_at ?? now,
    updated_at: t.updated_at ?? t.created_at ?? now,
  })));

  const positions = sortedById((raw.positions || []).map((p) => ({
    id: p.id,
    team_id: p.team_id,
    title: p.title,
    role_key: p.role_key ?? null,
    reports_to_position_id: p.reports_to_position_id ?? null,
    status: p.status ?? 'filled',
    default_spec: {
      program: p.default_spec?.program ?? null,
      model: PUBLIC_MODEL_LABEL,
      tools: Array.isArray(p.default_spec?.tools) ? p.default_spec.tools.filter((x) => typeof x === 'string') : [],
    },
    created_at: p.created_at ?? now,
    updated_at: p.updated_at ?? p.created_at ?? now,
  })));

  const employees = sortedById(activeEmployees.map((e) => {
    const roleKey = e.role_key || e.agent_handle || e.id.replace(/^emp_/, '');
    const brief = briefs.get(roleKey);
    if (!brief) throw new Error(`Missing sanitized role brief for role_key "${roleKey}" (${e.id})`);
    return {
      id: e.id,
      display_name: e.display_name,
      title: e.title ?? null,
      role_key: roleKey,
      team_id: e.team_id ?? null,
      position_id: e.position_id ?? null,
      agent_handle: e.agent_handle ?? roleKey,
      state: 'active',
      desired_state: 'active',
      // Showcase state only: no runtime is attached, so never claim it is
      // reported active or in sync. The one-click import forces drafts anyway.
      reported_state: null,
      sync_state: 'pending',
      reports_to_employee_id: e.reports_to_employee_id && activeById.has(e.reports_to_employee_id)
        ? e.reports_to_employee_id
        : null,
      program: e.program ?? 'openclaw',
      model: PUBLIC_MODEL_LABEL,
      tools: Array.isArray(e.tools) ? e.tools.filter((x) => typeof x === 'string') : [],
      instructions: brief,
      created_at: now,
      updated_at: now,
    };
  }));

  // One active reporting edge per employee that reports to someone, derived from
  // the current roster rather than copying historical/ended edges.
  const activeEdge = new Map();
  for (const edge of raw.reporting_edges || []) {
    if ((edge.kind || 'line') !== 'line' || edge.effective_to) continue;
    activeEdge.set(`${edge.employee_id}->${edge.manager_employee_id}`, edge);
  }
  const reporting_edges = employees
    .filter((e) => e.reports_to_employee_id)
    .map((e) => {
      const source = activeEdge.get(`${e.id}->${e.reports_to_employee_id}`);
      const from = source?.effective_from ?? source?.created_at ?? now;
      return {
        id: `edge_${e.agent_handle}_${activeById.get(e.reports_to_employee_id).agent_handle}`,
        employee_id: e.id,
        manager_employee_id: e.reports_to_employee_id,
        kind: 'line',
        effective_from: from,
        effective_to: null,
        reason: 'line manager',
        created_at: source?.created_at ?? from,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    format: 'tenon-workforce-export',
    format_version: 1,
    exported_at: now,
    workspace: null,
    org: { name: 'Tenon Crew', timezone: 'UTC', currency: 'USD', created_at: now, updated_at: now },
    teams,
    positions,
    employees,
    reporting_edges,
    contracts: [],
    employee_events: [],
    sync_changes: [],
  };
}

export function assertNoInternalLeaks(payload) {
  const text = JSON.stringify(payload).toLowerCase();
  const hits = [];
  for (const term of INTERNAL_DENYLIST) {
    if (text.includes(term.toLowerCase())) hits.push(term);
  }
  if (hits.length) throw new Error(`Sanitized payload matched internal denylist: ${hits.join(', ')}`);
  if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(text)) throw new Error('Sanitized payload contains an email address');
  assertPublicPayloadClean(payload);
  return payload;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(help()); return; }
  if (!args.content) throw new Error('--content <dir> is required');
  if (!args.out) throw new Error('--out <file> is required');
  const briefsPath = path.join(args.content, 'role-briefs.md');
  if (!fs.existsSync(briefsPath)) throw new Error(`Missing role briefs: ${briefsPath}`);
  const briefs = parseRoleBriefs(fs.readFileSync(briefsPath, 'utf8'));

  const raw = args.input
    ? JSON.parse(fs.readFileSync(args.input, 'utf8'))
    : await fetchRawCrew({
      project: args.project || DEFAULT_PROJECT,
      database: args.database || DEFAULT_DATABASE,
      workspace: args.workspace || DEFAULT_WORKSPACE,
    });

  const exportedAt = args['exported-at'] || new Date().toISOString();
  const payload = buildSanitizedCrew(raw, { briefs, exportedAt });
  // Structural validation with the same validator the import path uses.
  validateImportPayload(payload);
  assertNoInternalLeaks(payload);

  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`[public-crew] wrote ${args.out}`);
  console.log(`[public-crew] teams=${payload.teams.length} positions=${payload.positions.length} employees=${payload.employees.length} reporting_edges=${payload.reporting_edges.length}`);
  console.log(`[public-crew] instructions: ${payload.employees.filter((e) => e.instructions).length}/${payload.employees.length} role briefs`);
  console.log('[public-crew] sanitization scan: clean');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((err) => {
    console.error(`[public-crew] error: ${err?.message || err}`);
    if (err?.hits) console.error(`[public-crew] denylist hits: ${err.hits.join(', ')}`);
    process.exitCode = 1;
  });
}
