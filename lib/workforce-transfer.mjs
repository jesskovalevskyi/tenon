// Workforce M0.2 — crew copy planning (pure) shared by the SQLite and Firestore stores.
//
// A copy creates a NEW crew in the target workspace: every team, position, employee and
// reporting edge gets a new id, and the source id is kept as copied_from_* provenance.
// Employees always land in `draft` with no runtime identity so copied handles cannot
// collide with (or falsely join) work in the target workspace.

import { HttpError, newId } from './core.mjs';
import { buildSummary } from './workforce-core.mjs';

const TERMINAL_STATES = new Set(['terminated', 'archived']);

function cloneJson(value) {
  return value === undefined ? null : structuredClone(value);
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function hasOrgData(data) {
  if (!data) return false;
  if (data.org) return true;
  for (const key of [
    'teams', 'positions', 'employees', 'reporting_edges',
    'contracts', 'employee_events', 'sync_changes',
  ]) {
    if (Array.isArray(data[key]) && data[key].length > 0) return true;
  }
  return false;
}

// Pure planning step. `source` is the raw row set read from the source workspace:
// { org, teams, positions, employees, reporting_edges }.
export function planCrewCopy({
  source,
  fromWorkspaceId,
  toWorkspaceId,
  name = null,
  actor = null,
  now,
  idFactory = newId,
}) {
  if (!source || !source.org) {
    throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
  }
  const srcTeams = Array.isArray(source.teams) ? source.teams : [];
  const srcPositions = Array.isArray(source.positions) ? source.positions : [];
  const srcEmployees = Array.isArray(source.employees) ? source.employees : [];
  const srcEdges = Array.isArray(source.reporting_edges) ? source.reporting_edges : [];

  const teamIds = new Map();
  const positionIds = new Map();
  const employeeIds = new Map();
  const edgeIds = new Map();
  for (const t of srcTeams) teamIds.set(t.id, idFactory('team'));
  for (const p of srcPositions) positionIds.set(p.id, idFactory('pos'));
  for (const e of srcEmployees) employeeIds.set(e.id, idFactory('emp'));
  for (const ed of srcEdges) edgeIds.set(ed.id, idFactory('edge'));

  // A terminated employee still points at the position it used to hold. Copying it as a
  // draft would make it occupy that position again (and collide with the replacement), so
  // only the live occupant keeps position_id. Historical references stay in the source.
  const positionKeeper = new Map();
  for (const e of srcEmployees) {
    if (!e.position_id) continue;
    if (TERMINAL_STATES.has(e.state ?? 'draft')) continue;
    if (!positionKeeper.has(e.position_id)) positionKeeper.set(e.position_id, e.id);
  }

  const orgName = textOrNull(name) || `${source.org.name || 'My company'} (copy)`;
  const org = {
    name: orgName,
    timezone: source.org.timezone ?? 'UTC',
    currency: source.org.currency ?? 'USD',
    created_at: now,
    updated_at: now,
    copied_from_workspace_id: fromWorkspaceId,
    copied_from_org_name: source.org.name ?? null,
  };

  const teams = srcTeams.map((t) => ({
    id: teamIds.get(t.id),
    name: t.name,
    slug: t.slug ?? null,
    parent_team_id: t.parent_team_id ? (teamIds.get(t.parent_team_id) ?? null) : null,
    lead_employee_id: t.lead_employee_id ? (employeeIds.get(t.lead_employee_id) ?? null) : null,
    charter: t.charter ?? null,
    created_at: now,
    updated_at: now,
    copied_from_workspace_id: fromWorkspaceId,
    copied_from_team_id: t.id,
  }));

  const employees = srcEmployees.map((e) => {
    const keeper = e.position_id ? positionKeeper.get(e.position_id) : null;
    const keepPosition = Boolean(keeper && keeper === e.id);
    return {
      id: employeeIds.get(e.id),
      display_name: e.display_name,
      title: e.title ?? null,
      role_key: e.role_key ?? null,
      team_id: e.team_id ? (teamIds.get(e.team_id) ?? null) : null,
      position_id: keepPosition ? (positionIds.get(e.position_id) ?? null) : null,
      agent_handle: null,
      state: 'draft',
      desired_state: 'draft',
      reported_state: null,
      sync_state: 'pending',
      last_synced_at: null,
      reports_to_employee_id: e.reports_to_employee_id
        ? (employeeIds.get(e.reports_to_employee_id) ?? null)
        : null,
      program: e.program ?? null,
      model: e.model ?? null,
      tools: cloneJson(Array.isArray(e.tools) ? e.tools : []),
      budget_monthly_usd: typeof e.budget_monthly_usd === 'number' ? e.budget_monthly_usd : null,
      budget_used_usd: null,
      context_ref: e.context_ref ?? null,
      instructions: e.instructions ?? null,
      runtime: {},
      shared_agent_id: e.shared_agent_id ?? null,
      shared_agent_version: e.shared_agent_version ?? null,
      source: 'copy',
      hired_at: null,
      activated_at: null,
      paused_at: null,
      terminated_at: null,
      termination_reason: null,
      offboard_checklist: {},
      created_by: actor ?? null,
      created_at: now,
      updated_at: now,
      copied_from_workspace_id: fromWorkspaceId,
      copied_from_employee_id: e.id,
      source_agent_handle: e.agent_handle ?? null,
    };
  });

  const occupiedPositions = new Set(
    employees.map((e) => e.position_id).filter(Boolean),
  );
  const positions = srcPositions.map((p) => {
    const nextId = positionIds.get(p.id);
    let status = p.status ?? 'open';
    if (status !== 'closed') status = occupiedPositions.has(nextId) ? 'filled' : 'open';
    return {
      id: nextId,
      team_id: p.team_id ? (teamIds.get(p.team_id) ?? null) : null,
      title: p.title,
      role_key: p.role_key ?? null,
      reports_to_position_id: p.reports_to_position_id
        ? (positionIds.get(p.reports_to_position_id) ?? null)
        : null,
      status,
      default_spec: cloneJson(p.default_spec ?? {}),
      created_at: now,
      updated_at: now,
      copied_from_workspace_id: fromWorkspaceId,
      copied_from_position_id: p.id,
    };
  });

  const reporting_edges = srcEdges.map((ed) => {
    const employeeId = employeeIds.get(ed.employee_id);
    const managerId = employeeIds.get(ed.manager_employee_id);
    if (!employeeId || !managerId) {
      throw new HttpError(
        409,
        `Source reporting edge ${ed.id} references an employee that was not copied`,
        undefined,
        'invalid_source_edge',
      );
    }
    return {
      id: edgeIds.get(ed.id),
      employee_id: employeeId,
      manager_employee_id: managerId,
      kind: ed.kind ?? 'line',
      effective_from: ed.effective_from ?? ed.created_at ?? now,
      effective_to: ed.effective_to ?? null,
      reason: ed.reason ?? null,
      created_at: now,
      copied_from_workspace_id: fromWorkspaceId,
      copied_from_edge_id: ed.id,
    };
  });

  const employeesByState = {};
  for (const e of srcEmployees) {
    const state = e.state ?? 'draft';
    employeesByState[state] = (employeesByState[state] || 0) + 1;
  }
  const edgesActive = reporting_edges.filter((e) => !e.effective_to).length;
  const edgesEnded = reporting_edges.length - edgesActive;

  return {
    org,
    teams,
    positions,
    employees,
    reporting_edges,
    counts: {
      org: 1,
      teams: teams.length,
      positions: positions.length,
      employees: employees.length,
      reporting_edges: reporting_edges.length,
      edges_active: edgesActive,
      edges_ended: edgesEnded,
    },
    source: {
      org_name: source.org.name ?? null,
      teams: srcTeams.length,
      positions: srcPositions.length,
      employees: srcEmployees.length,
      reporting_edges: srcEdges.length,
      edges_active: edgesActive,
      edges_ended: edgesEnded,
      employees_by_state: employeesByState,
    },
    id_map: {
      teams: Object.fromEntries(teamIds),
      positions: Object.fromEntries(positionIds),
      employees: Object.fromEntries(employeeIds),
      reporting_edges: Object.fromEntries(edgeIds),
    },
  };
}

export function buildCrewCopySummary({ workspaceId, plan, now }) {
  return buildSummary({
    workspaceId,
    org: plan.org,
    teams: plan.teams,
    positions: plan.positions,
    employees: plan.employees,
    edges: plan.reporting_edges,
    contracts: [],
    syncChanges: [],
    version: 1,
    now,
  });
}

export function buildCrewCopyAuditRow({
  id,
  workspaceId,
  actor,
  target,
  digest = null,
  metadata = null,
  ip = null,
  requestId = null,
  now,
}) {
  return {
    id,
    workspace_id: workspaceId,
    actor: actor ?? null,
    action: 'crew.copy',
    target: target ?? null,
    tool: 'spaces',
    outcome: 'ok',
    ip: ip ?? null,
    request_id: requestId ?? null,
    args_digest: digest ?? null,
    client_id: null,
    client_name: null,
    metadata: metadata ?? null,
    created_at: now,
  };
}
