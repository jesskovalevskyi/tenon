// Tenon Workforce M0 — domain helpers shared by the SQLite and Firestore stores.
// Pure functions only: validation, response shaping, org chart, summary and export/import.
// No HTTP, no store access.

import { HttpError, nowIso, newId, parseJson } from './core.mjs';
import { PROTECTED_WORKSPACE_SLUGS } from './spaces-core.mjs';

export const WORKFORCE_VERSION = '0.1.0-m1';
export const WORKFORCE_SERVICE = 'tenon-workforce';
export const WORKFORCE_EXPORT_FORMAT = 'tenon-workforce-export';
export const WORKFORCE_EXPORT_VERSION = 1;
export const MAX_INSTRUCTIONS_CHARS = 16000;

export const DEFAULT_WORKFORCE_WORKSPACE_ID = 'wf_default';
export const DEFAULT_WORKFORCE_WORKSPACE_SLUG = 'default';
export const DEFAULT_ORG = Object.freeze({
  name: 'My company',
  timezone: 'UTC',
  currency: 'USD',
});

export const EMPLOYEE_STATES = [
  'draft', 'onboarding', 'active', 'paused', 'terminating', 'terminated', 'archived',
];
export const EMPLOYEE_STATE_SET = new Set(EMPLOYEE_STATES);
export const SYNC_STATES = ['in_sync', 'pending', 'drift', 'error'];
export const SYNC_STATE_SET = new Set(SYNC_STATES);
export const POSITION_STATUSES = ['open', 'filled', 'closed'];
export const POSITION_STATUS_SET = new Set(POSITION_STATUSES);
export const MEMBER_ROLES = ['owner', 'admin', 'manager', 'viewer'];
export const MEMBER_ROLE_SET = new Set(MEMBER_ROLES);
export const MEMBER_WRITE_ROLES = ['owner', 'admin', 'manager'];
export const MEMBER_WRITE_ROLE_SET = new Set(MEMBER_WRITE_ROLES);
export const REPORTING_EDGE_KINDS = ['line', 'dotted'];
export const CONTRACT_TYPES = ['engagement'];
export const CONTRACT_STATUSES = ['active', 'ended', 'draft'];

export const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
export const AGENT_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const WORKSPACE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

// Workforce writes the same shared workspaces/{id} + slugs/{slug} documents as
// Spaces, so the reserved operator slugs must be refused centrally in both
// Workforce stores. Callers that really need a protected workspace (the gated
// devops seed) must pass allowReservedSlug: true explicitly (Cipher F14).
export function assertWorkforceWorkspaceSlugAllowed(slug, { allowReservedSlug = false } = {}) {
  const normalized = String(slug || '').trim().toLowerCase();
  if (!allowReservedSlug && PROTECTED_WORKSPACE_SLUGS.has(normalized)) {
    throw new HttpError(409, `Workspace slug is reserved: ${normalized}`, undefined, 'slug_reserved');
  }
  return normalized;
}

const EMPLOYEE_SECRET_FIELDS = new Set([
  'api_key', 'apiKey', 'apikey', 'key', 'keys', 'token', 'secret', 'password',
  'private_key', 'privateKey', 'credentials', 'credential',
]);
const SECRET_FIELD_NAME_SET = new Set(Array.from(EMPLOYEE_SECRET_FIELDS, (k) => k.toLowerCase()));

function bad(message, code = undefined) {
  return new HttpError(400, message, undefined, code);
}

function reqString(body, field, maxLen = 200) {
  const v = body?.[field];
  if (typeof v !== 'string' || !v.trim()) {
    throw bad(`${field} is required and must be a non-empty string`);
  }
  if (v.length > maxLen) throw bad(`${field} is too long (max ${maxLen} chars)`);
  return v.trim();
}

function optString(body, field, maxLen = 4000) {
  const v = body?.[field];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  if (v.length > maxLen) throw bad(`${field} is too long (max ${maxLen} chars)`);
  const trimmed = v.trim();
  return trimmed === '' ? null : trimmed;
}

function optNumber(body, field, { min = 0, max = 100000000 } = {}) {
  const v = body?.[field];
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(`${field} must be a number`);
  if (v < min || v > max) throw bad(`${field} must be between ${min} and ${max}`);
  return v;
}

function optStringArray(body, field, { maxItems = 100, maxLen = 120 } = {}) {
  const v = body?.[field];
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) throw bad(`${field} must be an array of strings`);
  if (v.length > maxItems) throw bad(`${field} has too many items (max ${maxItems})`);
  const out = [];
  for (const item of v) {
    if (typeof item !== 'string' || !item.trim()) throw bad(`${field} items must be non-empty strings`);
    if (item.length > maxLen) throw bad(`${field} item is too long (max ${maxLen} chars)`);
    if (!out.includes(item.trim())) out.push(item.trim());
  }
  return out;
}

function optId(body, field, maxLen = 100) {
  const v = body?.[field];
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  const trimmed = v.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) throw bad(`${field} is too long`);
  return trimmed;
}

function rejectUnknownSecretFields(body) {
  if (!body || typeof body !== 'object') return;
  for (const key of Object.keys(body)) {
    if (SECRET_FIELD_NAME_SET.has(key.toLowerCase())) {
      throw bad(`Workforce stores metadata only; ${key} is not accepted`, 'secret_field');
    }
  }
}

