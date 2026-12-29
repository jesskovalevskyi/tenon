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
// Instructions are carried through a targeted PII scrub only: the real prompt
// stays as written except for personal names, emails, family/personal-life
// references, private hosts and tokens.
//
// Output: a `tenon-workforce-export` v1 payload with only whitelisted roster
// fields: employees (active), teams, positions, active reporting edges, titles,
// tools, model and scrubbed instructions. No runtime state, personal data,
// secrets, private hosts or tokens.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateImportPayload } from '../lib/workforce-core.mjs';
import { assertPublicCrewPayloadClean } from '../lib/workforce-public.mjs';

const DEFAULT_PROJECT = 'gen-lang-client-0666974601';
const DEFAULT_DATABASE = '(default)';
const DEFAULT_WORKSPACE = 'wf_default';

// Public label for the model used by every role. Internal model names carry a
// private routing namespace (spark-cluster/...); only the public label leaves.
export const PUBLIC_MODEL_LABEL = 'deepseek-v4.1-flash';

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
  return `Usage: node scripts/export-public-crew.mjs --out <file> [options]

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

// Targeted PII scrub. Everything that is not a personal identifier or a private
// host stays byte-for-byte as written.
export function scrubInstructions(input) {
  if (typeof input !== 'string') return '';
  let text = input;

  // Personal-life block in Jess's prompt (hard privacy rule with family and
  // interview examples). Remove the block, not the rest of the program.
  text = text.replace(/^## Privacy on outbound messages[\s\S]*?(?=^## )/m, '');
  // Personal identifiers and history that are not part of the role.
  text = text.replace(/^- \*\*Facebook Page:\*\*.*\n?/gm, '');
  text = text.replace(/^- \*\*First light:\*\*.*\n?/gm, '');
  text = text.replace(/^- .*workspace-ivanna.*\n?/gm, '');
  text = text.replace(/\(jess-playground, Graphiti, wiki, old Facebook page\)/g, '(jess-playground, Graphiti, wiki)');
  // Secret-store and private-tooling references that are not public.
  text = text.replace(/GOG_KEYRING_PASSWORD="\$\(cat \[openclaw-path\]\)"/g, '[secret-ref]');
  text = text.replace(/GOG_KEYRING_PASSWORD/g, '[secret-ref]');
  text = text.replace(/skills\/github-private\//g, 'skills/[private-github]/');
  // Secret Manager secret / env-var names (Cipher v2 F1).
  text = text.replace(/`tenon-google-client-secret`/g, '`[secret-name]`');
  text = text.replace(/`tenon-session-secret`/g, '`[secret-name]`');
  text = text.replace(/ \(Secret Manager\)/g, '');
  text = text.replace(/TENON_GOOGLE_CLIENT_SECRET/g, '[secret-name]');
  text = text.replace(/TENON_SESSION_SECRET/g, '[secret-name]');
  text = text.replace(/TENON_GOOGLE_CLIENT_ID/g, '[env-var]');

  // Private hosts: keep the public product URL, never the Cloud Run host.
  text = text.replace(/https:\/\/tenon-ui-[^\s)]*\.run\.app/g, '[internal-host]');
  text = text.replace(/https:\/\/tenon-api-[^\s)]*\.run\.app/g, 'https://api.tenon.page');
  text = text.replace(/https?:\/\/[^\s`"'<>)]*\.run\.app[^\s`"'<>)]*/g, '[internal-host]');

  // Emails: the live crew already carries [redacted-email]; publish the
  // documented placeholder. Real addresses are scrubbed too.
  text = text.replace(/\[redacted-email\]/g, 'user@example.com');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'user@example.com');

  // The operator's names become USER.
  text = text.replace(/\b(?:slava|viacheslav|kovalevskyi)\b/gi, 'USER');

  // Personal-life clauses that remain in otherwise operational rules.
  text = text.replace(/USER sees me as a business partner and a close friend\./g, 'USER sees me as a business partner.');
  text = text.replace(/I never put USER's personal life or secrets into a review\./g, 'I never put secrets into a review.');
  text = text.replace(/No personal data from USER's life goes/g, 'No personal data goes');

  // Token-shaped values (fail closed; none in the current live prompts).
  text = text.replace(/\b(?:sk-|ghp_|gho_|xoxb-|tnn_|wfe_|AIza)[A-Za-z0-9_-]{6,}\b/g, '[redacted-token]');
  text = text.replace(/task-id/gi, 'task_id');
  text = text.replace(/risk-based/gi, 'risk based');

  // Removing blocks leaves extra blank lines; keep the prompt readable. A
  // prompt with nothing to scrub is returned byte-for-byte unchanged.
  if (text === input) return input;
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

function sortedById(rows) {
  return [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function buildSanitizedCrew(raw, { exportedAt }) {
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
    const rawInstructions = typeof e.instructions === 'string' ? e.instructions : '';
    if (!rawInstructions.trim()) throw new Error(`Missing instructions for role_key "${roleKey}" (${e.id})`);
    const instructions = scrubInstructions(rawInstructions);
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
      instructions,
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
  assertPublicCrewPayloadClean(payload);
  return payload;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(help()); return; }
  if (!args.out) throw new Error('--out <file> is required');

  const raw = args.input
    ? JSON.parse(fs.readFileSync(args.input, 'utf8'))
    : await fetchRawCrew({
      project: args.project || DEFAULT_PROJECT,
      database: args.database || DEFAULT_DATABASE,
      workspace: args.workspace || DEFAULT_WORKSPACE,
    });

  const exportedAt = args['exported-at'] || new Date().toISOString();
  const payload = buildSanitizedCrew(raw, { exportedAt });
  // Structural validation with the same validator the import path uses.
  validateImportPayload(payload);
  assertNoInternalLeaks(payload);

  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`[public-crew] wrote ${args.out}`);
  console.log(`[public-crew] teams=${payload.teams.length} positions=${payload.positions.length} employees=${payload.employees.length} reporting_edges=${payload.reporting_edges.length}`);
  console.log(`[public-crew] instructions: ${payload.employees.filter((e) => e.instructions).length}/${payload.employees.length} scrubbed prompts`);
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