function rejectUnknownSecretFieldsDeep(value) {
  if (Array.isArray(value)) {
    for (const item of value) rejectUnknownSecretFieldsDeep(item);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD_NAME_SET.has(key.toLowerCase())) {
      throw bad(`Workforce stores metadata only; ${key} is not accepted`, 'secret_field');
    }
    rejectUnknownSecretFieldsDeep(child);
  }
}

export function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 63)
    .replace(/-+$/g, '') || 'item';
}

export function uniqueSlug(base, taken) {
  const root = slugify(base);
  if (!taken.has(root)) return root;
  for (let i = 2; i < 10000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${root.slice(0, 63 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${root.slice(0, 52)}-${newId('s').slice(-10)}`;
}

// --- Output shaping ---------------------------------------------------------

function asObject(value) {
  const parsed = parseJson(value, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function asArray(value) {
  const parsed = parseJson(value, []);
  return Array.isArray(parsed) ? parsed : [];
}

export function orgOut(row) {
  if (!row) return null;
  const out = {
    name: row.name ?? DEFAULT_ORG.name,
    timezone: row.timezone ?? DEFAULT_ORG.timezone,
    currency: row.currency ?? DEFAULT_ORG.currency,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? row.created_at ?? null,
  };
  if (row.copied_from_workspace_id) {
    out.copied_from_workspace_id = row.copied_from_workspace_id;
    out.copied_from_org_name = row.copied_from_org_name ?? null;
  }
  return out;
}

export function teamOut(row) {
  if (!row) return null;
  const out = {
    id: row.id,
    name: row.name,
    slug: row.slug ?? null,
    parent_team_id: row.parent_team_id ?? null,
    lead_employee_id: row.lead_employee_id ?? null,
    charter: row.charter ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? row.created_at ?? null,
  };
  if (row.copied_from_workspace_id) {
    out.copied_from_workspace_id = row.copied_from_workspace_id;
    out.copied_from_team_id = row.copied_from_team_id ?? null;
  }
  return out;
}

export function positionOut(row) {
  if (!row) return null;
  const out = {
    id: row.id,
    team_id: row.team_id ?? null,
    title: row.title,
    role_key: row.role_key ?? null,
    reports_to_position_id: row.reports_to_position_id ?? null,
    status: row.status ?? 'open',
    default_spec: asObject(row.default_spec),
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? row.created_at ?? null,
  };
  if (row.copied_from_workspace_id) {
    out.copied_from_workspace_id = row.copied_from_workspace_id;
    out.copied_from_position_id = row.copied_from_position_id ?? null;
  }
  return out;
}

export function employeeOut(row) {
  if (!row) return null;
  const out = {
    id: row.id,
    display_name: row.display_name,
    title: row.title ?? null,
    role_key: row.role_key ?? null,
    team_id: row.team_id ?? null,
    position_id: row.position_id ?? null,
    agent_handle: row.agent_handle ?? null,
    state: row.state ?? 'draft',
    desired_state: row.desired_state ?? row.state ?? 'draft',
    reported_state: row.reported_state ?? null,
    sync_state: row.sync_state ?? 'in_sync',
    last_synced_at: row.last_synced_at ?? null,
    reports_to_employee_id: row.reports_to_employee_id ?? null,
    program: row.program ?? null,
    model: row.model ?? null,
    tools: asArray(row.tools),
    budget_monthly_usd: row.budget_monthly_usd ?? null,
    budget_used_usd: row.budget_used_usd === undefined ? 0 : row.budget_used_usd,
    context_ref: row.context_ref ?? null,
    instructions: row.instructions ?? null,
    runtime: asObject(row.runtime),
    shared_agent_id: row.shared_agent_id ?? null,
    shared_agent_version: row.shared_agent_version ?? null,
    source: row.source ?? 'manual',
    hired_at: row.hired_at ?? null,
    activated_at: row.activated_at ?? null,
    paused_at: row.paused_at ?? null,
    terminated_at: row.terminated_at ?? null,
    termination_reason: row.termination_reason ?? null,
    offboard_checklist: asObject(row.offboard_checklist),
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? row.created_at ?? null,
  };
  if (row.copied_from_workspace_id) {
    out.copied_from_workspace_id = row.copied_from_workspace_id;
    out.copied_from_employee_id = row.copied_from_employee_id ?? null;
    out.source_agent_handle = row.source_agent_handle ?? null;
  }
  return out;
}

export function edgeOut(row) {
  if (!row) return null;
  const out = {
    id: row.id,
    employee_id: row.employee_id,
    manager_employee_id: row.manager_employee_id,
    kind: row.kind ?? 'line',
    effective_from: row.effective_from ?? null,
    effective_to: row.effective_to ?? null,
    reason: row.reason ?? null,
    created_at: row.created_at ?? row.effective_from ?? null,
  };
  if (row.copied_from_workspace_id) {
    out.copied_from_workspace_id = row.copied_from_workspace_id;
    out.copied_from_edge_id = row.copied_from_edge_id ?? null;
  }
  return out;
}

export function contractOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    employee_id: row.employee_id,
    type: row.type ?? 'engagement',
    terms_ref: row.terms_ref ?? null,
    start_date: row.start_date ?? null,
    end_date: row.end_date ?? null,
    status: row.status ?? 'active',
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? row.created_at ?? null,
  };
}

export function eventOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    employee_id: row.employee_id ?? null,
    type: row.type,
    actor: row.actor ?? null,
    data: asObject(row.data),
    created_at: row.created_at ?? null,
  };
}

export function syncChangeOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    entity: row.entity,
    entity_id: row.entity_id ?? null,
    op: row.op,
    payload: asObject(row.payload),
    version: row.version ?? null,
    created_at: row.created_at ?? null,
    acked_at: row.acked_at ?? null,
    acked_by: row.acked_by ?? null,
  };
}

// --- Input validation -------------------------------------------------------

export function normalizeOrgPatch(body) {
  if (!body || typeof body !== 'object') throw bad('Body must be a JSON object');
  const out = {};
  if (Object.prototype.hasOwnProperty.call(body, 'name')) out.name = reqString(body, 'name', 120);
  if (Object.prototype.hasOwnProperty.call(body, 'timezone')) {
    const tz = reqString(body, 'timezone', 80);
    if (!isValidTimezone(tz)) throw bad('timezone must be a valid IANA timezone');
    out.timezone = tz;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'currency')) {
    const currency = reqString(body, 'currency', 8).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw bad('currency must be a 3-letter ISO code');
    out.currency = currency;
  }
  if (Object.keys(out).length === 0) throw bad('No updatable org fields supplied');
  return out;
}

export function normalizeTeamFields(body, { partial = false } = {}) {
  if (!body || typeof body !== 'object') throw bad('Body must be a JSON object');
  const out = {};
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'name')) {
    out.name = reqString(body, 'name', 120);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'slug')) {
    const slug = reqString(body, 'slug', 63);
    if (!TEAM_SLUG_RE.test(slug)) throw bad('slug must be lowercase letters, digits and hyphens');
    out.slug = slug;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'parent_team_id')) out.parent_team_id = optId(body, 'parent_team_id');
  if (Object.prototype.hasOwnProperty.call(body, 'lead_employee_id')) out.lead_employee_id = optId(body, 'lead_employee_id');
  if (Object.prototype.hasOwnProperty.call(body, 'charter')) out.charter = optString(body, 'charter', 400);
  if (partial && Object.keys(out).length === 0) throw bad('No updatable team fields supplied');
  return out;
}

export function normalizeDefaultSpec(raw) {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('default_spec must be an object');
  rejectUnknownSecretFieldsDeep(raw);
  const spec = {};
  if (raw.program !== undefined && raw.program !== null) spec.program = reqString(raw, 'program', 120);
  if (raw.model !== undefined && raw.model !== null) spec.model = reqString(raw, 'model', 160);
  if (raw.tools !== undefined && raw.tools !== null) {
    const tools = optStringArray(raw, 'tools', { maxItems: 100, maxLen: 120 });
    if (tools) spec.tools = tools;
  }
  if (raw.budget_monthly_usd !== undefined && raw.budget_monthly_usd !== null) {
    spec.budget_monthly_usd = optNumber(raw, 'budget_monthly_usd');
  }
  if (raw.context_ref !== undefined && raw.context_ref !== null) spec.context_ref = optString(raw, 'context_ref', 200);
  if (raw.instructions !== undefined && raw.instructions !== null) spec.instructions = optString(raw, 'instructions', MAX_INSTRUCTIONS_CHARS);
  return spec;
}

export function normalizePositionFields(body, { partial = false } = {}) {
  if (!body || typeof body !== 'object') throw bad('Body must be a JSON object');
  const out = {};
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'team_id')) out.team_id = reqString(body, 'team_id', 100);
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'title')) out.title = reqString(body, 'title', 160);
  if (Object.prototype.hasOwnProperty.call(body, 'role_key')) out.role_key = optString(body, 'role_key', 80);
  if (Object.prototype.hasOwnProperty.call(body, 'reports_to_position_id')) {
    out.reports_to_position_id = optId(body, 'reports_to_position_id');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'status')) {
    const status = reqString(body, 'status', 20);
    if (!POSITION_STATUS_SET.has(status)) throw bad(`status must be one of: ${POSITION_STATUSES.join(', ')}`);
    out.status = status;
  } else if (!partial) {
    out.status = 'open';
  }
  if (Object.prototype.hasOwnProperty.call(body, 'default_spec')) {
    out.default_spec = normalizeDefaultSpec(body.default_spec);
  } else if (!partial) {
    out.default_spec = {};
  }
  if (partial && Object.keys(out).length === 0) throw bad('No updatable position fields supplied');
  return out;
}

export function normalizeEmployeeCreate(body) {
  if (!body || typeof body !== 'object') throw bad('Body must be a JSON object');
  rejectUnknownSecretFields(body);
  if (Object.prototype.hasOwnProperty.call(body, 'kind')) {
    throw bad('Workforce employees are agents only; there is no kind field', 'agents_only');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'state') && body.state !== 'draft') {
    throw bad('POST /api/employees creates a draft employee; use lifecycle endpoints in M1', 'draft_only');
  }
  const out = {};
  out.display_name = reqString(body, 'display_name', 120);
  out.title = optString(body, 'title', 160);
  out.role_key = optString(body, 'role_key', 80);
  out.team_id = optId(body, 'team_id');
  out.position_id = optId(body, 'position_id');
  out.reports_to_employee_id = optId(body, 'reports_to_employee_id');
  out.agent_handle = optString(body, 'agent_handle', 80);
  if (out.agent_handle && !AGENT_HANDLE_RE.test(out.agent_handle)) {
    throw bad('agent_handle may contain letters, digits, dots, colons, underscores and hyphens');
  }
  out.program = optString(body, 'program', 120);
  out.model = optString(body, 'model', 160);
  out.tools = optStringArray(body, 'tools', { maxItems: 100, maxLen: 120 }) ?? [];
  out.budget_monthly_usd = optNumber(body, 'budget_monthly_usd');
  out.context_ref = optString(body, 'context_ref', 200);
  out.instructions = optString(body, 'instructions', MAX_INSTRUCTIONS_CHARS);
  // M0 only creates manual records. Chief-of-staff discovered agents (source: reported)
  // arrive through the M1 sync report, never through the public create endpoint.
  out.source = 'manual';
  return out;
}

export function normalizeEmployeePatch(body) {
  if (!body || typeof body !== 'object') throw bad('Body must be a JSON object');
  rejectUnknownSecretFields(body);
  const forbidden = ['state', 'desired_state', 'reported_state', 'sync_state', 'last_synced_at',
    'hired_at', 'activated_at', 'paused_at', 'terminated_at', 'termination_reason', 'offboard_checklist'];
  for (const field of forbidden) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      throw bad(`${field} cannot be edited here; lifecycle and sync fields are owned by their flows`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'kind')) {
    throw bad('Workforce employees are agents only; there is no kind field', 'agents_only');
  }
  const out = {};
  const has = (f) => Object.prototype.hasOwnProperty.call(body, f);
  if (has('display_name')) out.display_name = reqString(body, 'display_name', 120);
  if (has('title')) out.title = optString(body, 'title', 160);
  if (has('role_key')) out.role_key = optString(body, 'role_key', 80);
  if (has('team_id')) out.team_id = optId(body, 'team_id');
  if (has('position_id')) out.position_id = optId(body, 'position_id');
  if (has('reports_to_employee_id')) out.reports_to_employee_id = optId(body, 'reports_to_employee_id');
  if (has('agent_handle')) {
    out.agent_handle = optString(body, 'agent_handle', 80);
    if (out.agent_handle && !AGENT_HANDLE_RE.test(out.agent_handle)) {
      throw bad('agent_handle may contain letters, digits, dots, colons, underscores and hyphens');
    }
  }
  if (has('program')) out.program = optString(body, 'program', 120);
  if (has('model')) out.model = optString(body, 'model', 160);
  if (has('tools')) out.tools = optStringArray(body, 'tools', { maxItems: 100, maxLen: 120 }) ?? [];
  if (has('budget_monthly_usd')) out.budget_monthly_usd = optNumber(body, 'budget_monthly_usd');
  if (has('context_ref')) out.context_ref = optString(body, 'context_ref', 200);
  if (has('instructions')) out.instructions = optString(body, 'instructions', MAX_INSTRUCTIONS_CHARS);
  if (Object.keys(out).length === 0) throw bad('No updatable employee fields supplied');
  return out;
}

// --- Derived read models ----------------------------------------------------

function compareBy(field) {
  return (a, b) => String(a[field] ?? '').localeCompare(String(b[field] ?? '')) || String(a.id ?? '').localeCompare(String(b.id ?? ''));
}

export function buildOrgChart({ org, teams = [], positions = [], employees = [], edges = [] }) {
  const empOuts = employees.map(employeeOut).sort(compareBy('display_name'));
  const posOuts = positions.map(positionOut).sort(compareBy('title'));
  const teamOuts = teams.map(teamOut).sort(compareBy('name'));
  const edgeOuts = edges.map(edgeOut).sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));

  const posById = new Map(posOuts.map((p) => [p.id, p]));
  const employeesByPosition = new Map();
  for (const e of empOuts) {
    if (e.position_id && !employeesByPosition.has(e.position_id)) employeesByPosition.set(e.position_id, e);
  }
  const employeeById = new Map(empOuts.map((e) => [e.id, e]));

  // Resolve the manager from the explicit employee line, or from the seat hierarchy
  // when the employee's position reports to another position.
  for (const e of empOuts) {
    let managerId = e.reports_to_employee_id || null;
    if (!managerId && e.position_id) {
      const pos = posById.get(e.position_id);
      if (pos && pos.reports_to_position_id) {
        const occupant = employeesByPosition.get(pos.reports_to_position_id);
        if (occupant && occupant.id !== e.id) managerId = occupant.id;
      }
    }
    e.manager_employee_id = managerId && employeeById.has(managerId) && managerId !== e.id ? managerId : null;
  }

  const children = new Map();
  const roots = [];
  for (const e of empOuts) {
    if (e.manager_employee_id) {
      if (!children.has(e.manager_employee_id)) children.set(e.manager_employee_id, []);
      children.get(e.manager_employee_id).push(e);
    } else {
      roots.push(e);
    }
  }
  const buildNode = (e, seen) => {
    if (seen.has(e.id)) return { ...e, direct_reports: [] };
    const nextSeen = new Set(seen);
    nextSeen.add(e.id);
    const kids = (children.get(e.id) || []).map((c) => buildNode(c, nextSeen));
    return { ...e, direct_reports: kids };
  };
  const reportingTree = roots.map((r) => buildNode(r, new Set()));

  const teamsWithRoster = teamOuts.map((t) => ({
    ...t,
    child_team_ids: teamOuts.filter((c) => c.parent_team_id === t.id).map((c) => c.id),
    positions: posOuts
      .filter((p) => p.team_id === t.id)
      .map((p) => ({ ...p, employee: employeesByPosition.get(p.id) || null })),
    employees: empOuts.filter((e) => e.team_id === t.id),
  }));

  return {
    org: orgOut(org),
    generated_at: nowIso(),
    counts: {
      teams: teamOuts.length,
      positions: posOuts.length,
      employees: empOuts.length,
      reporting_edges: edgeOuts.length,
    },
    teams: teamsWithRoster,
    reporting_edges: edgeOuts,
    reporting_tree: reportingTree,
    unassigned_employees: empOuts.filter((e) => !e.team_id),
  };
}

export function buildSummary({
  workspaceId = null,
  org,
  teams = [],
  positions = [],
  employees = [],
  edges = [],
  contracts = [],
  syncChanges = [],
  version = 1,
  now = nowIso(),
}) {
  const empOuts = employees.map(employeeOut);
  const teamById = new Map(teams.map((t) => [t.id, teamOut(t)]));
  const employeeById = new Map(empOuts.map((e) => [e.id, e]));
  const positionById = new Map(positions.map((p) => [p.id, positionOut(p)]));
  const posOccupant = new Map();
  for (const e of empOuts) {
    if (e.position_id && !posOccupant.has(e.position_id)) posOccupant.set(e.position_id, e.id);
  }
  const resolvedManager = (e) => {
    if (e.reports_to_employee_id) return e.reports_to_employee_id;
    const pos = e.position_id ? positionById.get(e.position_id) : null;
    if (pos && pos.reports_to_position_id) return posOccupant.get(pos.reports_to_position_id) || null;
    return null;
  };

  const byState = Object.fromEntries(EMPLOYEE_STATES.map((s) => [s, 0]));
  for (const e of empOuts) byState[e.state] = (byState[e.state] || 0) + 1;

  const pendingChanges = syncChanges.filter((c) => !c.acked_at);
  const alerts = [];
  for (const e of empOuts) {
    if (e.state === 'onboarding') {
      alerts.push({ type: 'onboarding_unconfirmed', severity: 'warn', employee_id: e.id, message: `${e.display_name} is waiting for the chief of staff to confirm provisioning` });
    }
    if (e.state === 'terminating') {
      alerts.push({ type: 'termination_unconfirmed', severity: 'warn', employee_id: e.id, message: `${e.display_name} termination is not confirmed by the chief of staff` });
    }
    if (e.sync_state === 'drift') {
      alerts.push({ type: 'drift', severity: 'warn', employee_id: e.id, message: `${e.display_name} reported state differs from desired state` });
    }
    if (e.sync_state === 'error') {
      alerts.push({ type: 'sync_error', severity: 'error', employee_id: e.id, message: `${e.display_name} sync reported an error` });
    }
    if (e.budget_monthly_usd !== null && e.budget_used_usd > e.budget_monthly_usd) {
      alerts.push({ type: 'over_budget', severity: 'warn', employee_id: e.id, message: `${e.display_name} is over budget` });
    }
  }
  if (pendingChanges.length > 0) {
    alerts.push({ type: 'sync_pending', severity: 'info', message: `${pendingChanges.length} change${pendingChanges.length === 1 ? '' : 's'} waiting for the chief of staff` });
  }

  const lastSyncCandidates = empOuts.map((e) => e.last_synced_at).filter(Boolean).sort();
  const lastSyncAt = lastSyncCandidates.length ? lastSyncCandidates[lastSyncCandidates.length - 1] : null;

  const roster = empOuts
    .map((e) => ({
      id: e.id,
      display_name: e.display_name,
      title: e.title,
      role_key: e.role_key,
      team_id: e.team_id,
      team_name: e.team_id && teamById.get(e.team_id) ? teamById.get(e.team_id).name : null,
      position_id: e.position_id,
      state: e.state,
      sync_state: e.sync_state,
      manager_employee_id: resolvedManager(e),
      manager_display_name: resolvedManager(e) && employeeById.get(resolvedManager(e)) ? employeeById.get(resolvedManager(e)).display_name : null,
      agent_handle: e.agent_handle,
      budget_monthly_usd: e.budget_monthly_usd,
      budget_used_usd: e.budget_used_usd,
      last_review_verdict: null,
    }))
    .sort((a, b) => String(a.team_name || '~').localeCompare(String(b.team_name || '~')) || String(a.display_name).localeCompare(String(b.display_name)));

  return {
    workspace_id: workspaceId,
    org: orgOut(org),
    counts: {
      teams: teams.length,
      positions: positions.length,
      positions_open: positions.filter((p) => (p.status || 'open') === 'open').length,
      positions_filled: positions.filter((p) => p.status === 'filled').length,
      positions_closed: positions.filter((p) => p.status === 'closed').length,
      employees: empOuts.length,
      active_employees: byState.active || 0,
      draft_employees: byState.draft || 0,
      onboarding_employees: byState.onboarding || 0,
      paused_employees: byState.paused || 0,
      terminating_employees: byState.terminating || 0,
      terminated_employees: byState.terminated || 0,
      archived_employees: byState.archived || 0,
      reporting_edges: edges.length,
      contracts: contracts.length,
    },
    roster,
    alerts,
    pending_changes: pendingChanges.length,
    last_sync_at: lastSyncAt,
    drift_count: empOuts.filter((e) => e.sync_state === 'drift').length,
    version,
    updated_at: now,
  };
}

export function buildExport({
  workspace,
  org,
  teams = [],
  positions = [],
  employees = [],
  edges = [],
  contracts = [],
  events = [],
  syncChanges = [],
}) {
  const byId = (a, b) => String(a.id ?? '').localeCompare(String(b.id ?? ''));
  const byVersion = (a, b) => Number(a.version || 0) - Number(b.version || 0) || String(a.id ?? '').localeCompare(String(b.id ?? ''));
  return {
    format: WORKFORCE_EXPORT_FORMAT,
    format_version: WORKFORCE_EXPORT_VERSION,
    exported_at: nowIso(),
    workspace: workspace ? { id: workspace.id, name: workspace.name, slug: workspace.slug } : null,
    org: orgOut(org),
    teams: teams.map(teamOut).sort(byId),
    positions: positions.map(positionOut).sort(byId),
    employees: employees.map(employeeOut).sort(byId),
    reporting_edges: edges.map(edgeOut).sort(byId),
    contracts: contracts.map(contractOut).sort(byId),
    employee_events: events.map(eventOut).sort(byId),
    sync_changes: syncChanges.map(syncChangeOut).sort(byVersion),
  };
}

function assertArray(value, name) {
  if (!Array.isArray(value)) throw bad(`${name} must be an array in an import payload`);
  return value;
}

function assertUniqueIds(rows, name) {
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') throw bad(`${name} entries must be objects`);
    if (typeof row.id !== 'string' || !row.id.trim()) throw bad(`${name} entries need a non-empty id`);
    if (seen.has(row.id)) throw bad(`Duplicate ${name} id: ${row.id}`);
    seen.add(row.id);
  }
}

function assertNoCycle(nodes, parentOf, label) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const node of nodes) {
    const seen = new Set();
    let current = node.id;
    while (current) {
      if (seen.has(current)) throw bad(`${label} cycle detected at ${current}`);
      seen.add(current);
      const next = parentOf(byId.get(current));
      current = next && byId.has(next) ? next : null;
    }
  }
}

// Validates an export payload and returns rows ready for the store. Keeps every field the
// export carries; fills only safe defaults for optional fields so round-trips are exact.
function importConflict(message, code = undefined) {
  return new HttpError(409, message, undefined, code);
}

export function validateImportPayload(payload, { existing = null } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw bad('Import payload must be a JSON object');
  }
  if (payload.format !== WORKFORCE_EXPORT_FORMAT) {
    throw bad(`Import payload format must be ${WORKFORCE_EXPORT_FORMAT}`);
  }
  if (payload.format_version !== undefined && payload.format_version !== WORKFORCE_EXPORT_VERSION) {
    throw bad(`Unsupported import format_version: ${payload.format_version}`);
  }
  rejectUnknownSecretFieldsDeep(payload);

  const merge = Boolean(existing);
  const now = nowIso();
  const orgRaw = payload.org && typeof payload.org === 'object' ? payload.org : {};
  const org = {
    name: typeof orgRaw.name === 'string' && orgRaw.name.trim() ? orgRaw.name.trim() : DEFAULT_ORG.name,
    timezone: typeof orgRaw.timezone === 'string' && isValidTimezone(orgRaw.timezone) ? orgRaw.timezone : DEFAULT_ORG.timezone,
    currency: typeof orgRaw.currency === 'string' && /^[A-Z]{3}$/.test(orgRaw.currency) ? orgRaw.currency : DEFAULT_ORG.currency,
    created_at: orgRaw.created_at ?? now,
    updated_at: orgRaw.updated_at ?? orgRaw.created_at ?? now,
  };

  const teams = assertArray(payload.teams ?? [], 'teams').map((r) => {
    if (!r || typeof r !== 'object') throw bad('teams entries must be objects');
    const name = reqString(r, 'name', 120);
    const slug = r.slug ? reqString(r, 'slug', 63) : slugify(name);
    if (!TEAM_SLUG_RE.test(slug)) throw bad(`Invalid team slug: ${slug}`);
    return {
      id: r.id,
      name,
      slug,
      parent_team_id: r.parent_team_id ?? null,
      lead_employee_id: r.lead_employee_id ?? null,
      charter: r.charter ?? null,
      created_at: r.created_at ?? now,
      updated_at: r.updated_at ?? r.created_at ?? now,
    };
  });
  assertUniqueIds(teams, 'teams');
  const teamSlugs = new Set();
  for (const t of teams) {
    if (teamSlugs.has(t.slug)) throw bad(`Duplicate team slug: ${t.slug}`);
    teamSlugs.add(t.slug);
  }
  const effectiveTeams = new Map();
  for (const t of (existing?.teams || [])) {
    if (t && typeof t === 'object' && t.id) {
      effectiveTeams.set(t.id, {
        id: t.id,
        slug: t.slug ?? null,
        parent_team_id: t.parent_team_id ?? null,
      });
    }
  }
  for (const t of teams) effectiveTeams.set(t.id, t);
  assertNoCycle([...effectiveTeams.values()], (t) => t.parent_team_id, 'team parent');
  if (merge) {
    const slugOwners = new Map();
    for (const t of effectiveTeams.values()) {
      if (!t.slug) continue;
      if (slugOwners.has(t.slug) && slugOwners.get(t.slug) !== t.id) {
        throw importConflict(`Team slug already exists: ${t.slug}`, 'slug_taken');
      }
      slugOwners.set(t.slug, t.id);
    }
  }
  const teamIds = new Set(effectiveTeams.keys());

  const positions = assertArray(payload.positions ?? [], 'positions').map((r) => {
    if (!r || typeof r !== 'object') throw bad('positions entries must be objects');
    const teamId = reqString(r, 'team_id', 100);
    if (!teamIds.has(teamId)) throw bad(`Position ${r.id} references unknown team ${teamId}`);
    const status = r.status ?? 'open';
    if (!POSITION_STATUS_SET.has(status)) throw bad(`Position ${r.id} has invalid status ${status}`);
    return {
      id: r.id,
      team_id: teamId,
      title: reqString(r, 'title', 160),
      role_key: r.role_key ?? null,
      reports_to_position_id: r.reports_to_position_id ?? null,
      status,
      default_spec: normalizeDefaultSpec(r.default_spec),
      created_at: r.created_at ?? now,
      updated_at: r.updated_at ?? r.created_at ?? now,
    };
  });
  assertUniqueIds(positions, 'positions');
  const effectivePositions = new Map();
  for (const p of (existing?.positions || [])) {
    if (p && typeof p === 'object' && p.id) {
      effectivePositions.set(p.id, {
        id: p.id,
        team_id: p.team_id ?? null,
        reports_to_position_id: p.reports_to_position_id ?? null,
      });
    }
  }
  for (const p of positions) effectivePositions.set(p.id, p);
  for (const p of positions) {
    if (p.reports_to_position_id && !effectivePositions.has(p.reports_to_position_id)) {
      throw bad(`Position ${p.id} references unknown reports_to_position_id ${p.reports_to_position_id}`);
    }
  }
  assertNoCycle([...effectivePositions.values()], (p) => p.reports_to_position_id, 'position reporting');

  const employees = assertArray(payload.employees ?? [], 'employees').map((r) => {
    if (!r || typeof r !== 'object') throw bad('employees entries must be objects');
    const state = r.state ?? 'draft';
    if (!EMPLOYEE_STATE_SET.has(state)) throw bad(`Employee ${r.id} has invalid state ${state}`);
    const syncState = r.sync_state ?? 'in_sync';
    if (!SYNC_STATE_SET.has(syncState)) throw bad(`Employee ${r.id} has invalid sync_state ${syncState}`);
    const teamId = r.team_id ?? null;
    if (teamId && !teamIds.has(teamId)) throw bad(`Employee ${r.id} references unknown team ${teamId}`);
    const positionId = r.position_id ?? null;
    if (positionId && !effectivePositions.has(positionId)) {
      throw bad(`Employee ${r.id} references unknown position ${positionId}`);
    }
    if (positionId) {
      const pos = effectivePositions.get(positionId);
      if (teamId && pos.team_id !== teamId) throw bad(`Employee ${r.id} team does not match its position's team`);
    }
    const tools = Array.isArray(r.tools) ? r.tools.filter((t) => typeof t === 'string') : [];
    let instructions = r.instructions ?? null;
    if (instructions !== null) {
      if (typeof instructions !== 'string') throw bad(`Employee ${r.id} instructions must be a string`);
      if (instructions.length > MAX_INSTRUCTIONS_CHARS) {
        throw bad(`Employee ${r.id} instructions is too long (max ${MAX_INSTRUCTIONS_CHARS} chars)`);
      }
    }
    return {
      id: r.id,
      display_name: reqString(r, 'display_name', 120),
      title: r.title ?? null,
      role_key: r.role_key ?? null,
      team_id: teamId,
      position_id: positionId,
      agent_handle: r.agent_handle ?? null,
      state,
      desired_state: r.desired_state ?? state,
      reported_state: r.reported_state ?? null,
      sync_state: syncState,
      last_synced_at: r.last_synced_at ?? null,
      reports_to_employee_id: r.reports_to_employee_id ?? null,
      program: r.program ?? null,
      model: r.model ?? null,
      tools,
      budget_monthly_usd: typeof r.budget_monthly_usd === 'number' ? r.budget_monthly_usd : null,
      budget_used_usd: typeof r.budget_used_usd === 'number' ? r.budget_used_usd : 0,
      context_ref: r.context_ref ?? null,
      instructions,
      runtime: r.runtime && typeof r.runtime === 'object' && !Array.isArray(r.runtime) ? r.runtime : {},
      shared_agent_id: r.shared_agent_id ?? null,
      shared_agent_version: r.shared_agent_version ?? null,
      source: r.source ?? 'manual',
      hired_at: r.hired_at ?? null,
      activated_at: r.activated_at ?? null,
      paused_at: r.paused_at ?? null,
      terminated_at: r.terminated_at ?? null,
      termination_reason: r.termination_reason ?? null,
      offboard_checklist: r.offboard_checklist && typeof r.offboard_checklist === 'object' && !Array.isArray(r.offboard_checklist) ? r.offboard_checklist : {},
      created_by: r.created_by ?? null,
      created_at: r.created_at ?? now,
      updated_at: r.updated_at ?? r.created_at ?? now,
    };
  });
  assertUniqueIds(employees, 'employees');
  const effectiveEmployees = new Map();
  for (const e of (existing?.employees || [])) {
    if (e && typeof e === 'object' && e.id) effectiveEmployees.set(e.id, e);
  }
  for (const e of employees) effectiveEmployees.set(e.id, e);
  const employeeIds = new Set(effectiveEmployees.keys());
  const handles = new Set();
  const positionOccupants = new Map();
  for (const e of employees) {
    if (e.reports_to_employee_id) {
      if (!employeeIds.has(e.reports_to_employee_id)) throw bad(`Employee ${e.id} references unknown manager ${e.reports_to_employee_id}`);
      if (e.reports_to_employee_id === e.id) throw bad(`Employee ${e.id} cannot report to itself`);
    }
    if (e.agent_handle) {
      if (handles.has(e.agent_handle)) throw bad(`Duplicate agent_handle: ${e.agent_handle}`);
      handles.add(e.agent_handle);
    }
    if (e.position_id && !['terminated', 'archived'].includes(e.state)) {
      if (positionOccupants.has(e.position_id)) {
        throw bad(`Position ${e.position_id} has more than one employee`);
      }
      positionOccupants.set(e.position_id, e.id);
    }
  }
  assertNoCycle([...effectiveEmployees.values()], (e) => e.reports_to_employee_id, 'employee reporting');
  if (merge) {
    const handleOwners = new Map();
    const occupantOwners = new Map();
    for (const e of effectiveEmployees.values()) {
      if (e.agent_handle) {
        if (handleOwners.has(e.agent_handle) && handleOwners.get(e.agent_handle) !== e.id) {
          throw importConflict(`agent_handle already in use: ${e.agent_handle}`, 'agent_handle_taken');
        }
        handleOwners.set(e.agent_handle, e.id);
      }
      if (e.position_id && !['terminated', 'archived'].includes(e.state)) {
        if (occupantOwners.has(e.position_id) && occupantOwners.get(e.position_id) !== e.id) {
          throw importConflict('Position already has an employee');
        }
        occupantOwners.set(e.position_id, e.id);
      }
    }
  }
  for (const t of teams) {
    if (t.lead_employee_id && !employeeIds.has(t.lead_employee_id)) {
      throw bad(`Team ${t.id} references unknown lead_employee_id ${t.lead_employee_id}`);
    }
  }

  const edges = assertArray(payload.reporting_edges ?? [], 'reporting_edges').map((r) => {
    if (!r || typeof r !== 'object') throw bad('reporting_edges entries must be objects');
    if (!employeeIds.has(r.employee_id)) throw bad(`Reporting edge ${r.id} references unknown employee ${r.employee_id}`);
    if (!employeeIds.has(r.manager_employee_id)) throw bad(`Reporting edge ${r.id} references unknown manager ${r.manager_employee_id}`);
    const kind = r.kind ?? 'line';
    if (!REPORTING_EDGE_KINDS.includes(kind)) throw bad(`Reporting edge ${r.id} has invalid kind ${kind}`);
    return {
      id: r.id,
      employee_id: r.employee_id,
      manager_employee_id: r.manager_employee_id,
      kind,
      effective_from: r.effective_from ?? r.created_at ?? now,
      effective_to: r.effective_to ?? null,
      reason: r.reason ?? null,
      created_at: r.created_at ?? r.effective_from ?? now,
    };
  });
  assertUniqueIds(edges, 'reporting_edges');

  const contracts = assertArray(payload.contracts ?? [], 'contracts').map((r) => {
    if (!r || typeof r !== 'object') throw bad('contracts entries must be objects');
    if (!employeeIds.has(r.employee_id)) throw bad(`Contract ${r.id} references unknown employee ${r.employee_id}`);
    return {
      id: r.id,
      employee_id: r.employee_id,
      type: r.type ?? 'engagement',
      terms_ref: r.terms_ref ?? null,
      start_date: r.start_date ?? null,
      end_date: r.end_date ?? null,
      status: r.status ?? 'active',
      created_at: r.created_at ?? now,
      updated_at: r.updated_at ?? r.created_at ?? now,
    };
  });
  assertUniqueIds(contracts, 'contracts');

  const events = assertArray(payload.employee_events ?? [], 'employee_events').map((r) => {
    if (!r || typeof r !== 'object') throw bad('employee_events entries must be objects');
    return {
      id: r.id,
      employee_id: r.employee_id ?? null,
      type: reqString(r, 'type', 120),
      actor: r.actor ?? null,
      data: r.data && typeof r.data === 'object' ? r.data : {},
      created_at: r.created_at ?? now,
    };
  });
  assertUniqueIds(events, 'employee_events');

  const syncChanges = assertArray(payload.sync_changes ?? [], 'sync_changes').map((r) => {
    if (!r || typeof r !== 'object') throw bad('sync_changes entries must be objects');
    return {
      id: r.id,
      entity: reqString(r, 'entity', 80),
      entity_id: r.entity_id ?? null,
      op: reqString(r, 'op', 40),
      payload: r.payload && typeof r.payload === 'object' ? r.payload : {},
      version: r.version ?? null,
      created_at: r.created_at ?? now,
      acked_at: r.acked_at ?? null,
      acked_by: r.acked_by ?? null,
    };
  });
  assertUniqueIds(syncChanges, 'sync_changes');

  return {
    org,
    teams,
    positions,
    employees,
    reporting_edges: edges,
    contracts,
    employee_events: events,
    sync_changes: syncChanges,
  };
}

export function validateMemberRole(role) {
  if (!MEMBER_ROLE_SET.has(role)) {
    throw bad(`role must be one of: ${MEMBER_ROLES.join(', ')}`);
  }
  return role;
}

export function workspaceSlugFromEmail(email, name = '') {
  const local = String(email || '').split('@')[0] || '';
  const base = slugify(local || name || 'workspace');
  return base || 'workspace';
}
